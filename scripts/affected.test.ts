import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { whyAll } from "./affected.ts";

const REPOSITORY = join(import.meta.dir, "..");
/** These tests also run inside a hook, which has the place of its own index here. */
const ENV = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));

let base: string;
let root: string;

const put = (path: string, text: string) => {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), text);
};
function git(...args: string[]): void {
  const done = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: root, env: ENV, stderr: "pipe" });
  if (done.exitCode !== 0) throw new Error(done.stderr.toString());
}
/** Runs the script with a `bun` and a `bunx` that only write down how they were called. */
function affected(args: string[], { fails = "", cwd = root }: { fails?: string; cwd?: string } = {}) {
  rmSync(join(base, "calls"), { force: true });
  const done = Bun.spawnSync([process.execPath, join(import.meta.dir, "affected.ts"), ...args], {
    cwd, stdout: "pipe", stderr: "pipe",
    env: { ...ENV, MARKDRAW_AFFECTED_ROOT: root, PATH: `${join(base, "bin")}:${ENV.PATH}`, CALLS: join(base, "calls"), FAILS: fails },
  });
  const calls = existsSync(join(base, "calls")) ? readFileSync(join(base, "calls"), "utf8").trim().split("\n") : [];
  return { code: done.exitCode, text: done.stdout.toString() + done.stderr.toString(), calls: calls.map((call) => call.replaceAll(`${root}/`, "")) };
}

const RELATED = "packages/ui$ bunx vitest related --run --passWithNoTests --config vitest.config.ts";
const ALL = { bun: ".$ bun test --conditions browser", ui: "packages/ui$ bunx vitest run --config vitest.config.ts" };

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "affected-")));
  root = join(base, "project");
  mkdirSync(join(base, "bin"), { recursive: true });
  for (const tool of ["bun", "bunx"]) {
    const path = join(base, "bin", tool);
    writeFileSync(path, `#!/bin/sh\nhere=\${PWD#"$MARKDRAW_AFFECTED_ROOT"}\nhere=\${here#/}\ncall="\${here:-.}$ ${tool} $*"\necho "$call" >> "$CALLS"\n[ -n "$FAILS" ] && case "$call" in *"$FAILS"*) exit 3;; esac\nexit 0\n`);
    chmodSync(path, 0o755);
  }
  mkdirSync(root);
  git("init", "-q");
  put("packages/ui/src/a.ts", "a");
  put("packages/ui/src/old.ts", "a");
  put("packages/ui/src/a.vtest.ts", 'import "./a.ts";');
  put("packages/ui/src/styles.vtest.ts", 'readFileSync("src/styles/index.css")');
  put("packages/core/src/b.test.ts", 'import "./b.ts";');
  put("packages/core/src/reads.test.ts", 'Bun.file("../app.tsx")');
  put("scripts/runs.test.ts", 'Bun.spawnSync(["sh", "x.sh"])');
  put("scripts/imports.test.ts", 'import "./x.ts"; /a/.exec("a");');
  git("add", "-A");
  git("commit", "-q", "-m", "x");
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe("a commit runs the tests that the change can break (MRK-392)", () => {
  test("the changed files go to the tool that follows the imports, with the tests that read files", () => {
    put("packages/ui/src/a.ts", "b");
    git("add", "-A");
    put("packages/core/src/ação nova.ts", "not in Git yet");
    expect(affected(["ui"]).calls).toEqual([`${RELATED} packages/ui/src/a.ts packages/core/src/ação nova.ts packages/ui/src/styles.vtest.ts`]);
    expect(affected(["bun"]).calls).toEqual([".$ bun test --conditions browser --pass-with-no-tests --changed", ".$ bun test --conditions browser ./packages/core/src/reads.test.ts"]);
  });

  test("a file that is gone or has another name runs all of them, committed or not; a test that is gone does not", () => {
    git("mv", "packages/ui/src/old.ts", "packages/ui/src/new.ts");
    for (const suite of ["bun", "ui"] as const) {
      const { calls, text } = affected([suite, "--commit"]);
      expect(calls).toEqual([ALL[suite]]);
      expect(text).toContain("packages/ui/src/old.ts is gone");
    }
    git("commit", "-q", "-m", "y");
    for (const suite of ["bun", "ui"] as const) {
      expect(affected([suite, "--since", "HEAD~1"]).calls).toEqual([ALL[suite]]);
      expect(affected([suite]).calls).not.toContain(ALL[suite]);
    }
    // Bun and Vitest import a file of any kind.
    for (const file of ["packages/core/src/models.txt", "packages/ui/src/a.css", "docs/a.md"]) {
      put(file, "x");
      git("add", "-A");
      git("commit", "-q", "-m", "z");
      rmSync(join(root, file));
      for (const suite of ["bun", "ui"] as const) expect([file, affected([suite]).calls]).toEqual([file, [ALL[suite]]]);
      git("commit", "-q", "-am", "z");
    }
    rmSync(join(root, "packages/ui/src/a.vtest.ts"));
    rmSync(join(root, "packages/core/src/b.test.ts"));
    for (const suite of ["bun", "ui"] as const) expect(affected([suite]).calls).not.toContain(ALL[suite]);
  });

  test("a file that became a link to another one runs all of them, committed or not", () => {
    rmSync(join(root, "packages/ui/src/a.ts"));
    symlinkSync("old.ts", join(root, "packages/ui/src/a.ts"));
    for (const suite of ["bun", "ui"] as const) expect(affected([suite]).calls).toEqual([ALL[suite]]);
    git("commit", "-q", "-am", "y");
    for (const suite of ["bun", "ui"] as const) expect(affected([suite, "--since", "HEAD~1"]).calls).toEqual([ALL[suite]]);
  });

  test("a change in the tools runs the tests that start them", () => {
    for (const file of ["scripts/x.sh", "tools/explore/run.mjs", "docs/ux/flows/a.md", "e2e.config.ts"]) {
      put(file, "x");
      expect([file, affected(["bun"]).calls[1]]).toEqual([file, ".$ bun test --conditions browser ./packages/core/src/reads.test.ts ./scripts/runs.test.ts"]);
      rmSync(join(root, file));
    }
  });

  test("a change in Rust, in a style or in a document still runs the tests that read files", () => {
    put("apps/desktop/src-tauri/src/lib.rs", "x");
    expect(affected(["ui"]).calls).toEqual([`${RELATED} apps/desktop/src-tauri/src/lib.rs packages/ui/src/styles.vtest.ts`]);
  });

  test("a style goes to the tests that read it, not to the ones that import it", () => {
    put("packages/ui/src/styles/index.css", "x");
    expect(affected(["ui"]).calls).toEqual([`${RELATED} packages/ui/src/styles.vtest.ts`]);
  });

  test("with a commit to compare with, what was committed since counts too", () => {
    put("packages/ui/src/a.ts", "b");
    git("commit", "-q", "-am", "y");
    expect(affected(["ui"]).calls).toEqual([`${RELATED} packages/ui/src/styles.vtest.ts`]);
    expect(affected(["ui", "--since", "HEAD~1"]).calls).toEqual([`${RELATED} packages/ui/src/a.ts packages/ui/src/styles.vtest.ts`]);
    expect(affected(["bun", "--since", "HEAD~1"]).calls[0]).toBe(".$ bun test --conditions browser --pass-with-no-tests --changed=HEAD~1");
  });

  test("a commit leaves the long tests to the pull request, but not one that changed or that reads files", () => {
    const long = ["packages/ui/src/desktop-x.vtest.ts", "packages/ui/src/desktop-y.vtest.tsx", "packages/ui/src/pane-notice.vtest.tsx"];
    for (const file of long) put(file, 'import "./a.ts";');
    put("packages/ui/src/desktop-reads.vtest.ts", 'readFileSync("a")');
    git("add", "-A");
    git("commit", "-q", "-m", "y");
    put("packages/ui/src/a.ts", "b");
    put(long[0]!, "changed");
    const files = "packages/ui/src/a.ts packages/ui/src/desktop-x.vtest.ts packages/ui/src/desktop-reads.vtest.ts packages/ui/src/styles.vtest.ts";
    const { calls, text } = affected(["ui", "--commit"]);
    expect(calls).toEqual([`${RELATED} --exclude src/desktop-y.vtest.tsx --exclude src/pane-notice.vtest.tsx ${files}`]);
    expect(text).toContain("2 files are left out here");
    expect(affected(["ui"]).calls).toEqual([`${RELATED} ${files}`]);
    put("bun.lock", "x");
    expect(affected(["ui", "--commit"]).calls).toEqual([ALL.ui]);
  });

  test("a change that reaches every test runs them all, and says why", () => {
    put("bun.lock", "x");
    for (const suite of ["bun", "ui"] as const) {
      const { calls, text } = affected([suite]);
      expect(calls).toEqual([ALL[suite]]);
      expect(text).toContain("bun.lock changed (what is installed)");
    }
  });

  test("when Git cannot tell what changed, all of them run", () => {
    expect(affected(["ui", "--since", "no-such-commit"]).calls).toEqual([ALL.ui]);
  });

  test("a test that fails stops the commit, in any of the runs", () => {
    expect(affected(["ui"], { fails: "related" }).code).toBe(3);
    expect(affected(["bun"], { fails: "--changed" })).toMatchObject({ code: 3, calls: { length: 2 } });
    expect(affected(["bun"], { fails: "reads.test.ts" }).code).toBe(3);
    put("bun.lock", "x");
    expect(affected(["bun"], { fails: "test" }).code).toBe(3);
    expect(affected(["bun"]).code).toBe(0);
  });

  test("another name or option is refused, and nothing runs", () => {
    for (const args of [[], ["rust"], ["ui", "--since"], ["ui", "--sinc", "x"], ["ui", "--since", "x", "y"], ["ui", "--commit", "x"]]) expect(affected(args)).toMatchObject({ code: 2, calls: [] });
  });
});

describe("what reaches every test", () => {
  test.each([
    "package.json", "packages/ui/package.json", "bun.lock", "bunfig.toml", "tsconfig.json", "packages/core/tsconfig.json", "packages/ui/vitest.config.ts",
    "apps/desktop/vite.config.ts", "lefthook.yml", ".github/workflows/pr-checks.yml", "packages/i18n/messages/en.json", "scripts/affected.ts",
  ])("%s", (file) => expect(whyAll(["README.md", file])).toContain(file));

  test.each(["packages/ui/src/a.ts", "packages/i18n/indexing-copy.test.ts", "apps/desktop/src-tauri/tauri.conf.json", "docs/tsconfig.md", "scripts/once.ts"])("not %s", (file) => expect(whyAll([file])).toBeNull());

  test("what the tests of this project start with is in the list", () => {
    const settings = readFileSync(join(REPOSITORY, "packages/ui/vitest.config.ts"), "utf8");
    const started = [...settings.match(/setupFiles: \[(.+)\],\n/)![1]!.matchAll(/"([^"]+)"/g)].map(([, path]) => join("packages/ui", path!));
    const preload = [...readFileSync(join(REPOSITORY, "bunfig.toml"), "utf8").match(/preload = \[(.+)\]/)![1]!.matchAll(/"\.\/([^"]+)"/g)].map(([, path]) => path!);
    expect(started.length).toBeGreaterThan(1);
    for (const file of [...started, ...preload]) expect([file, whyAll([file])]).toEqual([file, expect.any(String)]);
  });
});
