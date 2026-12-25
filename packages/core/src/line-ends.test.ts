import { describe, expect, it } from "bun:test";
import fc from "fast-check";
import { normalizeLineEnds, restoreLineEnds } from "./line-ends.ts";

describe("normalizeLineEnds", () => {
  it.each([
    ["a\r\nb\rc\nd", "a\nb\nc\nd"],
    ["\r\r\n\r", "\n\n\n"],
    ["", ""],
    ["no end", "no end"],
    ["\uFEFFa\r\n", "\uFEFFa\n"],
  ])("%j becomes %j", (raw, text) => {
    expect(normalizeLineEnds(raw)).toBe(text);
  });
});

describe("restoreLineEnds", () => {
  it.each([
    ["one letter in a file with CRLF", "a\nB\nc\n", "a\r\nb\r\nc\r\n", "a\r\nB\r\nc\r\n"],
    ["a new line in a file with CRLF", "a\nnew\nb", "a\r\nb", "a\r\nnew\r\nb"],
    ["only CR", "a\nB\n", "a\rb\r", "a\rB\r"],
    ["a file with LF", "a\nb\n", "a\n", "a\nb\n"],
    ["a file with no line end", "a\nb", "a", "a\nb"],
    ["an empty file", "a\nb\n", "", "a\nb\n"],
    ["everything removed", "", "a\r\nb\r\n", ""],
    ["a BOM", "\uFEFFa\nB\n", "\uFEFFa\r\nb\r\n", "\uFEFFa\r\nB\r\n"],
    ["pasted CRLF in a file with LF", "a\r\nb", "a\nc", "a\nb"],
    // Mixed ends: the start and the end keep theirs, the middle gets the common one.
    ["mixed, the middle changed", "1\n2\nX\n4\n5\n", "1\n2\r\n3\n4\r\n5\r\n", "1\n2\r\nX\r\n4\r\n5\r\n"],
    ["mixed, lines added", "1\nx\ny\n2\n3\n", "1\n2\r\n3\r\n", "1\nx\r\ny\r\n2\r\n3\r\n"],
    ["mixed, a line removed", "1\n3\n4\n", "1\n2\r\n3\r\n4\n", "1\n3\r\n4\n"],
    ["mixed, a line after a last one with no end", "1\n2\n3", "1\n2\r\nx\r\n2", "1\n2\r\n3"],
    ["mixed, text added after the end", "1\n2\n3\n", "1\r\n2\n", "1\r\n2\n3\r\n"],
    ["mixed, repeated lines are not counted twice", "a\na\n", "a\r\na\na\r\n", "a\r\na\n"],
  ])("%s", (_name, text, original, expected) => {
    expect(restoreLineEnds(text, original)).toBe(expected);
  });

  const raw = fc.array(fc.constantFrom("a", "b", "", "\uFEFF", "\r\n", "\n", "\r"), { maxLength: 24 }).map((parts) => parts.join(""));

  it("gives back every byte of a text nobody changed", () => {
    fc.assert(fc.property(raw, (original) => {
      expect(restoreLineEnds(normalizeLineEnds(original), original)).toBe(original);
    }), { numRuns: 2_000 });
  });

  it("never changes the text, only its line ends, and uses only ends the file has", () => {
    fc.assert(fc.property(raw, raw, (text, original) => {
      const written = restoreLineEnds(text, original);
      expect(normalizeLineEnds(written)).toBe(normalizeLineEnds(text));
      const had = new Set(original.match(/\r\n|\r|\n/g) ?? ["\n"]);
      for (const end of written.match(/\r\n|\r|\n/g) ?? []) expect(had.has(end)).toBe(true);
    }), { numRuns: 2_000 });
  });
});
