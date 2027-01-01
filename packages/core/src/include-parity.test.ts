import { describe, expect, it } from "bun:test";
import { extractIncludes } from "./backlinks.ts";
import { convertAdoc } from "./asciidoc.ts";
import { convertMarkdown } from "./markdown.ts";

// The same texts go to the preview and to References, and both name the
// same files. The preview side is the real conversion: every address it
// asks for is answered with a mark of its own, and the files of the
// preview are the ones whose mark shows in the HTML. The expected list
// is written by hand. Cases where the preview and References stay
// different on purpose (S4 undecidable conditions, S6 cells without the
// `a` style) are not here; they are named in include-scan.test.ts.
interface Case {
  content: string;
  expected: string[];
  filePath: string;
}

const adocCases: Case[] = [
  { filePath: "doc.adoc", content: "include::a.adoc[]", expected: ["a.adoc"] },
  { filePath: "doc.adoc", content: "include::my file.adoc[]", expected: ["my file.adoc"] },
  { filePath: "sub/doc.adoc", content: "include::../shared.adoc[]", expected: ["shared.adoc"] },
  { filePath: "sub/doc.adoc", content: "include::../../outside.adoc[]", expected: [] },
  { filePath: "doc.adoc", content: "include::doc.adoc[]", expected: [] },
  { filePath: "doc.adoc", content: ":p: partes\ninclude::{p}/a.adoc[]", expected: ["partes/a.adoc"] },
  { filePath: "doc.adoc", content: ":p: one\ninclude::{p}/a.adoc[]\n:p: two\ninclude::{p}/b.adoc[]", expected: ["one/a.adoc", "one/b.adoc"] },
  { filePath: "doc.adoc", content: ":dot: .\n:parts: partes\n:both: {dot}/{parts}/\ninclude::{both}a.adoc[]", expected: ["partes/a.adoc"] },
  { filePath: "doc.adoc", content: "include::{missing}/a.adoc[]", expected: ["{missing}/a.adoc"] },
  { filePath: "doc.adoc", content: "include::a.adoc[]\ninclude::a.adoc[]", expected: ["a.adoc"] },
  { filePath: "doc.adoc", content: "----\ninclude::b.adoc[]\n----\n", expected: ["b.adoc"] },
  { filePath: "doc.adoc", content: "-----\ninclude::b.adoc[]\n-----\n", expected: ["b.adoc"] },
  { filePath: "doc.adoc", content: "[source,ruby]\n----\ninclude::b.adoc[]\n----\n", expected: ["b.adoc"] },
  { filePath: "doc.adoc", content: "....\ninclude::b.adoc[]\n....\n", expected: ["b.adoc"] },
  { filePath: "doc.adoc", content: "++++\ninclude::b.adoc[]\n++++\n", expected: ["b.adoc"] },
  { filePath: "doc.adoc", content: "```js\ninclude::b.adoc[]\n```\n", expected: ["b.adoc"] },
  { filePath: "doc.adoc", content: "----\nabc\n\ninclude::b.adoc[]\n", expected: ["b.adoc"] },
  { filePath: "doc.adoc", content: "-----\nx\n-----\n\ninclude::b.adoc[]\n", expected: ["b.adoc"] },
  { filePath: "doc.adoc", content: "|===\na|\n----\ninclude::b.adoc[]\n----\n|===\n", expected: ["b.adoc"] },
  { filePath: "doc.adoc", content: "====\ninclude::b.adoc[]\n====\n", expected: ["b.adoc"] },
  { filePath: "doc.adoc", content: ":Partials: p\n\ninclude::{partials}/b.adoc[]\n", expected: ["p/b.adoc"] },
  { filePath: "doc.adoc", content: ":p: a/\\\nb\n\ninclude::{p}/b.adoc[]\n", expected: ["a/\\/b.adoc"] },
  { filePath: "a.adoc", content: "include::{docname}-x.adoc[]\n", expected: ["a-x.adoc"] },
  { filePath: "d/a.adoc", content: "include::{docdir}/b.adoc[]\n", expected: ["d/b.adoc"] },
  { filePath: "doc.adoc", content: ":e:\n\ninclude::{e}b.adoc[]\n", expected: ["b.adoc"] },
  { filePath: "doc.adoc", content: ":x:\n:y:\n\nifdef::x+y[]\ninclude::b.adoc[]\nendif::[]\n", expected: ["b.adoc"] },
  { filePath: "doc.adoc", content: ":x:\n\nifdef::x+y[]\ninclude::b.adoc[]\nendif::[]\n", expected: [] },
  { filePath: "doc.adoc", content: "ifndef::x[]\ninclude::b.adoc[]\nendif::[]\n", expected: ["b.adoc"] },
  { filePath: "doc.adoc", content: ":x:\n\nifndef::x,y[]\ninclude::b.adoc[]\nendif::[]\n", expected: [] },
  { filePath: "doc.adoc", content: "ifdef::x[]\nifeval::[1 == 1]\nq\nendif::[]\ninclude::b.adoc[]\nendif::[]\n", expected: [] },
  { filePath: "doc.adoc", content: "include::x{docfilesuffix}[]\n", expected: ["x.adoc"] },
  { filePath: "doc.adoc", content: "include::b.adoc[leveloffset=+1]\n", expected: ["b.adoc"] },
  { filePath: "doc.adoc", content: "include::b.adoc[] x\n", expected: [] },
  { filePath: "doc.adoc", content: ":p: a\n:!p:\n\ninclude::{p}/b.adoc[]\n", expected: ["{p}/b.adoc"] },
  { filePath: "doc.adoc", content: "----\n:p: a\n----\n\ninclude::{p}/b.adoc[]\n", expected: ["{p}/b.adoc"] },
  { filePath: "doc.adoc", content: "////\nifdef::x[]\n////\n\ninclude::b.adoc[]\n", expected: ["b.adoc"] },
  // A condition inside a block, and a block inside a condition.
  ...["----", "....", "++++", "====", "```"].flatMap((fence) => [
    { filePath: "doc.adoc", content: `${fence}\nifdef::x[]\ninclude::a.adoc[]\nendif::[]\ninclude::b.adoc[]\n${fence}\n`, expected: ["b.adoc"] },
    { filePath: "doc.adoc", content: `:x:\n\n${fence}\nifdef::x[]\ninclude::a.adoc[]\nendif::[]\n${fence}\n`, expected: ["a.adoc"] },
    { filePath: "doc.adoc", content: `ifdef::x[]\n${fence}\ninclude::a.adoc[]\n${fence}\nendif::[]\n\ninclude::b.adoc[]\n`, expected: ["b.adoc"] },
    { filePath: "doc.adoc", content: `ifdef::x[]\n${fence}\nendif::[]\n\n:p: c\n\ninclude::{p}.adoc[]\n`, expected: ["c.adoc"] },
  ]),
  { filePath: "doc.adoc", content: "include::a.adoc[lines=1]\ninclude::b.adoc[]", expected: ["a.adoc", "b.adoc"] },
  { filePath: "doc.adoc", content: ":p: partes\r\ninclude::{p}/a.adoc[]\r\ninclude::b.adoc[]\r\n", expected: ["b.adoc", "partes/a.adoc"] },
  { filePath: "doc.adoc", content: "include::um título.adoc[]", expected: ["um título.adoc"] },
  { filePath: "doc.adoc", content: "|===\na|include::cell.adoc[]\n|===", expected: ["cell.adoc"] },
  { filePath: "doc.adoc", content: "[format=tsv,cols=\"1,1a\"]\n|===\nx\tinclude::tab.adoc[]\n|===", expected: ["tab.adoc"] },
  { filePath: "doc.adoc", content: "[format=csv,cols=\"1a,1a\"]\n|===\nx,\"include::csv.adoc[]\"\n|===", expected: ["csv.adoc"] },
  { filePath: "doc.adoc", content: ":x: 1\nifdef::x[include::cond.adoc[]]", expected: ["cond.adoc"] },
  { filePath: "doc.adoc", content: ":x: 1\nifdef::x[ifndef::y[include::nested.adoc[]]]", expected: ["nested.adoc"] },
  { filePath: "doc.adoc", content: "include::b.adoc[]\n// include::comment.adoc[]\ninclude::kept.adoc[]", expected: ["b.adoc", "kept.adoc"] },
  { filePath: "doc.adoc", content: "text include::prose.adoc[]\ninclude::kept.adoc[]", expected: ["kept.adoc"] },
  { filePath: "doc.adoc", content: "\\include::escaped.adoc[]\ninclude::kept.adoc[]", expected: ["kept.adoc"] },
  { filePath: "doc.adoc", content: "include::b.adoc[]\n\n include::indented.adoc[]\ntext\ninclude::kept.adoc[]", expected: ["b.adoc", "kept.adoc"] },
  { filePath: "doc.adoc", content: "////\ninclude::block.adoc[]\n////\ninclude::kept.adoc[]", expected: ["kept.adoc"] },
  { filePath: "doc.adoc", content: "include::{imagesdir}/b.adoc[]\n", expected: ["{imagesdir}/b.adoc"] },
  { filePath: "doc.adoc", content: "{set:p:a}\n\ninclude::{p}/b.adoc[]\n", expected: ["{p}/b.adoc"] },
  { filePath: "doc.adoc", content: "ifdef::backend-html5[]\ninclude::b.adoc[]\nendif::[]\n", expected: ["b.adoc"] },
  { filePath: "doc.adoc", content: "include::{sp}b.adoc[]\n", expected: [" b.adoc"] },
  // The 13 texts of .tmp/refs/orch-attr.ts (file d/a.adoc).
  { filePath: "d/a.adoc", content: "text\n\n:p: partes\n\ninclude::{p}/b.adoc[]\n", expected: ["d/partes/b.adoc"] },
  { filePath: "d/a.adoc", content: "= T\n:a: 1\n\nintro\n\n:p: partes\n\n== S\n\ninclude::{p}/b.adoc[]\n", expected: ["d/partes/b.adoc"] },
  { filePath: "d/a.adoc", content: ":p: one\n\ninclude::{p}/a1.adoc[]\n\ntext\n\n:p: two\n\ninclude::{p}/b.adoc[]\n", expected: ["d/one/a1.adoc", "d/two/b.adoc"] },
  { filePath: "d/a.adoc", content: ":p: one\ninclude::{p}/a1.adoc[]\n:p: two\ninclude::{p}/b.adoc[]\n", expected: ["d/one/a1.adoc", "d/one/b.adoc"] },
  { filePath: "d/a.adoc", content: "text\n\n:p: partes\ninclude::{p}/b.adoc[]\n", expected: ["d/partes/b.adoc"] },
  { filePath: "d/a.adoc", content: "text\n\n:x:\n\nifdef::x[]\ninclude::b.adoc[]\nendif::[]\n", expected: ["d/b.adoc"] },
  { filePath: "d/a.adoc", content: "text\n\n:x:\n\nifndef::x[]\ninclude::b.adoc[]\nendif::[]\n", expected: [] },
  { filePath: "d/a.adoc", content: ":p: a\n\ntext\n\n:p!:\n\ninclude::{p}/b.adoc[]\n", expected: ["d/{p}/b.adoc"] },
  { filePath: "d/a.adoc", content: "= Title\nAuthor Name\n:p: partes\n\ninclude::{p}/b.adoc[]\n", expected: ["d/partes/b.adoc"] },
  { filePath: "d/a.adoc", content: "// note\n:p: partes\n\ninclude::{p}/b.adoc[]\n", expected: ["d/partes/b.adoc"] },
  { filePath: "d/a.adoc", content: "== S\n:p: partes\n\ninclude::{p}/b.adoc[]\n", expected: ["d/partes/b.adoc"] },
  { filePath: "d/a.adoc", content: "----\nx\n----\n\n:p: partes\n\ninclude::{p}/b.adoc[]\n", expected: ["d/partes/b.adoc"] },
  { filePath: "d/a.adoc", content: "---\ntitle: x\n---\n= T\n:p: partes\n\ninclude::{p}/b.adoc[]\n", expected: ["d/partes/b.adoc"] },
  // More on this subject.
  { filePath: "d/a.adoc", content: "* one\n* two\n\n:p: partes\n\ninclude::{p}/b.adoc[]\n", expected: ["d/partes/b.adoc"] },
  { filePath: "d/a.adoc", content: "|===\na|b\n|===\n\n:p: partes\n\ninclude::{p}/b.adoc[]\n", expected: ["d/partes/b.adoc"] },
  { filePath: "d/a.adoc", content: "====\n:p: partes\n\ninclude::{p}/b.adoc[]\n====", expected: ["d/{p}/b.adoc"] },
  { filePath: "d/a.adoc", content: "====\nx\n====\n\n:p: partes\n\ninclude::{p}/b.adoc[]\n", expected: ["d/partes/b.adoc"] },
  { filePath: "d/a.adoc", content: "== A\n\ntext\n\n== B\n:p: partes\n\ninclude::{p}/b.adoc[]", expected: ["d/partes/b.adoc"] },
  { filePath: "d/a.adoc", content: "ifdef::nope[]\n:p: partes\nendif::[]\n\ninclude::{p}/b.adoc[]\n", expected: ["d/{p}/b.adoc"] },
  { filePath: "d/a.adoc", content: "////\n:p: partes\n////\n\ninclude::{p}/b.adoc[]\n", expected: ["d/{p}/b.adoc"] },
  { filePath: "d/a.adoc", content: ":p: partes\r\n\r\ninclude::{p}/b.adoc[]\r\n", expected: ["d/partes/b.adoc"] },
  { filePath: "d/a.adoc", content: ":p: one\n\ninclude::{p}/a.adoc[]\n\n:p: two\n\ninclude::{p}/b.adoc[]\n", expected: ["d/one/a.adoc", "d/two/b.adoc"] },
];

const mdCases: Case[] = [
  { filePath: "doc.md", content: "<!-- include: a.md -->", expected: ["a.md"] },
  { filePath: "doc.md", content: "<!--  include:  sub/b.md  -->", expected: ["sub/b.md"] },
  { filePath: "doc.md", content: "include::a.adoc[]\n<!-- include: b.md -->", expected: ["b.md"] },
  { filePath: "sub/doc.md", content: "<!-- include: ../a.md -->", expected: ["a.md"] },
  { filePath: "doc.md", content: "<!-- include: doc.md -->", expected: [] },
];

/** Every address the preview asks for gets a mark of its own; the files
 *  of the preview are the ones whose mark shows in the HTML. */
async function shownByPreview(
  convert: (opts: { filePath: string; fileContent: string; readFile: (path: string) => Promise<string | null> }) => Promise<{ html: string }>,
  filePath: string,
  content: string,
): Promise<string[]> {
  const marks = new Map<string, string>();
  let n = 0;
  const { html } = await convert({ filePath, fileContent: content, readFile: async (path) => {
    let mark = marks.get(path);
    if (!mark) marks.set(path, (mark = `@@SHOWN${n++}@@`));
    return mark;
  } });
  return [...marks].filter(([, mark]) => html.includes(mark)).map(([path]) => path).sort();
}

describe("the preview and References name the same files", () => {
  it.each(adocCases.map((c, i) => [i, c] as const))("asciidoc case %i", async (_i, { content, expected, filePath }) => {
    const preview = await shownByPreview(convertAdoc, filePath, content);
    expect(preview).toEqual([...expected].sort());
    expect(extractIncludes(content, filePath).sort()).toEqual([...expected].sort());
  });

  it.each(mdCases.map((c, i) => [i, c] as const))("markdown case %i", async (_i, { content, expected, filePath }) => {
    const preview = await shownByPreview(convertMarkdown, filePath, content);
    expect(preview).toEqual([...expected].sort());
    expect(extractIncludes(content, filePath).sort()).toEqual([...expected].sort());
  });
});
