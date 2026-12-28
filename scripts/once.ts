// Runs a check of the Git hooks once for the same code.
//
//   bun scripts/once.ts commit <name> -- <command...>   runs it, and notes that it passed
//   bun scripts/once.ts push <name> -- <command...>     runs it, unless a commit just did
//
// The note says on what the check passed: every file of the project, what is
// installed, the texts that are generated, the versions of the tools and the
// environment. The push trusts it only when all of that is the same, and the
// pushed code has no change that is not committed. In any doubt the command runs.
// Notes stay in the `.git` of this checkout, so none comes from another computer.
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** What a machine has outside of the project changes without a trace here. */
const MAX_AGE = 12 * 60 * 60 * 1000;
/** Folders of generated files that the checks read and Git ignores. */
const GENERATED = ["packages/i18n/src/paraglide"];

/** What differs between two terminals, or two hooks, and no check reads. */
const NOT_READ = /^(?:_|PWD|OLDPWD|SHLVL|(?:GIT|LEFTHOOK|HC|SOHO|HEAVY)_.*)$/;

const root = resolve(process.env.MARKDRAW_ONCE_ROOT ?? join(import.meta.dir, ".."));

/** Git runs a hook with the place of its own index and folder in the environment. */
const plainEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));

function output(command: string, args: string[], env: Record<string, string | undefined> = plainEnv): string {
  const run = spawnSync(command, args, { cwd: root, env: env as NodeJS.ProcessEnv, encoding: "utf8", maxBuffer: 1 << 28 });
  if (run.status !== 0) throw new Error(`${command} ${args[0]}: ${run.error?.message ?? run.stderr.trim()}`);
  return run.stdout.trim();
}

const notes = () => resolve(root, output("git", ["rev-parse", "--git-path", "checks-passed"]));

/** The tree of all files as they are now, the ones that no commit has included. */
function files(): string {
  const index = join(notes(), `index-${randomUUID()}`);
  mkdirSync(dirname(index), { recursive: true });
  try {
    // With what Git knows of each file, only the changed ones are read.
    const own = resolve(root, output("git", ["rev-parse", "--git-path", "index"]));
    if (existsSync(own)) {
      copyFileSync(own, index);
      // Git reads again a file that changed in the second in which its index was written,
      // by the time of the index: the copy keeps it.
      const { atime, mtime } = statSync(own);
      utimesSync(index, atime, mtime);
    }
    const env = { ...plainEnv, GIT_INDEX_FILE: index };
    output("git", ["add", "--all", "--", "."], env);
    return output("git", ["write-tree"], env);
  } finally {
    rmSync(index, { force: true });
  }
}

function* filesIn(folder: string): Generator<string> {
  for (const entry of readdirSync(folder, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) yield* filesIn(path);
    else yield path;
  }
}

const isOutside = (path: string) => {
  const place = relative(root, path);
  return place === ".." || place.startsWith(`..${sep}`) || isAbsolute(place);
};

/** Each installed file with its size and the time of its last change: to read them
 *  all would take longer than some of the checks. */
function* installedIn(folder: string): Generator<string> {
  for (const entry of readdirSync(folder, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    // `.vite`, `.astro`, `.bin`: what the tools keep there while they run.
    if (entry.name.startsWith(".") && entry.name !== ".bun" && basename(folder) === "node_modules") continue;
    const path = join(folder, entry.name);
    const name = relative(root, path);
    if (entry.isSymbolicLink()) {
      const target = readlinkSync(path);
      // Nothing tells when a package outside of the project changes.
      if (isOutside(resolve(folder, target))) throw new Error(`${name} is linked from outside of the project`);
      yield `${name} ${target}`;
    } else if (entry.isDirectory()) {
      yield* installedIn(path);
    } else {
      const { size, mtimeMs } = statSync(path);
      yield `${name} ${size} ${mtimeMs}`;
    }
  }
}

const digest = (parts: Iterable<string | Buffer>) => {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(`${part.length}\0`).update(part);
  return hash.digest("hex");
};

/** What a check sees now, by the name that the person is told. Throws when nobody can tell. */
function seen(): Record<string, string> {
  const folders = ["", "packages", "apps"].filter((group) => existsSync(join(root, group))).flatMap((group) =>
    group ? readdirSync(join(root, group)).sort().map((each) => join(root, group, each)).filter((each) => statSync(each).isDirectory()) : [root]);
  const modules = folders.map((folder) => join(folder, "node_modules")).filter((folder) => existsSync(folder));
  const settings = folders.flatMap((folder) =>
    readdirSync(folder).sort().filter((name) => /^\.env(?:\.|$)/.test(name)).map((name) => join(folder, name)));
  const texts = GENERATED.flatMap((folder) => {
    if (!existsSync(join(root, folder))) throw new Error(`${folder} is not there`);
    return [...filesIn(join(root, folder))];
  });
  const withContent = (paths: string[]) => digest(paths.flatMap((path) => [relative(root, path), readFileSync(path)]));
  const rust = spawnSync("rustc", ["-vV"], { cwd: root, env: plainEnv as NodeJS.ProcessEnv, encoding: "utf8" }).stdout ?? "no Rust";
  return {
    code: files(),
    packages: digest(modules.flatMap((folder) => [...installedIn(folder)])),
    texts: withContent(texts),
    settings: withContent(settings),
    tools: `Bun ${Bun.version} ${process.platform} ${process.arch}\n${rust}`,
    environment: digest(Object.entries(process.env).filter(([name]) => !NOT_READ.test(name)).sort(([a], [b]) => (a < b ? -1 : 1)).flatMap(([name, value]) => [name, value ?? ""])),
  };
}

/** The parts that are not the same. */
const changed = (before: Record<string, unknown>, now: Record<string, string>) => Object.keys(now).filter((part) => before[part] !== now[part]);

const attempt = <T,>(task: () => T): T | null => {
  try {
    return task();
  } catch (error) {
    console.log(`once: ${(error as Error).message}`);
    return null;
  }
};

/** Why the command has to run, or null when a commit did it on this same code. */
function reasonToRun(name: string, command: string): string | null {
  const path = join(notes(), `${name}.json`);
  if (!existsSync(path)) return "no commit ran it here";
  const note = JSON.parse(readFileSync(path, "utf8")) as { command?: unknown; seen?: Record<string, unknown>; at?: unknown };
  if (note.command !== command || typeof note.at !== "number") return "the last commit ran another command";
  const age = Date.now() - note.at;
  if (!(age >= 0 && age < MAX_AGE)) return "it is long since a commit ran it";
  const now = seen();
  if (now.code !== output("git", ["rev-parse", "HEAD^{tree}"])) return "there are changes that are not committed";
  const other = changed(note.seen ?? {}, now);
  return other.length === 0 ? null : `not the same as at the commit: ${other.join(", ")}`;
}

const [mode, name, dashes, ...command] = process.argv.slice(2);
if ((mode !== "commit" && mode !== "push") || !name || !/^[a-z0-9-]+$/.test(name) || dashes !== "--" || command.length === 0) {
  console.error("usage: bun scripts/once.ts commit|push <name> -- <command...>");
  process.exit(2);
}
const line = JSON.stringify([relative(root, process.cwd()), ...command]);

if (mode === "push") {
  const told = attempt(() => ({ why: reasonToRun(name, line) }));
  if (told?.why === null) {
    console.log(`once: ${name} passed at the commit, on this same code. Not run again.`);
    process.exit(0);
  }
  if (told) console.log(`once: ${name} runs: ${told.why}.`);
}

const before = mode === "commit" ? attempt(seen) : null;
// An older note says nothing of this run, whatever its end.
if (mode === "commit") attempt(() => rmSync(join(notes(), `${name}.json`), { force: true }));
const run = spawnSync(command[0]!, command.slice(1), { stdio: "inherit" });
if (run.error) console.error(`once: ${run.error.message}`);
if (run.status === 0 && before) {
  attempt(() => {
    // A file that changed meanwhile: nobody knows which one the check read.
    if (changed(before, seen()).length > 0) return;
    const path = join(notes(), `${name}.json`);
    const draft = `${path}.${randomUUID()}`;
    writeFileSync(draft, JSON.stringify({ command: line, seen: before, at: Date.now() }));
    renameSync(draft, path);
  });
}
process.exit(run.status ?? 1);
