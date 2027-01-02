import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

// The script in a project of its own, with the real git on a local repository in
// place of the one on GitHub. Only the build is false: its page has the text of
// the source it was built from.
const SCRIPT = readFileSync(join(import.meta.dir, "prepare-excalidraw-guest.mjs"), "utf8");
const PINNED = /(REPO_COMMIT = ")[0-9a-f]{40}(")/;
const NODE = Bun.which("node") ?? process.execPath;

// Many small programs one after another, on a computer that can be busy.
setDefaultTimeout(60_000);

let root = "";
let commits: { old: string; pinned: string; newest: string };

const write = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const env = (extra: Record<string, string> = {}) => ({
  PATH: `${join(root, "bin")}${delimiter}${process.env.PATH}`,
  HOME: root,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: `url.${join(root, "frame")}.insteadOf`,
  GIT_CONFIG_VALUE_0: "https://github.com/djalmajr/frame.git",
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
  ...extra,
});
const git = (...args: string[]) => {
  const { exitCode, stderr, stdout } = Bun.spawnSync(["git", ...args], { cwd: join(root, "frame"), env: env() });
  if (exitCode !== 0) throw new Error(stderr.toString());
  return stdout.toString().trim();
};
/** Puts the page `text` in the frame repository and returns the commit. */
const commit = (text: string) => {
  write(join(root, "frame/apps/app-excalidraw/page.txt"), text);
  write(join(root, "frame/apps/app-excalidraw/package.json"), "{}");
  git("add", "-A");
  git("commit", "-qm", text);
  return git("rev-parse", "HEAD");
};
const prepare = (pinned: string, extra: Record<string, string> = {}, ...args: string[]) => {
  const script = join(root, "desktop/scripts/prepare.mjs");
  write(script, SCRIPT.replace(PINNED, `$1${pinned}$2`));
  const { exitCode, stderr, stdout } = Bun.spawnSync([NODE, script, ...args], { env: env(extra) });
  return { exitCode, output: stdout.toString() + stderr.toString() };
};
const page = () => readFileSync(join(root, "desktop/public/excalidraw/index.html"), "utf8");
const builds = () => (existsSync(join(root, "builds")) ? readFileSync(join(root, "builds"), "utf8").length : 0);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "excalidraw-guest-"));
  write(join(root, "bin/bun"), "#!/bin/sh\nexit 0\n");
  write(join(root, "bin/bunx"), `#!/bin/sh\nprintf x >> "${join(root, "builds")}"\nmkdir -p dist && cp page.txt dist/index.html\nif [ -f guest.js ]; then mkdir -p dist/assets && cp guest.js dist/assets/index-1.js; fi\n`);
  for (const name of ["bun", "bunx"]) chmodSync(join(root, "bin", name), 0o755);
  mkdirSync(join(root, "frame"));
  git("init", "-q", "-b", "main");
  commits = { old: commit("old"), pinned: commit("pinned"), newest: commit("newest") };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const posix = test.skipIf(process.platform === "win32");

test("the script names one exact commit", () => {
  expect(SCRIPT.match(new RegExp(PINNED, "g"))).toHaveLength(1);
});

posix("builds the pinned commit, not the newest of main, and only once", () => {
  expect(prepare(commits.pinned)).toMatchObject({ exitCode: 0 });
  expect(page()).toBe("pinned");
  expect(prepare(commits.pinned)).toMatchObject({ exitCode: 0 });
  expect(builds()).toBe(1);
  prepare(commits.pinned, {}, "--force");
  expect(builds()).toBe(2);
  expect(page()).toBe("pinned");
});

posix("another commit refreshes the cache and the page, forward and back", () => {
  prepare(commits.old);
  expect(page()).toBe("old");
  prepare(commits.pinned);
  expect(page()).toBe("pinned");
  prepare(commits.old);
  expect(page()).toBe("old");
});

posix("a page from before the commit was kept is built again", () => {
  write(join(root, "desktop/public/excalidraw/index.html"), "of some day");
  prepare(commits.pinned);
  expect(page()).toBe("pinned");
});

posix("a cache that was a clone of main goes to the commit", () => {
  Bun.spawnSync(["git", "clone", "-q", "--depth", "1", `file://${join(root, "frame")}`, join(root, "desktop/.cache/frame")], { env: env() });
  prepare(commits.pinned);
  expect(page()).toBe("pinned");
});

posix("a commit that does not exist stops, and keeps the page that is there", () => {
  prepare(commits.pinned);
  expect(prepare("0".repeat(40)).exitCode).not.toBe(0);
  expect(page()).toBe("pinned");
});

posix("a local checkout is built as it is, and the next run without it is the pinned one", () => {
  prepare(commits.pinned);
  write(join(root, "frame/apps/app-excalidraw/page.txt"), "not committed");
  prepare(commits.pinned, { FRAME_LOCAL_DIR: join(root, "frame") });
  expect(page()).toBe("not committed");
  prepare(commits.pinned);
  expect(page()).toBe("pinned");
});

// MRK-290: the policy of the window has no address of a CDN.
const guest = () => readFileSync(join(root, "desktop/public/excalidraw/assets/index-1.js"), "utf8");
const MERMAID = (word: string) => `;t("Write Mermaid diagram ${word} here...","definition")`;
const FONTS_AT = (path: string, word = "definition") => `a();window.EXCALIDRAW_ASSET_PATH="${path}";typeof window.EXCALIDRAW_ASSET_PATH=="string"&&b("./")${MERMAID(word)}`;

posix("the guest gets its fonts from where they are, also a page that was already there", () => {
  write(join(root, "frame/apps/app-excalidraw/guest.js"), FONTS_AT("./"));
  const pinned = commit("with fonts");
  const { output } = prepare(pinned);
  expect(guest()).toBe(FONTS_AT("/excalidraw/"));
  expect(output).not.toContain("WARNING");

  // Prepared before this rule: the commit is the same, so nothing is built. Only
  // one of the files says where the fonts are.
  write(join(root, "desktop/public/excalidraw/assets/index-2.js"), "c()");
  write(join(root, "desktop/public/excalidraw/assets/index-1.js"), FONTS_AT("./"));
  expect(prepare(pinned).output).not.toContain("WARNING");
  expect(guest()).toBe(FONTS_AT("/excalidraw/"));
  expect(builds()).toBe(1);
});

posix("a guest that does not say where its fonts are gives a warning", () => {
  expect(prepare(commits.pinned).output).toMatch(/WARNING: .*fonts/);
});

posix("the field of Mermaid has the right word, also in a page that was already there", () => {
  write(join(root, "frame/apps/app-excalidraw/guest.js"), FONTS_AT("./", "defintion"));
  const pinned = commit("with the word");
  expect(prepare(pinned).output).not.toContain("WARNING");
  expect(guest()).toBe(FONTS_AT("/excalidraw/"));
  write(join(root, "desktop/public/excalidraw/assets/index-1.js"), FONTS_AT("./", "defintion"));
  expect(prepare(pinned).output).not.toContain("WARNING");
  expect(guest()).toBe(FONTS_AT("/excalidraw/"));
  expect(builds()).toBe(1);
  // The word alone, somewhere else, is not the text of the field.
  write(join(root, "desktop/public/excalidraw/assets/index-1.js"), FONTS_AT("./", "text"));
  expect(prepare(pinned).output).toMatch(/WARNING: .*Mermaid/);
});
