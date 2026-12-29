// Runs the tests that a change can break, and not the others.
//
//   bun scripts/affected.ts bun|ui                  what is not committed yet
//   bun scripts/affected.ts bun|ui --commit         the same without the long ones (the commit hook)
//   bun scripts/affected.ts bun|ui --since <commit> what changed since that commit too (the pull request)
//
// Only the whole suites allow a release (VALIDATION.md, "When to run what"). Bun and Vitest follow the imports. What
// they cannot follow is here: a change that reaches every test runs them all, and a test
// that reads or starts a file that it does not import always runs.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

/** What every test depends on and none imports. */
export const REACHES_ALL: [RegExp, string][] = [
  [/(?:^|\/)(?:package\.json|bun\.lock|bunfig\.toml|\.env[^/]*)$|^patches\//, "what is installed"],
  [/(?:^|\/)(?:tsconfig[^/]*\.json|vite(?:st)?\.config\.[^/]+)$|^(?:lefthook\.yml|\.github\/.+)$/, "the settings of the tools"],
  [/^test-setup\.ts$|^packages\/ui\/src\/lib\/(?:happy-dom-nodes|test-memory|test-cleanup)\.ts$|^tools\/coverage\/(?:product|vitest\.setup)\.mjs$/, "what the tests start with"],
  [/^packages\/i18n\/(?!.*\.test\.ts$)/, "the texts"],
  [/^scripts\/affected\.ts$/, "the choice of the tests"],
];

/** A test with one of these can depend on a file that it does not import. */
const NOT_IMPORTED = /\b(?:readFileSync|readdirSync|spawnSync|execSync|execFileSync|Bun\.(?:file|spawn|Glob|\$))\b|\bnew Glob\(|\bspawn\(|\?raw\b/;

/** These start the tools of the project, one process after the other, and read nothing
 *  of the app that they do not import: they run for a change in the tools. */
const OF_THE_TOOLS = /^(?:scripts\/[^/]+|tools\/explore\/(?:run|start)|tests\/e2e\/tauri\/support\/[^/]+)\.test\.ts$/;
const TOOLS = /^(?:scripts|tools|tests)\/|^docs\/ux\/|^e2e\.[^/]*config\.ts$/;

const SUITES = {
  bun: { folder: ".", tests: /\.test\.tsx?$/, all: ["bun", "test", "--conditions", "browser"] },
  ui: { folder: "packages/ui", tests: /^packages\/ui\/src\/.+\.vtest\.tsx?$/, all: ["bunx", "vitest", "run", "--config", "vitest.config.ts"] },
} as const;

/** The long ones, two thirds of the time of the interface tests: they put the whole app
 *  or a whole panel together, so almost any change reaches them. A commit leaves them to
 *  the pull request, unless they changed or read files by themselves. */
const LONG = /\/desktop-[^/]+\.vtest\.tsx?$|\/(?:ai-panel-attachments|pane-notice|pane-view-find(?:-folder)?|selection-escape(?:-layers)?)\.vtest\.tsx$/;

/** Once a file is gone, Bun does not see it in the change, and Vitest cannot always tell who
 *  asked for it: a test that still does would not run. Of any kind: a test imports a `.txt`.
 *  A file that became a link is the same: both follow it to the other file. */
const A_TEST = /\.v?test\.tsx?$/;

/** Why a change needs the whole suite, or null. */
export function whyAll(changed: readonly string[]): string | null {
  for (const [files, reason] of REACHES_ALL) {
    const file = changed.find((each) => files.test(each));
    if (file) return `${file} changed (${reason})`;
  }
  return null;
}

function main(): number {
  const root = resolve(process.env.MARKDRAW_AFFECTED_ROOT ?? join(import.meta.dir, ".."));
  // Git runs a hook with the place of its own index in the environment.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_") || name === "GIT_INDEX_FILE"));
  const git = (...args: string[]): string[] => {
    const run = spawnSync("git", ["-c", "core.quotePath=false", ...args, "-z"], { cwd: root, env: env as NodeJS.ProcessEnv, encoding: "utf8", maxBuffer: 1 << 28 });
    if (run.status !== 0) throw new Error(`git ${args[0]}: ${run.error?.message ?? run.stderr.trim()}`);
    return run.stdout.split("\0").filter(Boolean);
  };

  const [name, flag, since, ...rest] = process.argv.slice(2);
  const isCommit = flag === "--commit";
  if ((name !== "bun" && name !== "ui") || (flag !== undefined && (isCommit ? since !== undefined : flag !== "--since" || !since)) || rest.length > 0) {
    console.error("usage: bun scripts/affected.ts bun|ui [--commit | --since <commit>]");
    return 2;
  }
  const suite = SUITES[name];
  const run = (command: readonly string[]): number => {
    const done = spawnSync(command[0]!, command.slice(1), { cwd: join(root, suite.folder), stdio: "inherit" });
    if (done.error) console.error(`affected: ${done.error.message}`);
    return done.status ?? 1;
  };

  let changed: string[];
  let readers: string[];
  let later: string[];
  try {
    changed = [...git("diff", "--name-only", "--no-renames", since ?? "HEAD"), ...git("ls-files", "--others", "--exclude-standard")];
    const tools = changed.some((file) => TOOLS.test(file));
    const files = [...new Set(git("ls-files", "--cached", "--others", "--exclude-standard"))];
    readers = files
      .filter((file) => suite.tests.test(file) && (tools || !OF_THE_TOOLS.test(file)) && existsSync(join(root, file)) && NOT_IMPORTED.test(readFileSync(join(root, file), "utf8")));
    later = isCommit && name === "ui" ? files.filter((file) => LONG.test(file) && !changed.includes(file) && !readers.includes(file)) : [];
  } catch (error) {
    console.log(`affected: all of ${name}: ${(error as Error).message}`);
    return run(suite.all);
  }
  const lost = (file: string) => !existsSync(join(root, file)) || lstatSync(join(root, file)).isSymbolicLink();
  const gone = changed.find((file) => !A_TEST.test(file) && lost(file));
  const reason = whyAll(changed) ?? (gone ? `${gone} is gone or is a link, and a test can still ask for it` : null);
  if (reason) {
    console.log(`affected: all of ${name}: ${reason}.`);
    return run(suite.all);
  }
  console.log(`affected: ${name}, for ${changed.length} changed files, and the ${readers.length} that read files by themselves.`);
  if (later.length > 0) console.log(`affected: the pull request also runs the long ones that the change reaches (${later.length} files are left out here).`);
  if (name === "ui") {
    // Vitest gives an empty sheet to who imports one: only a test that reads it can see the change.
    const files = [...new Set([...changed.filter((file) => !file.endsWith(".css")), ...readers])].map((file) => join(root, file)).filter((file) => existsSync(file));
    return files.length === 0 ? 0 : run(["bunx", "vitest", "related", "--run", "--passWithNoTests", "--config", "vitest.config.ts", ...later.flatMap((file) => ["--exclude", relative(suite.folder, file)]), ...files]);
  }
  const followed = run(["bun", "test", "--conditions", "browser", "--pass-with-no-tests", since ? `--changed=${since}` : "--changed"]);
  const read = readers.length === 0 ? 0 : run(["bun", "test", "--conditions", "browser", ...readers.map((file) => `./${file}`)]);
  return followed || read;
}

if (import.meta.main) process.exit(main());
