import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const script = join(import.meta.dir, "e2e-indexes.sh");
const hasLock = Bun.which("flock") !== null;
let home: string;

beforeEach(() => {
  mkdirSync(join(root, ".tmp"), { recursive: true });
  home = mkdtempSync(join(root, ".tmp/e2e-indexes-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function index(data: string, app: string): string {
  const file = join(home, data, app, "ai-index/one/index.sqlite");
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, "");
  return file;
}

const run = (commands: string, data?: string) =>
  Bun.spawn(["bash", "-euo", "pipefail", "-c", `. "$1"; ${commands}`, "_", script], {
    cwd: home,
    env: { PATH: process.env.PATH, HOME: home, ...(data === undefined ? {} : { XDG_DATA_HOME: data }) },
    stdin: "pipe",
    stdout: "pipe",
  });

test.skipIf(!hasLock)("a run takes away the indexes of the tests, and only them", async () => {
  const tests = index("data", "app.markdraw-e2e");
  const others = ["app.markdraw", "app.markdraw-dev"].map((app) => index("data", app));
  expect(await run("hold_e2e_indexes; clear_e2e_indexes", join(home, "data")).exited).toBe(0);
  expect(existsSync(tests)).toBe(false);
  expect(others.map((file) => existsSync(file))).toEqual([true, true]);
});

test("a run that started no app takes nothing away", async () => {
  const tests = index("data", "app.markdraw-e2e");
  expect(await run("clear_e2e_indexes", join(home, "data")).exited).toBe(0);
  expect(existsSync(tests)).toBe(true);
});

test.skipIf(!hasLock)("the indexes stay while another run is open, and the last one takes them away", async () => {
  const tests = index("data", "app.markdraw-e2e");
  const data = join(home, "data");
  const other = run("hold_e2e_indexes; echo open; read -r _; clear_e2e_indexes", data);
  await other.stdout.getReader().read();
  expect(await run("hold_e2e_indexes; clear_e2e_indexes", data).exited).toBe(0);
  expect(existsSync(tests)).toBe(true);
  other.stdin.write("\n");
  other.stdin.end();
  expect(await other.exited).toBe(0);
  expect(existsSync(tests)).toBe(false);
});

test.skipIf(!hasLock)("a data folder that is not absolute is not used, as in the app", async () => {
  const beside = index("data", "app.markdraw-e2e");
  const real = index(".local/share", "app.markdraw-e2e");
  expect(await run("hold_e2e_indexes; clear_e2e_indexes", "data").exited).toBe(0);
  expect([existsSync(beside), existsSync(real)]).toEqual([true, false]);
});

test("a run holds the indexes before the app starts, and only the end of it takes them away", () => {
  const lines = readFileSync(join(import.meta.dir, "run-e2e.sh"), "utf8").split("\n").filter((line) => !/^\s*#/.test(line));
  const only = (pattern: RegExp) => {
    const found = lines.flatMap((line, at) => (pattern.test(line) ? [at] : []));
    expect(found, String(pattern)).toHaveLength(1);
    return found[0]!;
  };
  const order = [
    /^\. scripts\/e2e-indexes\.sh$/, /^cleanup\(\) \{$/, /^\s+clear_e2e_indexes$/, /^trap cleanup EXIT INT TERM$/,
    /^hold_e2e_indexes$/, /^\(cd apps\/desktop && .*scripts\/dev\.sh /,
  ].map(only);
  expect(order).toEqual([...order].sort((a, b) => a - b));
  expect(lines.filter((line) => line.includes("ai-index"))).toEqual([]);
});
