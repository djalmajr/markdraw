import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { Glob } from "bun";

/** `(?i:…)`, `(?s-i:…)`: a group with its own flags. */
const OWN_FLAGS = /\(\?(?:[ims]+(?:-[ims]*)?|-[ims]+):/;

// The page of the app is the one of the system. An older one does not know such a
// group: the whole file fails to load, and the window stays empty. Bun knows it, and
// the type check says nothing.
describe("the regular expressions of the app", () => {
  it("have no group with its own flags", async () => {
    const root = join(import.meta.dir, "../../..");
    const found: string[] = [];
    let read = 0;
    for await (const path of new Glob("{packages,apps}/*/src/**/*.{ts,tsx}").scan(root)) {
      if (path.includes("node_modules") || /\.v?test\.tsx?$/.test(path)) continue;
      read++;
      if (OWN_FLAGS.test(await Bun.file(join(root, path)).text())) found.push(path);
    }
    expect(read).toBeGreaterThan(300);
    expect(found).toEqual([]);
  });

  it("are read right by this test", () => {
    for (const bad of ["(?i:a)", "(?s-i:a)", "(?-i:a)"]) expect(OWN_FLAGS.test(bad)).toBe(true);
    for (const good of ["(?:a)", "(?=a)", "(?<!a)", "(?<name>a)"]) expect(OWN_FLAGS.test(good)).toBe(false);
  });
});
