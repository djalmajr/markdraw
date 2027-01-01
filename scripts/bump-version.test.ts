import { afterEach, describe, expect, it } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const REPO = join(import.meta.dir, "..");
const FILES = [
  "apps/desktop/package.json",
  "apps/desktop/src-tauri/Cargo.lock",
  "apps/desktop/src-tauri/Cargo.toml",
  "apps/desktop/src-tauri/tauri.conf.json",
  "bun.lock",
];

describe("bump-version.sh (MRK-405)", () => {
  const base = join(REPO, ".tmp/bump-version");
  mkdirSync(base, { recursive: true });
  let root = "";
  /** The real files, in a folder of the test. */
  const setup = () => {
    root = mkdtempSync(join(base, "run-"));
    for (const file of ["scripts/bump-version.sh", ...FILES]) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      cpSync(join(REPO, file), join(root, file));
    }
  };
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const bump = (version: string) => Bun.spawnSync(["bash", join(root, "scripts/bump-version.sh"), version]);
  const read = (folder: string) => FILES.map((file) => readFileSync(join(folder, file), "utf8").split("\n"));

  it("changes one line in each of the five files, and it is the one of the version", () => {
    setup();
    const result = bump("98.7.6-rc.5");
    expect(result.exitCode).toBe(0);
    const after = read(root);
    const changed = read(REPO).map((lines, i) => {
      expect(after[i]).toHaveLength(lines.length);
      return after[i]!.filter((line, n) => line !== lines[n]).map((line) => line.trim());
    });
    expect(changed).toEqual([
      ['"version": "98.7.6-rc.5",'],
      ['version = "98.7.6-rc.5"'],
      ['version = "98.7.6-rc.5"'],
      ['"version": "98.7.6-rc.5",'],
      ['"version": "98.7.6-rc.5",'],
    ]);
    const shown = result.stdout.toString();
    expect(shown).toContain("git push origin release/98.7.6 ");
    expect(shown).not.toContain("push origin main");
  });

  it("changes nothing when one of the files has no version", () => {
    setup();
    writeFileSync(join(root, "bun.lock"), "{}\n");
    const before = read(root);
    expect(bump("98.7.6").exitCode).not.toBe(0);
    expect(read(root)).toEqual(before);
  });
});
