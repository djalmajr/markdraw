import { describe, expect, it } from "bun:test";
import { createLastWrites } from "./last-writes.ts";

function known(isWriting = () => false) {
  const writes = createLastWrites(isWriting);
  writes.wrote("/d/a.md", "ours");
  return writes;
}

describe("createLastWrites", () => {
  it("only the last text the app wrote to that file is ours", () => {
    const writes = known();
    writes.wrote("/d/a.md", "newer");
    expect([writes.isOurs("/d/a.md", "newer"), writes.isOurs("/d/a.md", "ours"), writes.isOurs("/d/b.md", "newer")]).toEqual([true, false, false]);
  });

  for (const [what, found] of [["another text", "theirs"], ["no text", null], ["an empty text", ""]] as const) {
    it(`a read that found ${what} ends it, also when ours comes back`, () => {
      const writes = known();
      expect(writes.reading("/d/a.md")(found)).toBe(true);
      expect(writes.isOurs("/d/a.md", "ours")).toBe(false);
      writes.reading("/d/a.md")("ours");
      expect(writes.isOurs("/d/a.md", "ours")).toBe(false);
    });
  }

  it("a read that found ours, or of another file, changes nothing", () => {
    const writes = known();
    writes.reading("/d/a.md")("ours");
    writes.reading("/d/b.md")("theirs");
    expect(writes.isOurs("/d/a.md", "ours")).toBe(true);
  });

  it("a read that began before our write says nothing: it may have the older text", () => {
    const writes = known();
    const found = writes.reading("/d/a.md");
    writes.wrote("/d/a.md", "newer");
    expect(found("ours")).toBe(false);
    expect(writes.isOurs("/d/a.md", "newer")).toBe(true);
  });

  it("a write of another file during the read changes nothing", () => {
    const writes = known();
    const found = writes.reading("/d/a.md");
    writes.wrote("/d/b.md", "other");
    expect(found("older")).toBe(true);
    expect(writes.isOurs("/d/a.md", "ours")).toBe(false);
  });

  it("a read that began before our write, and the file renamed meanwhile, says nothing", () => {
    const writes = known();
    writes.moved("/d/a.md", "/d/c.md");
    const found = writes.reading("/d/c.md");
    writes.wrote("/d/c.md", "newer");
    writes.moved("/d", "/e");
    writes.moved("/e", "/d");
    expect([found("ours"), writes.isOurs("/d/c.md", "newer")]).toEqual([false, true]);
  });

  it("a read beside a write that did not end says nothing", () => {
    const writes = known(() => true);
    expect(writes.reading("/d/a.md")("our")).toBe(false);
    expect(writes.isOurs("/d/a.md", "ours")).toBe(true);
  });

  it("a rename of the file, or of its folder, takes it along; one with a similar name does not", () => {
    const writes = known();
    writes.moved("/d/a.md", "/d/b.md");
    writes.moved("/d", "/e");
    writes.moved("/e/b", "/x");
    expect([writes.isOurs("/e/b.md", "ours"), writes.isOurs("/d/a.md", "ours")]).toEqual([true, false]);
  });

  it("keeps only the files that are asked for", () => {
    const writes = known();
    writes.wrote("/d/b.md", "other");
    writes.retain((path) => path === "/d/b.md");
    expect([writes.isOurs("/d/a.md", "ours"), writes.isOurs("/d/b.md", "other")]).toEqual([false, true]);
  });
});
