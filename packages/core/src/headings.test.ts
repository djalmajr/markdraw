import { describe, expect, it } from "bun:test";
import {
  extractAsciidocHeadings,
  extractHeadings,
  extractMarkdownHeadings,
} from "./headings.ts";

describe("extractMarkdownHeadings", () => {
  it("extracts ATX headings of every level", () => {
    const md = [
      "# H1",
      "## H2",
      "### H3",
      "#### H4",
      "##### H5",
      "###### H6",
    ].join("\n");
    const out = extractMarkdownHeadings(md);
    expect(out.map((h) => h.level)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(out.map((h) => h.text)).toEqual(["H1", "H2", "H3", "H4", "H5", "H6"]);
    expect(out.map((h) => h.line)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it("ATX requires a space after the `#`s — `#title` is not a heading", () => {
    // Mutation captured: relaxing the regex to allow no-space variants
    // would surface `#tag` (used for inline tagging) as level-1 headings.
    expect(extractMarkdownHeadings("#tag")).toEqual([]);
    expect(extractMarkdownHeadings("# real heading")).toEqual([
      { level: 1, text: "real heading", line: 0 },
    ]);
  });

  it("Setext H1: the title is the line above the `===` underline", () => {
    // Mutation captured: a buggy parser that emits the underline line
    // instead of the title line would have line=1 and text="===".
    const md = ["Title", "====="].join("\n");
    const out = extractMarkdownHeadings(md);
    expect(out).toEqual([{ level: 1, text: "Title", line: 0 }]);
  });

  it("Setext H2: dashes underline yields level 2", () => {
    const md = ["Subtitle", "--------"].join("\n");
    expect(extractMarkdownHeadings(md)).toEqual([
      { level: 2, text: "Subtitle", line: 0 },
    ]);
  });

  it("ignores `#` lines that live inside fenced code blocks", () => {
    // Regression guard: code samples often contain `#` lines for shell
    // prompts or comments. Picking those up would pollute the symbol list.
    const md = [
      "# Real",
      "```",
      "# Not a heading",
      "## Also not",
      "```",
      "## Also Real",
    ].join("\n");
    const out = extractMarkdownHeadings(md);
    expect(out.map((h) => h.text)).toEqual(["Real", "Also Real"]);
  });

  it("strips trailing `#`s from ATX headings (closing sequence is optional)", () => {
    expect(extractMarkdownHeadings("## Title ##")).toEqual([
      { level: 2, text: "Title", line: 0 },
    ]);
    expect(extractMarkdownHeadings("## About C#")).toEqual([
      { level: 2, text: "About C#", line: 0 },
    ]);
  });

  it("returns empty list for source with no headings", () => {
    expect(extractMarkdownHeadings("just paragraph\nwith two lines")).toEqual([]);
  });

  it("preserves heading order even when ATX and Setext are interleaved", () => {
    const md = [
      "# First",
      "",
      "Second",
      "======",
      "",
      "## Third",
    ].join("\n");
    const out = extractMarkdownHeadings(md);
    expect(out.map((h) => h.text)).toEqual(["First", "Second", "Third"]);
    expect(out.map((h) => h.level)).toEqual([1, 1, 2]);
  });
});

describe("extractAsciidocHeadings", () => {
  it("level equals the number of `=` signs", () => {
    // Mutation captured: an off-by-one (`level - 1` or `level + 1`) breaks
    // this exact mapping.
    const adoc = [
      "= Doc Title",
      "== Section",
      "=== Subsection",
      "==== Sub-sub",
    ].join("\n");
    const out = extractAsciidocHeadings(adoc);
    expect(out.map((h) => h.level)).toEqual([1, 2, 3, 4]);
    expect(out.map((h) => h.text)).toEqual(["Doc Title", "Section", "Subsection", "Sub-sub"]);
  });

  it("ignores `=` lines inside listing blocks (---- delimited)", () => {
    const adoc = [
      "= Real",
      "----",
      "== Not a heading",
      "----",
      "== Also Real",
    ].join("\n");
    const out = extractAsciidocHeadings(adoc);
    expect(out.map((h) => h.text)).toEqual(["Real", "Also Real"]);
  });

  it("requires a space between `=` and text", () => {
    expect(extractAsciidocHeadings("==no-space")).toEqual([]);
    expect(extractAsciidocHeadings("== with space")).toEqual([
      { level: 2, text: "with space", line: 0 },
    ]);
  });
});

describe("extractHeadings (dispatch by filename)", () => {
  it("returns markdown headings for .md, .markdown, .mdown files", () => {
    expect(extractHeadings("foo.md", "# Hi").map((h) => h.text)).toEqual(["Hi"]);
    expect(extractHeadings("foo.markdown", "## Bye").map((h) => h.text)).toEqual(["Bye"]);
  });

  it("returns asciidoc headings for .adoc, .asciidoc, .asc files", () => {
    expect(extractHeadings("foo.adoc", "= Hi").map((h) => h.text)).toEqual(["Hi"]);
    expect(extractHeadings("foo.asciidoc", "= Hi").map((h) => h.text)).toEqual(["Hi"]);
  });

  it("returns empty for unknown extensions", () => {
    expect(extractHeadings("foo.txt", "# Hi")).toEqual([]);
    expect(extractHeadings("foo.json", "# Hi")).toEqual([]);
  });
});

describe("front matter gives no heading", () => {
  const REAL = (line: number) => [{ level: 1, text: "Real", line }];

  it("the last line of the block is not a Setext title, and later lines keep their number", () => {
    const md = "---\ntitle: X\ntags: [e2e, demo]\n---\n\n# Real\n\nSub\n---\n";
    expect(extractMarkdownHeadings(md)).toEqual([
      { level: 1, text: "Real", line: 5 },
      { level: 2, text: "Sub", line: 7 },
    ]);
  });

  it("a heading right after the closing `---` keeps its line", () => {
    expect(extractMarkdownHeadings("---\ntitle: X\n---\n# Real")).toEqual(REAL(3));
  });

  it("YAML comments inside the block are not ATX headings", () => {
    expect(extractMarkdownHeadings("---\n# comment\ntitle: X\n## other\n---\n# Real")).toEqual(REAL(5));
  });

  it("a code fence inside a YAML value does not hide the headings after the block", () => {
    expect(extractMarkdownHeadings("---\nnote: |\n  ```\n---\n# Real")).toEqual(REAL(4));
  });

  it("Windows line ends: no heading from the block, ATX and Setext after it are found", () => {
    const md = "---\r\ntitle: X\r\n---\r\n\r\n# Real\r\n\r\nSub\r\n---\r\n\r\n## Closed ##\r\n\r\nTop\r\n===\r\n";
    expect(extractMarkdownHeadings(md)).toEqual([
      { level: 1, text: "Real", line: 4 },
      { level: 2, text: "Sub", line: 6 },
      { level: 2, text: "Closed", line: 9 },
      { level: 1, text: "Top", line: 11 },
    ]);
  });

  it.each(["\n", "\r\n"])("a heading without text gives no row (line end %j)", (end) => {
    expect(extractMarkdownHeadings(["## ", "##  ", "# Real"].join(end))).toEqual(REAL(2));
    expect(extractAsciidocHeadings(["== ", "= Real"].join(end))).toEqual(REAL(1));
  });

  it("a heading without text is not the title of the underline below it", () => {
    for (const mark of ["##", "## ", "##  "]) for (const under of ["---", "==="]) {
      expect(extractMarkdownHeadings(`${mark}\n${under}\n\n# Real`)).toEqual(REAL(3));
    }
    expect(extractMarkdownHeadings("#tag\n---")).toEqual([{ level: 2, text: "#tag", line: 0 }]);
  });

  it("a lone carriage return is not a line end, and not the text of a heading", () => {
    expect(extractMarkdownHeadings("# Old Mac\rtext\r## B\rend")).toEqual([]);
    expect(extractAsciidocHeadings("= Old Mac\rtext")).toEqual([]);
  });

  it("a file that is only front matter has no headings", () => {
    expect(extractMarkdownHeadings("---\ntitle: X\n---")).toEqual([]);
    expect(extractMarkdownHeadings("---\ntitle: X\n---\n")).toEqual([]);
  });

  // The preview's parser refuses the blocks below and renders them as
  // document text, so their headings stay in the list.
  it("`...` does not close the block", () => {
    expect(extractMarkdownHeadings("---\ntitle: X\n...\n\nSub\n---\n")).toEqual([
      { level: 2, text: "Sub", line: 4 },
    ]);
    expect(extractMarkdownHeadings("---\n# Real\ntitle: X\n...\n\ntext")).toEqual(REAL(1));
  });

  it("a byte order mark before `---` means no front matter", () => {
    expect(extractMarkdownHeadings("\uFEFF---\ntitle: X\n---\n\n# Real")).toEqual([
      { level: 2, text: "title: X", line: 1 },
      { level: 1, text: "Real", line: 4 },
    ]);
  });

  it("a block without an end is document text", () => {
    expect(extractMarkdownHeadings("---\ntitle: X\n\n# Real\n\n## Next")).toEqual([
      { level: 1, text: "Real", line: 3 },
      { level: 2, text: "Next", line: 5 },
    ]);
  });

  it("an empty block gives no heading and hides none", () => {
    expect(extractMarkdownHeadings("---\n---\n\n# Real")).toEqual(REAL(3));
    expect(extractMarkdownHeadings("---\n\n---\n\n# Real")).toEqual(REAL(4));
  });

  it("a block with only comments is document text", () => {
    expect(extractMarkdownHeadings("---\n# Real\n---\n\n# Next")).toEqual([
      { level: 1, text: "Real", line: 1 },
      { level: 1, text: "Next", line: 4 },
    ]);
  });

  it("`---` that is not on the first line does not open a block", () => {
    expect(extractMarkdownHeadings("\n---\ntitle: X\n---\n# Real")).toEqual([
      { level: 2, text: "title: X", line: 2 },
      { level: 1, text: "Real", line: 4 },
    ]);
    expect(extractMarkdownHeadings("# Real\n\n---\ntitle: X\n---\n")).toEqual([
      { level: 1, text: "Real", line: 0 },
      { level: 2, text: "title: X", line: 3 },
    ]);
  });

  it("a thematic break on the first line does not hide the headings up to the next one", () => {
    expect(extractMarkdownHeadings("---\n\n# Real\n\ntext\n\n---\n\n# Next")).toEqual([
      { level: 1, text: "Real", line: 2 },
      { level: 1, text: "Next", line: 8 },
    ]);
  });

  it("AsciiDoc: front matter gives no heading and later lines keep their number", () => {
    const adoc = "---\ntitle: X\n== key: value\n---\n= Real\n\n== Sub";
    expect(extractAsciidocHeadings(adoc)).toEqual([
      { level: 1, text: "Real", line: 4 },
      { level: 2, text: "Sub", line: 6 },
    ]);
  });

  it("AsciiDoc: Windows line ends", () => {
    expect(extractAsciidocHeadings("---\r\ntitle: X\r\n---\r\n= Real\r\n\r\n== Sub\r\n")).toEqual([
      { level: 1, text: "Real", line: 3 },
      { level: 2, text: "Sub", line: 5 },
    ]);
  });

  it("AsciiDoc: the author line and the header attributes are not headings", () => {
    const adoc = "= Real\nAnn Lee <ann@example.com>\nv1.0, 2026-01-01\n:toc:\n:sep: == x\n\n== Sub";
    expect(extractAsciidocHeadings(adoc)).toEqual([
      { level: 1, text: "Real", line: 0 },
      { level: 2, text: "Sub", line: 6 },
    ]);
  });
});

describe("large input takes linear time", () => {
  // Each case takes milliseconds in linear time; the quadratic versions of
  // these patterns take minutes at this size.
  const LIMIT_MS = 2000;
  const MB = 1 << 20;
  const timed = (run: () => unknown) => {
    const started = performance.now();
    const result = run();
    expect(performance.now() - started).toBeLessThan(LIMIT_MS);
    return result;
  };

  it("1 MB of front matter without an end", () => {
    const block = "---\n" + "key: value\n".repeat(Math.ceil(MB / 11));
    expect(timed(() => extractMarkdownHeadings(block))).toEqual([]);
    expect(timed(() => extractAsciidocHeadings(block))).toEqual([]);
    expect(timed(() => extractMarkdownHeadings("---\n" + "x".repeat(MB)))).toEqual([]);
  });

  it("1 MB of spaces after the mark, and no text", () => {
    expect(timed(() => extractMarkdownHeadings(`#${" ".repeat(MB)}`))).toEqual([]);
    expect(timed(() => extractAsciidocHeadings(`=${" ".repeat(MB)}`))).toEqual([]);
  });

  it("a heading with 1 MB of spaces inside", () => {
    const text = `a${" ".repeat(MB)}b`;
    expect(timed(() => extractMarkdownHeadings(`# ${text}`))).toEqual([{ level: 1, text, line: 0 }]);
    expect(timed(() => extractAsciidocHeadings(`= ${text}`))).toEqual([{ level: 1, text, line: 0 }]);
  });
});
