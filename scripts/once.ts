// Runs a check of the Git hooks once for the same code.
//
//   bun scripts/once.ts commit <name> -- <command...>   runs it, and notes that it passed
//   bun scripts/once.ts push <name> -- <command...>     runs it, unless a commit just did
//
// The note says on what the check passed: every file of the project, what is
// installed, the texts that are generated, and the versions of the tools. The
// push trusts it only when all of that is the same, and the pushed code has no
// change that is not committed. In any doubt the command runs. Notes stay in the
// `.git` of this checkout, so none comes from another computer.
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

/** What a machine has outside of the project changes without a trace here. */
const MAX_AGE = 12 * 60 * 60 * 1000;
/** Folders of generated files that the checks read and Git ignores. */
const GENERATED = ["packages/i18n/src/paraglide"];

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
    if (existsSync(own)) copyFileSync(own, index);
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

/** The packages of one `node_modules`, each with the place that it leads to. */
function* packagesIn(folder: string): Generator<string> {
  for (const name of readdirSync(folder).sort()) {
    // `.vite`, `.astro`, `.bin`: what the tools keep there, not packages.
    if (name.startsWith(".")) continue;
    if (name.startsWith("@")) {
      yield* packagesIn(join(folder, name));
      continue;
    }
    let target = "";
    try {
      target = readlinkSync(join(folder, name));
    } catch {
      // A folder of its own.
    }
    const place = target ? relative(root, resolve(folder, target)) : "";
    // Nothing tells when a package outside of the project changes.
    if (place === ".." || place.startsWith(`..${sep}`)) throw new Error(`${name} is linked from outside of the project`);
    yield `${relative(root, folder)}/${name} ${place}`;
  }
}

/** What a check sees now. Throws when nobody can tell. */
function seen(): { tree: string; all: string } {
  const tree = files();
  const hash = createHash("sha256");
  const add = (name: string, value: string | Buffer) => hash.update(`${name}\0${value.length}\0`).update(value).update("\0");
  add("tree", tree);
  for (const group of ["", "packages", "apps"]) {
    const folder = join(root, group);
    if (!existsSync(folder)) continue;
    for (const each of group ? readdirSync(folder).sort() : [""]) {
      const modules = join(folder, each, "node_modules");
      if (!existsSync(modules)) continue;
      add("packages", [...packagesIn(modules)].join("\n"));
      if (existsSync(join(modules, ".bun"))) add("installed", readdirSync(join(modules, ".bun")).sort().join("\n"));
    }
    for (const each of group ? readdirSync(folder).sort() : [""]) {
      if (!statSync(join(folder, each)).isDirectory()) continue;
      for (const name of readdirSync(join(folder, each)).sort()) if (/^\.env(?:\.|$)/.test(name)) add(name, readFileSync(join(folder, each, name)));
    }
  }
  for (const folder of GENERATED) {
    if (!existsSync(join(root, folder))) throw new Error(`${folder} is not there`);
    for (const path of filesIn(join(root, folder))) add(relative(root, path), readFileSync(path));
  }
  add("bun", `${Bun.version} ${process.platform} ${process.arch}`);
  add("rust", spawnSync("rustc", ["-vV"], { cwd: root, env: plainEnv as NodeJS.ProcessEnv, encoding: "utf8" }).stdout ?? "none");
  return { tree, all: hash.digest("hex") };
}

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
  const note = JSON.parse(readFileSync(path, "utf8")) as { command?: unknown; seen?: unknown; at?: unknown };
  if (note.command !== command || typeof note.at !== "number") return "the last commit ran another command";
  const age = Date.now() - note.at;
  if (!(age >= 0 && age < MAX_AGE)) return "it is long since a commit ran it";
  const now = seen();
  if (now.tree !== output("git", ["rev-parse", "HEAD^{tree}"])) return "there are changes that are not committed";
  return note.seen === now.all ? null : "something changed since a commit ran it";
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
    if (seen().all !== before.all) return;
    const path = join(notes(), `${name}.json`);
    writeFileSync(`${path}.new`, JSON.stringify({ command: line, seen: before.all, at: Date.now() }));
    renameSync(`${path}.new`, path);
  });
}
process.exit(run.status ?? 1);
