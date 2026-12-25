import { describe, expect, it } from "bun:test";
import { documentText, moveLineEnds, rememberLineEnds, textForDisk } from "./file-line-ends.ts";

describe("the line ends of the documents (MRK-239)", () => {
  it("a tab gets the text with \\n, and the write gives back what the disk has", () => {
    expect(documentText("/ws/a.md", "a\r\nb\r\n")).toBe("a\nb\n");
    expect(textForDisk("/ws/a.md", "a\nB\n", "a\r\nb\r\n")).toBe("a\r\nB\r\n");
    // Somebody else changed them meanwhile: the ones of the disk stay.
    expect(textForDisk("/ws/a.md", "a\nB\n", "a\nb\n")).toBe("a\nB\n");
  });

  it.each([["gone", undefined], ["empty", ""], ["cut before the first line end", "a"]])("%s: the ends of the last whole text", (_how, raw) => {
    documentText("/ws/b.md", "a\r\nb\nc\r\n");
    expect(textForDisk("/ws/b.md", "a\nb\nC\n", raw)).toBe("a\r\nb\nC\r\n");
  });

  it("a file nobody read, or that has \\n now, uses \\n", () => {
    expect(textForDisk("/ws/new.md", "a\nb\n")).toBe("a\nb\n");
    documentText("/ws/c.md", "a\r\n");
    rememberLineEnds("/ws/c.md", "a\n");
    expect(textForDisk("/ws/c.md", "a\nb\n")).toBe("a\nb\n");
  });

  it("they follow a file, and a folder, to the new name", () => {
    documentText("/ws/docs/d.md", "a\r\n");
    documentText("/ws/docs-2/e.md", "a\r\n");
    moveLineEnds("/ws/docs", "/ws/papers");
    expect(textForDisk("/ws/papers/d.md", "a\nb\n")).toBe("a\r\nb\r\n");
    expect(textForDisk("/ws/docs/d.md", "a\nb\n")).toBe("a\nb\n");
    expect(textForDisk("/ws/docs-2/e.md", "a\nb\n")).toBe("a\r\nb\r\n");
  });
});
