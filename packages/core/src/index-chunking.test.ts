import { describe, expect, it } from "bun:test";
import { chunkDocument } from "./index-chunking.ts";

describe("chunkDocument", () => {
  it("splits a markdown doc into heading-delimited sections with a nested path", () => {
    const content = ["# Guide", "intro line", "", "## Auth", "oauth stuff", "", "## Database", "postgres stuff"].join(
      "\n",
    );
    const chunks = chunkDocument("guide.md", content);
    expect(chunks.map((c) => c.heading)).toEqual(["Guide", "Auth", "Database"]);
    expect(chunks.map((c) => c.headingPath)).toEqual(["Guide", "Guide > Auth", "Guide > Database"]);
    expect(chunks[0]!.index).toBe(0);
    expect(chunks[1]!.index).toBe(1);
    expect(chunks[1]!.startLine).toBe(3); // "## Auth" is line index 3
    expect(chunks[1]!.text).toContain("oauth stuff");
    expect(chunks[2]!.text).toContain("postgres stuff");
  });

  it("captures a headingless preamble before the first heading", () => {
    const content = ["preamble text", "", "# Title", "body"].join("\n");
    const chunks = chunkDocument("notes.md", content);
    expect(chunks[0]!.heading).toBe("");
    expect(chunks[0]!.headingLevel).toBe(0);
    expect(chunks[0]!.headingPath).toBe("");
    expect(chunks[0]!.text).toBe("preamble text");
    expect(chunks[1]!.heading).toBe("Title");
  });

  it("returns a single chunk for a file with no headings", () => {
    const chunks = chunkDocument("flat.md", "just some prose\nover two lines");
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.heading).toBe("");
    expect(chunks[0]!.text).toBe("just some prose\nover two lines");
  });

  it("sub-splits an oversized section, keeping the heading and contiguous ords", () => {
    const big = Array.from({ length: 60 }, (_, i) => `line ${i} with some filler text`).join("\n");
    const content = `## Big\n${big}`;
    const chunks = chunkDocument("big.md", content, { maxChars: 200 });
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((c) => c.heading === "Big")).toBe(true);
    expect(chunks.map((c) => c.index)).toEqual(chunks.map((_, i) => i)); // contiguous 0..n
    for (const c of chunks) expect(c.text.length).toBeLessThanOrEqual(220);
  });

  it("handles asciidoc headings (level = count of '=')", () => {
    const content = ["= Doc", "lead", "", "== Section", "detail"].join("\n");
    const chunks = chunkDocument("doc.adoc", content);
    expect(chunks.map((c) => c.heading)).toEqual(["Doc", "Section"]);
    expect(chunks[0]!.headingLevel).toBe(1);
    expect(chunks[1]!.headingLevel).toBe(2);
    expect(chunks[1]!.headingPath).toBe("Doc > Section");
  });

  it("drops a sibling heading from the ancestor path when levels are equal", () => {
    const content = ["## A", "a", "## B", "b"].join("\n");
    const chunks = chunkDocument("x.md", content);
    expect(chunks.map((c) => c.headingPath)).toEqual(["A", "B"]); // B does not nest under A
  });

  it("keeps the whole front matter in the first section, without a heading", () => {
    const content = "---\ntitle: X\ntags: [e2e, demo]\n---\n\n# Real\nbody";
    const chunks = chunkDocument("notes.md", content);
    expect(chunks).toEqual([
      {
        index: 0,
        heading: "",
        headingLevel: 0,
        headingPath: "",
        startLine: 0,
        endLine: 4,
        text: "---\ntitle: X\ntags: [e2e, demo]\n---",
      },
      {
        index: 1,
        heading: "Real",
        headingLevel: 1,
        headingPath: "Real",
        startLine: 5,
        endLine: 6,
        text: "# Real\nbody",
      },
    ]);
  });

  it("loses no line of a front matter larger than one chunk", () => {
    const block = ["---", ...Array.from({ length: 80 }, (_, i) => `key${i}: value ${i}`), "---"];
    const lines = [...block, "# Real", "body"];
    const chunks = chunkDocument("notes.md", lines.join("\n"), { maxChars: 200 });
    expect(chunks.map((c) => c.text).join("\n").split("\n")).toEqual(lines);
    const last = chunks.pop()!;
    expect(last.heading).toBe("Real");
    expect(last.startLine).toBe(82);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((c) => c.heading === "" && c.headingPath === "")).toBe(true);
  });

  it("indexes a file that is only front matter", () => {
    const chunks = chunkDocument("notes.md", "---\ntitle: X\n---\n");
    expect(chunks.map((c) => [c.heading, c.text])).toEqual([["", "---\ntitle: X\n---"]]);
  });
});
