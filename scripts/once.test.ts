import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPOSITORY = join(import.meta.dir, "..");
const ONCE = join(import.meta.dir, "once.ts");
/** These tests also run inside a hook, which has the place of its own index here. */
const ENV = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));

let base: string;
let root: string;

function run(command: string[], options: { cwd?: string; env?: Record<string, string> } = {}) {
  const done = Bun.spawnSync(command, { cwd: options.cwd ?? root, env: { ...ENV, ...options.env }, stdout: "pipe", stderr: "pipe" });
  return { code: done.exitCode, text: done.stdout.toString() + done.stderr.toString() };
}
function git(...args: string[]): string {
  const { code, text } = run(["git", "-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args]);
  if (code !== 0) throw new Error(text);
  return text.trim();
}
const put = (path: string, text: string, at = root) => {
  mkdirSync(join(at, path, ".."), { recursive: true });
  writeFileSync(join(at, path), text);
};
/** How many times the check itself ran. */
const times = () => (existsSync(join(base, "ran")) ? readFileSync(join(base, "ran"), "utf8").length : 0);
const CHECK = `printf x >> "$RAN"`;
const once = (mode: "commit" | "push", { check = CHECK, name = "check", cwd = root, env = {} }: { check?: string; name?: string; cwd?: string; env?: Record<string, string> } = {}) =>
  run(["bun", ONCE, mode, name, "--", "sh", "-c", check], { cwd, env: { MARKDRAW_ONCE_ROOT: root, RAN: join(base, "ran"), ...env } });
const note = () => join(root, git("rev-parse", "--git-path", "checks-passed"), "check.json");

/** A commit as the hook sees it: the check runs before the commit is there. */
function commit(): void {
  git("add", "-A");
  expect(once("commit").code).toBe(0);
  git("commit", "-q", "--allow-empty", "-m", "x");
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "once-")));
  root = join(base, "project");
  mkdirSync(root);
  git("init", "-q");
  put(".gitignore", "node_modules\n.env*\npackages/i18n/src/paraglide\nlogs\n");
  put("src/a.ts", "a");
  put("packages/core/a.ts", "a");
  put("apps/desktop/a.ts", "a");
  put("packages/i18n/src/paraglide/messages.js", "one");
  put("node_modules/.bun/left@1.0.0/index.js", "left");
  symlinkSync(".bun/left@1.0.0", join(root, "node_modules/left"));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe("a check of the hooks runs once for the same code (MRK-388)", () => {
  test("the push does not repeat what the commit just ran, and says so", () => {
    commit();
    expect(times()).toBe(1);
    const push = once("push");
    expect(push.code).toBe(0);
    expect(push.text).toContain("check passed at the commit, on this same code. Not run again.");
    expect(times()).toBe(1);
  });

  test("a commit always runs it", () => {
    commit();
    commit();
    expect(times()).toBe(2);
  });

  test("what a tool keeps beside the packages while it runs changes nothing", () => {
    git("add", "-A");
    expect(once("commit", { check: "mkdir -p node_modules/.vite && printf x > node_modules/.vite/cache" }).code).toBe(0);
    expect(existsSync(note())).toBe(true);
  });

  test("a file that Git ignores and no check reads changes nothing", () => {
    commit();
    put("logs/today.txt", "x");
    once("push");
    expect(times()).toBe(1);
  });

  const changes: [string, string, () => void][] = [
    ["a file changed and is not committed", "changes that are not committed", () => put("src/a.ts", "b")],
    ["a new file is not committed", "changes that are not committed", () => put("src/new.ts", "b")],
    ["a file is gone", "changes that are not committed", () => unlinkSync(join(root, "src/a.ts"))],
    ["a commit was made without the hooks", "at the commit: code.", () => { put("src/a.ts", "b"); git("commit", "-qam", "y"); }],
    ["another commit is checked out", "at the commit: code.", () => { git("checkout", "-q", "--orphan", "other"); put("src/b.ts", "b"); git("add", "-A"); git("commit", "-qm", "z"); }],
    ["another package is installed", "at the commit: packages.", () => put("node_modules/.bun/right@2.0.0/index.js", "right")],
    ["a package leads to another place", "at the commit: packages.", () => { unlinkSync(join(root, "node_modules/left")); symlinkSync(".bun/other@1.0.0", join(root, "node_modules/left")); }],
    ["an installed package was edited", "at the commit: packages.", () => put("node_modules/.bun/left@1.0.0/index.js", "LEFT")],
    ["a generated text changed", "at the commit: texts.", () => put("packages/i18n/src/paraglide/messages.js", "two")],
    ["the settings of this computer changed", "at the commit: settings", () => put(".env", "A=1")],
    ...["packages/core", "apps/desktop"].flatMap((folder): [string, string, () => void][] => [
      [`a package of ${folder} is another`, "at the commit: packages.", () => put(`${folder}/node_modules/right/index.js`, "right")],
      [`the settings of ${folder} changed`, "at the commit: settings.", () => put(`${folder}/.env.local`, "A=1")],
    ]),
    ["no commit ran it here", "no commit ran it here", () => unlinkSync(note())],
    ["a package is linked from outside", "linked from outside", () => symlinkSync(join(base, "elsewhere"), join(root, "node_modules/far"))],
    ["the generated texts are gone", "is not there", () => rmSync(join(root, "packages/i18n/src/paraglide"), { recursive: true })],
  ];
  for (const [what, says, change] of changes) {
    test(`the push runs it when ${what}`, () => {
      commit();
      change();
      const push = once("push");
      expect(push.text).toContain(says);
      expect(push.code).toBe(0);
      expect(times()).toBe(2);
    });
  }

  test("the push runs it in another environment, and not when only the terminal or the hook is another", () => {
    commit();
    once("push", { env: { HC_TERMINAL_ID: "t2", GIT_PREFIX: "x/", LEFTHOOK_BIN: "x", SHLVL: "9" } });
    expect(times()).toBe(1);
    expect(once("push", { env: { COVERAGE_DIR: "x" } }).text).toContain("at the commit: environment.");
    expect(times()).toBe(2);
  });

  test("the push runs it with another Rust or another Bun", () => {
    put("tools/rustc", "#!/bin/sh\necho rustc $HC_RUST\n");
    chmodSync(join(root, "tools/rustc"), 0o755);
    const PATH = `${join(root, "tools")}:${ENV.PATH}`;
    git("add", "-A");
    // The same environment both times: the stub reads its answer from a name that is left out.
    once("commit", { env: { PATH, HC_RUST: "1" } });
    git("commit", "-qm", "x");
    const good = JSON.parse(readFileSync(note(), "utf8")) as { seen: Record<string, string> };
    expect(good.seen.tools).toContain(`Bun ${Bun.version} ${process.platform} ${process.arch}`);
    expect(good.seen.tools).toContain("rustc 1");
    once("push", { env: { PATH, HC_RUST: "1" } });
    expect(times()).toBe(1);
    expect(once("push", { env: { PATH, HC_RUST: "2" } }).text).toContain("at the commit: tools.");
    expect(times()).toBe(2);
  });

  const wrong: [string, (good: Record<string, unknown>) => string][] = [
    ["is empty", () => ""],
    ["is cut", (good) => JSON.stringify(good).slice(0, 40)],
    ["is no object", () => "null"],
    ["has no time", ({ at: _at, ...rest }) => JSON.stringify(rest)],
    ["is of thirteen hours ago", (good) => JSON.stringify({ ...good, at: Date.now() - 13 * 3_600_000 })],
    ["is of tomorrow", (good) => JSON.stringify({ ...good, at: Date.now() + 86_400_000 })],
    ["is of another code", (good) => JSON.stringify({ ...good, seen: { ...(good.seen as object), code: "0".repeat(40) } })],
    ["does not say on what", ({ seen: _seen, ...rest }) => JSON.stringify(rest)],
  ];
  for (const [what, make] of wrong) {
    test(`a note that ${what} is no proof`, () => {
      commit();
      writeFileSync(note(), make(JSON.parse(readFileSync(note(), "utf8")) as Record<string, unknown>));
      expect(once("push").code).toBe(0);
      expect(times()).toBe(2);
    });
  }

  test("the note is of one command, in one folder, with one name", () => {
    commit();
    once("push", { check: `${CHECK} ` });
    expect(times()).toBe(2);
    once("push", { cwd: join(root, "src") });
    expect(times()).toBe(3);
    once("push", { name: "other" });
    expect(times()).toBe(4);
  });

  test("a check that fails leaves no note, nor the one of before, and its code goes on", () => {
    commit();
    expect(once("commit", { check: `${CHECK}; exit 7` }).code).toBe(7);
    expect(existsSync(note())).toBe(false);
    expect(once("push", { check: `${CHECK}; exit 5` }).code).toBe(5);
  });

  test("a check that a signal ended has not passed", () => {
    expect(once("commit", { check: "kill -9 $$" }).code).not.toBe(0);
    expect(existsSync(note())).toBe(false);
  });

  test("a file that changes while the check runs leaves no note", () => {
    git("add", "-A");
    expect(once("commit", { check: "printf b > src/a.ts" }).code).toBe(0);
    expect(existsSync(note())).toBe(false);
  });

  test("a file that changes in the second in which Git looked at it is seen", () => {
    // Git compares whole seconds; the time of a change of name or of rights cannot be set.
    git("config", "core.trustctime", "false");
    const then = Math.floor(Date.now() / 1000) - 60;
    utimesSync(join(root, "src/a.ts"), then, then);
    git("add", "-A");
    utimesSync(join(root, ".git/index"), then, then);
    expect(once("commit", { check: `printf b > src/a.ts; touch -d @${then} src/a.ts` }).code).toBe(0);
    expect(existsSync(note())).toBe(false);
  });

  test("it works in the hook of a second worktree, and leaves the index as it is", () => {
    commit();
    const first = root;
    root = join(base, "second");
    run(["git", "worktree", "add", "-q", root, "-b", "second"], { cwd: first });
    put("packages/i18n/src/paraglide/messages.js", "one");
    put("src/staged.ts", "s");
    git("add", "src/staged.ts");
    put("src/loose.ts", "l");
    const before = git("status", "--short");
    // What Git gives to a hook there.
    const env = { GIT_DIR: git("rev-parse", "--absolute-git-dir"), GIT_INDEX_FILE: join(git("rev-parse", "--absolute-git-dir"), "index"), GIT_WORK_TREE: join(root, "src") };
    expect(once("commit", { env, cwd: join(root, "src") }).code).toBe(0);
    expect(git("status", "--short")).toBe(before);
    git("add", "-A");
    git("commit", "-qm", "both");
    const ran = times();
    expect(once("push", { env, cwd: join(root, "src") }).text).toContain("Not run again");
    expect(times()).toBe(ran);
    // The first one has a note of its own.
    root = first;
    expect(once("push").text).toContain("Not run again");
  });

  test("a wrong use is refused", () => {
    for (const args of [[], ["push", "check"], ["later", "check", "--", "true"], ["push", "../check", "--", "true"], ["push", "check", "--"]]) {
      expect(run(["bun", ONCE, ...args]).code).toBe(2);
    }
  });

  test("each check of the push is the one of the commit, in the same folder, and the suites are in none", () => {
    type Hooks = Record<"pre-commit" | "pre-push", { commands: Record<string, { run: string; root?: string }> }>;
    const hooks = Bun.YAML.parse(readFileSync(join(REPOSITORY, "lefthook.yml"), "utf8")) as Hooks;
    const names = Object.keys(hooks["pre-push"].commands);
    expect(names).toEqual(["typecheck", "i18n-parity"]);
    for (const name of names) {
      const [atCommit, atPush] = [hooks["pre-commit"].commands[name]!, hooks["pre-push"].commands[name]!];
      expect(atPush.root).toBe(atCommit.root);
      expect(atPush.run).toContain(`scripts/once.ts push ${name} -- `);
      expect(atPush.run.replace("once.ts push", "once.ts commit")).toBe(atCommit.run);
      const script = /^bun (\S+)/.exec(atPush.run)![1]!;
      expect(join(REPOSITORY, atPush.root ?? "", script)).toBe(ONCE);
    }
    // Each kind of test, for a change in any file: `affected.ts` chooses.
    for (const suite of ["bun", "ui"]) expect(hooks["pre-commit"].commands[`test-${suite}`]).toEqual({ run: `bun scripts/affected.ts ${suite} --commit` });
  });
});
