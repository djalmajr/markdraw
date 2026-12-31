import { describe, expect, it } from "bun:test";
import { scanAdocIncludes } from "./include-scan.ts";
import { extractIncludes } from "./backlinks.ts";

// R1/R2/S2-S6: the scanner of References is the one of the preview: every
// name that the preview opens, in Markdown only the `<!-- include: -->` form.
describe("scanAdocIncludes", () => {
  it("takes a name with a space", () => {
    expect(scanAdocIncludes("include::my file.adoc[]")).toEqual(["my file.adoc"]);
  });

  it("an entry counts at the start of a block, in every place of the document", () => {
    expect(scanAdocIncludes("text\n\n:p: partes\n\ninclude::{p}/b.adoc[]")).toEqual(["partes/b.adoc"]);
    expect(scanAdocIncludes("= T\nAuthor Name\n:p: partes\n\ninclude::{p}/b.adoc[]")).toEqual(["partes/b.adoc"]);
    expect(scanAdocIncludes("== S\n:p: partes\n\ninclude::{p}/b.adoc[]")).toEqual(["partes/b.adoc"]);
    expect(scanAdocIncludes("----\nx\n----\n\n:p: partes\n\ninclude::{p}/b.adoc[]")).toEqual(["partes/b.adoc"]);
    expect(scanAdocIncludes(":p: one\n\ninclude::{p}/a1.adoc[]\n\ntext\n\n:p: two\n\ninclude::{p}/b.adoc[]")).toEqual([
      "one/a1.adoc",
      "two/b.adoc",
    ]);
  });

  it("an entry in the middle of a paragraph is text", () => {
    expect(scanAdocIncludes(":p: one\ninclude::{p}/a1.adoc[]\n:p: two\ninclude::{p}/b.adoc[]")).toEqual([
      "one/a1.adoc",
      "one/b.adoc",
    ]);
  });

  it("an entry after a list, a table, inside an example and between sections counts", () => {
    expect(scanAdocIncludes("* one\n* two\n\n:p: partes\n\ninclude::{p}/b.adoc[]")).toEqual(["partes/b.adoc"]);
    expect(scanAdocIncludes("|===\na|b\n|===\n\n:p: partes\n\ninclude::{p}/b.adoc[]")).toEqual(["partes/b.adoc"]);
    expect(scanAdocIncludes("====\n:p: partes\n\ninclude::{p}/b.adoc[]\n====")).toEqual(["{p}/b.adoc"]);
    expect(scanAdocIncludes("====\nx\n====\n\n:p: partes\n\ninclude::{p}/b.adoc[]")).toEqual(["partes/b.adoc"]);
    expect(scanAdocIncludes("== A\n\ntext\n\n== B\n:p: partes\n\ninclude::{p}/b.adoc[]")).toEqual(["partes/b.adoc"]);
  });

  it("an entry in a false condition or in a comment sets nothing", () => {
    expect(scanAdocIncludes("ifdef::nope[]\n:p: partes\nendif::[]\n\ninclude::{p}/b.adoc[]")).toEqual(["{p}/b.adoc"]);
    expect(scanAdocIncludes("// note\n:p: partes\n\ninclude::{p}/b.adoc[]")).toEqual(["partes/b.adoc"]);
    expect(scanAdocIncludes("////\n:p: partes\n////\n\ninclude::{p}/b.adoc[]")).toEqual(["{p}/b.adoc"]);
  });

  it("expands an attribute through another one, with the values at the line", () => {
    const text = ":dot: .\n:both: {dot}/{parts}/\n:parts: partes\ninclude::{both}intro.adoc[]";
    expect(scanAdocIncludes(text)).toEqual(["./partes/intro.adoc"]);
  });

  it("keeps an attribute that only another file would define, as written", () => {
    // The preview asks for that file too; References names the same one.
    expect(scanAdocIncludes("include::{partials}/intro.adoc[]")).toEqual(["{partials}/intro.adoc"]);
  });

  it("attribute names are not case-sensitive", () => {
    expect(scanAdocIncludes(":Partials: p\n\ninclude::{partials}/b.adoc[]")).toEqual(["p/b.adoc"]);
  });

  it("the built-in character attribute sp is a space, as in the preview", () => {
    expect(scanAdocIncludes("include::{sp}b.adoc[]")).toEqual([" b.adoc"]);
  });

  it("unset takes the attribute away, as :p!: and as :!p:", () => {
    expect(scanAdocIncludes(":p: partes\n:p!:\ninclude::{p}/x.adoc[]")).toEqual(["{p}/x.adoc"]);
    expect(scanAdocIncludes(":p: a\n:!p:\n\ninclude::{p}/b.adoc[]")).toEqual(["{p}/b.adoc"]);
  });

  it("the ones that say where the document is have the value of the file", () => {
    expect(scanAdocIncludes("include::{docname}-x.adoc[]", "d/a.adoc")).toEqual(["a-x.adoc"]);
    expect(scanAdocIncludes("include::{docdir}/b.adoc[]", "d/a.adoc")).toEqual(["/d/b.adoc"]);
    expect(scanAdocIncludes("include::{docfile}[]", "d/a.adoc")).toEqual(["/d/a.adoc"]);
    expect(scanAdocIncludes("include::x{docfilesuffix}[]", "d/a.adoc")).toEqual(["x.adoc"]);
  });

  it("a value that goes on in the next line keeps the backslash, as the preview does", () => {
    // Asciidoctor keeps the `\` in the value and reads the next line,
    // but gives nothing of it to the value.
    expect(scanAdocIncludes(":p: a/\\\nb\n\ninclude::{p}/b.adoc[]")).toEqual(["a/\\/b.adoc"]);
  });

  it("follows an include in a listing, source, literal, passthrough and fenced block", () => {
    const cases: Record<string, string> = {
      listing: "----\ninclude::b.adoc[]\n----\n",
      listing5: "-----\ninclude::b.adoc[]\n-----\n",
      source: "[source,ruby]\n----\ninclude::b.adoc[]\n----\n",
      literal: "....\ninclude::b.adoc[]\n....\n",
      pass: "++++\ninclude::b.adoc[]\n++++\n",
      fence: "```js\ninclude::b.adoc[]\n```\n",
      unclosed: "----\nabc\n\ninclude::b.adoc[]\n",
      after5: "-----\nx\n-----\n\ninclude::b.adoc[]\n",
      listingInTable: "|===\na|\n----\ninclude::b.adoc[]\n----\n|===\n",
      example: "====\ninclude::b.adoc[]\n====\n",
    };
    for (const [name, text] of Object.entries(cases)) {
      expect(scanAdocIncludes(text, "d/a.adoc"), name).toEqual(["b.adoc"]);
    }
  });

  it("an attribute entry inside a code block sets nothing", () => {
    expect(scanAdocIncludes("----\n:p: a\n----\n\ninclude::{p}/b.adoc[]")).toEqual(["{p}/b.adoc"]);
  });

  it("does not follow a comment, an escaped include or prose", () => {
    const text = [
      "// include::comment.adoc[]",
      "////",
      "include::block.adoc[]",
      "////",
      "\\include::escaped.adoc[]",
      "text include::prose.adoc[]",
      "include::kept.adoc[]",
    ].join("\n");
    expect(scanAdocIncludes(text)).toEqual(["kept.adoc"]);
  });

  it("a condition inside a comment opens nothing", () => {
    expect(scanAdocIncludes("////\nifdef::x[]\n////\n\ninclude::b.adoc[]")).toEqual(["b.adoc"]);
  });

  it("takes an include in a table cell", () => {
    const text = "|===\na|include::cell.adoc[]\n|===\n|===\nx\tinclude::tab.adoc[]\n|===\n|===\nx,include::csv.adoc[]\n|===";
    expect(scanAdocIncludes(text)).toEqual(["cell.adoc", "tab.adoc", "csv.adoc"]);
  });

  it("keeps a reference in a cell without the a style, as the header says", () => {
    // The preview shows the words there; References keeps the reference.
    expect(scanAdocIncludes("|===\n|x |include::b.adoc[]\n|===")).toEqual(["b.adoc"]);
  });

  it("takes an include in a one-line condition, nested too, when it holds", () => {
    expect(scanAdocIncludes(":x: 1\nifdef::x[include::a.adoc[]]")).toEqual(["a.adoc"]);
    expect(scanAdocIncludes(":x: 1\nifdef::x[ifndef::y[include::a.adoc[]]]")).toEqual(["a.adoc"]);
    expect(scanAdocIncludes(":yes: 1\n|===\na|ifdef::yes[include::cell.adoc[]]\n|===")).toEqual(["cell.adoc"]);
    expect(scanAdocIncludes("ifdef::nope[include::a.adoc[]]")).toEqual([]);
  });

  it("ifdef::a,b[] is one of them, ifdef::a+b[] is all of them", () => {
    expect(scanAdocIncludes(":x:\n\nifdef::x+y[]\ninclude::b.adoc[]\nendif::[]")).toEqual([]);
    expect(scanAdocIncludes(":x:\n:y:\n\nifdef::x+y[]\ninclude::b.adoc[]\nendif::[]")).toEqual(["b.adoc"]);
    expect(scanAdocIncludes(":x:\n\nifdef::x,y[]\ninclude::b.adoc[]\nendif::[]")).toEqual(["b.adoc"]);
    expect(scanAdocIncludes("ifdef::x,y[]\ninclude::b.adoc[]\nendif::[]")).toEqual([]);
  });

  it("ifndef is the negation of each", () => {
    expect(scanAdocIncludes("ifndef::x[]\ninclude::b.adoc[]\nendif::[]")).toEqual(["b.adoc"]);
    expect(scanAdocIncludes(":x:\n\nifndef::x,y[]\ninclude::b.adoc[]\nendif::[]")).toEqual([]);
    expect(scanAdocIncludes(":x:\n\nifndef::x+y[]\ninclude::b.adoc[]\nendif::[]")).toEqual(["b.adoc"]);
  });

  it("a condition the document cannot decide counts as true", () => {
    expect(scanAdocIncludes("ifdef::backend-html5[]\ninclude::b.adoc[]\nendif::[]")).toEqual(["b.adoc"]);
    expect(scanAdocIncludes("ifeval::[1 == 2]\ninclude::b.adoc[]\nendif::[]\n\ninclude::c.adoc[]")).toEqual([
      "b.adoc",
      "c.adoc",
    ]);
  });

  it("an ifeval closes only its own endif, and a named endif closes the top one", () => {
    expect(scanAdocIncludes("ifdef::x[]\nifeval::[1 == 1]\nq\nendif::[]\ninclude::b.adoc[]\nendif::[]")).toEqual([]);
    expect(scanAdocIncludes(":x:\nifdef::x[]\ninclude::b.adoc[]\nendif::x[]")).toEqual(["b.adoc"]);
  });

  it("a condition around a table that the document makes false takes the table too", () => {
    expect(scanAdocIncludes("ifdef::nope[]\n|===\na|include::b.adoc[]\n|===\nendif::[]")).toEqual([]);
    expect(scanAdocIncludes(":x:\nifdef::x[]\n|===\na|include::b.adoc[]\n|===\nendif::[]")).toEqual(["b.adoc"]);
  });

  it("text after the brackets makes it no directive", () => {
    expect(scanAdocIncludes("include::b.adoc[] x")).toEqual([]);
    expect(scanAdocIncludes("include::b.adoc[leveloffset=+1]")).toEqual(["b.adoc"]);
  });

  it("handles CRLF lines", () => {
    expect(scanAdocIncludes(":p: partes\r\ninclude::{p}/a.adoc[]\r\ninclude::b.adoc[]\r\n")).toEqual([
      "partes/a.adoc",
      "b.adoc",
    ]);
  });

  it("takes an accented name as written, in both normalizations", () => {
    expect(scanAdocIncludes("include::um título.adoc[]")).toEqual(["um título.adoc"]);
    expect(scanAdocIncludes("include::um ti\u0301tulo.adoc[]")).toEqual(["um ti\u0301tulo.adoc"]);
  });

  it("a file that includes itself is still a name, the index drops it", () => {
    expect(scanAdocIncludes("include::self.adoc[]")).toEqual(["self.adoc"]);
  });
});

describe("extractIncludes by format", () => {
  it("in Markdown only the comment form counts, never include::", () => {
    const text = "<!-- include: b.md -->\ninclude::c.adoc[]";
    expect(extractIncludes(text, "a.md")).toEqual(["b.md"]);
    expect(extractIncludes("<!-- include: b.md -->", "a.markdown")).toEqual(["b.md"]);
  });

  it("in AsciiDoc an include:: counts, with a space and an attribute", () => {
    const text = ":p: partes\ninclude::{p}/my file.adoc[]";
    expect(extractIncludes(text, "doc.adoc")).toEqual(["partes/my file.adoc"]);
  });

  it("an address that leaves the open folder does not show", () => {
    expect(extractIncludes("include::../outside.adoc[]\ninclude::inside.adoc[]", "doc.adoc")).toEqual([
      "inside.adoc",
    ]);
  });

  it("a self include is not a reference", () => {
    expect(extractIncludes("include::doc.adoc[]", "doc.adoc")).toEqual([]);
  });

  it("the front matter is taken out first, as the converter does", () => {
    expect(extractIncludes("---\ntitle: x\n---\n= T\n:p: partes\n\ninclude::{p}/b.adoc[]", "d/a.adoc")).toEqual([
      "d/partes/b.adoc",
    ]);
    expect(extractIncludes("---\nnote: '<!-- include: c.md -->'\n---\n\n<!-- include: b.md -->", "d/a.md")).toEqual(["d/b.md"]);
    // An entry right after the closing fence counts only when the
    // front matter is gone first.
    expect(extractIncludes("---\ntitle: x\n---\n:p: partes\n\ninclude::{p}/b.adoc[]", "d/a.adoc")).toEqual([
      "d/partes/b.adoc",
    ]);
  });
});
