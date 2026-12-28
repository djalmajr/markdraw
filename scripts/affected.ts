// Runs the tests that a change can break, and not the others.
//
//   bun scripts/affected.ts bun|ui                  what is not committed yet (the commit hook)
//   bun scripts/affected.ts bun|ui --since <commit> what changed since that commit too
//
// It makes a commit faster and approves nothing: only the whole suites do, on the pull
// request (VALIDATION.md, "When to run what"). Bun and Vitest follow the imports. What
// they cannot follow is here: a change that reaches every test runs them all, and a test
// that reads or starts a file that it does not import always runs.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

/** What every test depends on and none imports. */
export const REACHES_ALL: [RegExp, string][] = [
  [/(?:^|\/)(?:package\.json|bun\.lock|bunfig\.toml|\.env[^/]*)$|^patches\//, "what is installed"],
  [/(?:^|\/)(?:tsconfig[^/]*\.json|vite(?:st)?\.config\.[^/]+)$|^(?:lefthook\.yml|\.github\/.+)$/, "the settings of the tools"],
  [/^test-setup\.ts$|^packages\/ui\/src\/lib\/(?:happy-dom-nodes|test-memory)\.ts$|^tools\/coverage\/(?:product|vitest\.setup)\.mjs$/, "what the tests start with"],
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
  bun: { folder: ".", tests: /\.test\.tsx?$/, all: ["bun", "test"] },
  ui: { folder: "packages/ui", tests: /^packages\/ui\/src\/.+\.vtest\.tsx?$/, all: ["bunx", "vitest", "run", "--config", "vitest.config.ts"] },
} as const;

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
  if ((name !== "bun" && name !== "ui") || (flag !== undefined && (flag !== "--since" || !since)) || rest.length > 0) {
    console.error("usage: bun scripts/affected.ts bun|ui [--since <commit>]");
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
  try {
    changed = [...git("diff", "--name-only", "--no-renames", since ?? "HEAD"), ...git("ls-files", "--others", "--exclude-standard")];
    const tools = changed.some((file) => TOOLS.test(file));
    readers = [...new Set(git("ls-files", "--cached", "--others", "--exclude-standard"))]
      .filter((file) => suite.tests.test(file) && (tools || !OF_THE_TOOLS.test(file)) && existsSync(join(root, file)) && NOT_IMPORTED.test(readFileSync(join(root, file), "utf8")));
  } catch (error) {
    console.log(`affected: all of ${name}: ${(error as Error).message}`);
    return run(suite.all);
  }
  const reason = whyAll(changed);
  if (reason) {
    console.log(`affected: all of ${name}: ${reason}.`);
    return run(suite.all);
  }
  console.log(`affected: ${name}, for ${changed.length} changed files, and the ${readers.length} that read files by themselves.`);
  if (name === "ui") {
    const files = [...new Set([...changed, ...readers])].map((file) => join(root, file)).filter((file) => existsSync(file));
    return files.length === 0 ? 0 : run(["bunx", "vitest", "related", "--run", "--passWithNoTests", "--config", "vitest.config.ts", ...files]);
  }
  const followed = run(["bun", "test", "--pass-with-no-tests", since ? `--changed=${since}` : "--changed"]);
  const read = readers.length === 0 ? 0 : run(["bun", "test", ...readers.map((file) => `./${file}`)]);
  return followed || read;
}

if (import.meta.main) process.exit(main());
