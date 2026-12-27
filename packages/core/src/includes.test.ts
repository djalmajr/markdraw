// MRK-357, MRK-359: what is in the place of an include, and what an include gives.
// Each case goes through the two ways to convert: the page with its worker, as in
// the app, and all in one place.
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { convert as asciidoctor } from "@asciidoctor/core";
import { convertAdoc, scanIncludes } from "./asciidoc.ts";
import { createConverter } from "./converter.ts";
import { MAX_EXTRA_ROUNDS } from "./includes.ts";
import { convertMarkdown } from "./markdown.ts";
import { computeReadingMetricsFromHtml } from "./reading-metrics.ts";

const worker = new Worker(new URL("./convert-worker.ts", import.meta.url).href);
const app = createConverter(worker);
afterAll(() => worker.terminate());

type Files = Record<string, string>;
const WAYS = {
  adoc: [app.convertAdoc, convertAdoc],
  md: [app.convertMarkdown, convertMarkdown],
};

/** The HTML of `fileContent`, the same in the two ways. */
async function html(filePath: string, fileContent: string, files: Files = {}, asked: string[] = []): Promise<string> {
  const results: string[] = [];
  for (const convert of WAYS[filePath.endsWith(".md") ? "md" : "adoc"]) {
    asked.length = 0;
    const readFile = async (path: string) => {
      asked.push(path);
      return Object.hasOwn(files, path) ? files[path]! : null;
    };
    results.push((await convert({ filePath, fileContent, readFile })).html);
  }
  expect(results[1]).toBe(results[0]!);
  return results[0]!;
}

const notice = (problem: string, address: string) =>
  `<span class="held-address include-notice include-${problem}" title="${address}"></span>`;
const paragraph = (text: string) => `<div class="paragraph">\n<p>${text}</p>\n</div>`;
const count = (text: string, part: string) => text.split(part).length - 1;
const NOTICE = 'class="held-address include-notice';

describe("the notice of an include that shows no text", () => {
  it("is in its place in AsciiDoc, with the address as it is written", async () => {
    expect(await html("docs/main.adoc", "one\n\ninclude::part/gone.adoc[]\n\ntwo"))
      .toBe([paragraph("one"), paragraph(notice("missing", "part/gone.adoc")), paragraph("two")].join("\n"));
    expect(await html("docs/main.adoc", "one\n\ninclude::../../x.adoc[]\n\ntwo"))
      .toBe([paragraph("one"), paragraph(notice("outside", "../../x.adoc")), paragraph("two")].join("\n"));
  });

  it("is in its place in Markdown", async () => {
    expect(await html("docs/main.md", "one\n\n<!-- include: part/gone.md -->\n\ntwo"))
      .toBe(`<p>one</p>\n${notice("missing", "part/gone.md")}\n<p>two</p>\n`);
    expect(await html("docs/main.md", "one <!-- include: ../../x.md --> two"))
      .toBe(`<p>one ${notice("outside", "../../x.md")} two</p>\n`);
  });

  it("says the same for one outside, whether the file is there or not", async () => {
    for (const [main, text] of [["docs/a.adoc", "x\n\ninclude::../../x.txt[]"], ["docs/a.md", "<!-- include: ../../x.txt -->"]] as const) {
      const asked: string[] = [];
      const there = await html(main, text, { "../../x.txt": "secret", "../x.txt": "secret", "x.txt": "secret" }, asked);
      expect(asked).toEqual([]);
      expect(there).toBe(await html(main, text));
      expect(there).toContain(notice("outside", "../../x.txt"));
    }
  });

  it.each([
    ["main", "x\n\ninclude::main.adoc[]", {}, "main.adoc"],
    ["one step", "x\n\ninclude::b.adoc[]", { "b.adoc": "b\n\ninclude::c.adoc[]", "c.adoc": "c\n\ninclude::b.adoc[]" }, "b.adoc"],
  ])("tells a file that includes itself, once for each place (%s)", async (_, text, files, address) => {
    const adoc = await html("main.adoc", text, { "main.adoc": text, ...files } as Files);
    expect(count(adoc, NOTICE)).toBe(1);
    expect(adoc).toContain(notice("itself", address));
    const toMd = (source: string) => source.replaceAll(/include::(\w+)\.adoc\[\]/g, "<!-- include: $1.md -->");
    const mdFiles = Object.fromEntries(Object.entries({ "main.adoc": text, ...files }).map(([name, source]) => [name.replace("adoc", "md"), toMd(source)]));
    const md = await html("main.md", toMd(text), mdFiles);
    expect(count(md, NOTICE)).toBe(1);
    expect(md).toContain(notice("itself", address.replace("adoc", "md")));
  });

  it("a file that is included two times is not one that includes itself", async () => {
    expect(await html("main.md", "<!-- include: a.md -->\n\n<!-- include: a.md -->", { "a.md": "text of a" }))
      .toBe("<p>text of a</p>\n<p>text of a</p>\n");
    expect(await html("main.adoc", "x\n\ninclude::a.adoc[]\n\ninclude::a.adoc[]", { "a.adoc": "text of a" }))
      .toBe([paragraph("x"), paragraph("text of a"), paragraph("text of a")].join("\n"));
  });

  it("is on the page also for one in the header, and the title stays", async () => {
    for (const text of [
      "= Title\ninclude::gone.adoc[]\n:name: value\n\ntext {name}",
      "include::gone.adoc[]\n= Title\n:name: value\n\ntext {name}",
      "= Title\nAna Lima <ana@x.org>\ninclude::gone.adoc[]\n:name: value\n\ntext {name}",
    ]) {
      expect(await html("main.adoc", text)).toBe(["<h1>Title</h1>", paragraph(notice("missing", "gone.adoc")), paragraph("text value")].join("\n"));
    }
  });

  it("is in its place also in the first lines of a document without a title", async () => {
    const gone = notice("missing", "gone.adoc");
    expect(await html("m.adoc", "text\ninclude::gone.adoc[]")).toBe(paragraph(`text\n${gone}`));
    expect(await html("m.adoc", "include::a.adoc[]", { "a.adoc": "text\ninclude::gone.adoc[]" })).toBe(paragraph(`text\n${gone}`));
    expect(await html("m.adoc", "////\nold\n////\n:a: b\ninclude::gone.adoc[]\n= Title\n\ntext"))
      .toBe(["<h1>Title</h1>", paragraph(gone), paragraph("text")].join("\n"));
  });

  it("does not break the block that it is in, in AsciiDoc", async () => {
    const gone = notice("missing", "gone.adoc");
    const line = "include::gone.adoc[]";
    expect(await html("m.adoc", `[source,js]\n----\na\n${line}\nb\n----\n\nafter`)).toContain(`>a\n${gone}\nb</code></pre>`);
    expect(await html("m.adoc", `* one\n${line}\n* two`)).toMatch(new RegExp(`<li>\\n<p>one\\n${gone}</p>\\n</li>\\n<li>\\n<p>two</p>`));
    expect(await html("m.adoc", `|===\n|a |b\n${line}\n|c |d\n|===`)).toContain(`b\n${gone}</p></td>`);
    expect(await html("m.adoc", `|===\na|${line}\na|good\n|===`)).toContain(paragraph(gone));
    expect(await html("m.adoc", `NOTE: one\n${line}\n\nafter`)).toContain(`one\n${gone}\n</td>`);
    // After its lines, the next block is still a block.
    expect(await html("m.adoc", `x\n\n${line}\n----\ncode\n----`)).toContain("<pre>code</pre>");
  });

  it("is before a formula of Markdown that lost a part, and not in it", async () => {
    const gone = notice("missing", "gone.tex");
    const formula = await html("m.md", "$$\nx^2\n\n$$");
    expect(await html("m.md", "$$\nx^2\n<!-- include: gone.tex -->\n$$")).toBe(gone + formula);
    expect(await html("m.md", "a $x^2$ b")).toContain("katex");
    expect(await html("m.md", "a $x^2<!-- include: gone.tex -->$ b")).toBe((await html("m.md", "a $x^2$ b")).replace("a ", `a ${gone}`));
    // The text of a file that is there is a part of the formula.
    expect(await html("m.md", "$$\n<!-- include: a.tex -->\n$$", { "a.tex": "x^2" })).toBe(await html("m.md", "$$\nx^2\n$$"));
  });

  it("does not break the block that it is in, in Markdown", async () => {
    const gone = notice("missing", "gone.md");
    const line = "<!-- include: gone.md -->";
    expect(await html("m.md", `\`\`\`js\na\n${line}\nb\n\`\`\``)).toContain(`>a\n${gone}\nb\n</code></pre>`);
    expect(await html("m.md", `- one\n  ${line}\n- two`)).toContain("<li>two</li>");
    expect(await html("m.md", `| a | b |\n|---|---|\n| ${line} | d |`)).toContain(`<td>${gone}</td>\n<td>d</td>`);
    // A line of dashes after a comment is a rule, not the mark of a heading.
    expect(await html("m.md", `${line}\n---`)).toBe(`${gone}\n<hr>\n`);
    // The comment that has the start of another one ends where it ended.
    expect(await html("m.md", `<!-- note <!-- include: gone.md -->\n\nafter`)).toContain("<p>after</p>");
  });

  it("is before a diagram that lost a part, and not in its source", async () => {
    expect(await html("m.adoc", "x\n\n[mermaid]\n----\ngraph TD\ninclude::gone.txt[]\nA-->B\n----"))
      .toContain(`${notice("missing", "gone.txt")}<div class="mermaid">graph TD\n\nA--&gt;B</div>`);
    expect(await html("m.md", "```plantuml\nA\n<!-- include: gone.txt -->\n```"))
      .toBe(`${notice("missing", "gone.txt")}<div class="kroki" data-type="plantuml">A\n</div>\n`);
  });

  it("is not there for a comment, an escaped include or an optional one", async () => {
    for (const text of [
      "a\n\n////\ninclude::gone.adoc[]\n////\n\nb",
      "a\n\n// include::gone.adoc[]\n\nb",
      "a\n\ninclude::gone.adoc[opts=optional]\n\nb",
      "a\n\nifdef::never[]\ninclude::gone.adoc[]\nendif::[]\n\nb",
    ]) {
      expect(await html("m.adoc", text)).toBe([paragraph("a"), paragraph("b")].join("\n"));
    }
    expect(await html("m.adoc", "a\n\n\\include::gone.adoc[]")).toBe([paragraph("a"), paragraph("include::gone.adoc[]")].join("\n"));
    expect(await html("m.adoc", "----\n\\include::gone.adoc[]\n----")).toContain("<pre>include::gone.adoc[]</pre>");
  });

  it("is on the page when the table drops its row", async () => {
    const out = await html("m.adoc", '[cols="1,1"]\n,===\na,b\ninclude::gone.csv[]\n,===\n\nafter');
    expect(count(out, notice("missing", "gone.csv"))).toBe(1);
    expect(out).toContain(paragraph("after"));
  });

  it("has the attribute of the address, and not the folder that is its value", async () => {
    const out = await html("docs/main.adoc", ":base: /home/ana/private\n\nx\n\ninclude::{base}/x.adoc[]\n\ninclude::part.adoc[leveloffset=+1]", {
      "docs/part.adoc": "text\n\ninclude::{base}/y.adoc[]\n\ninclude::../../{base}/z.adoc[]",
    });
    expect(out).toContain(notice("missing", "{base}/x.adoc"));
    expect(out).toContain(notice("missing", "{base}/y.adoc"));
    expect(out).toContain(notice("outside", "../../{base}/z.adoc"));
    expect(out).not.toContain("/home/ana");
  });

  it("has no value of an attribute, in each way to write the include", async () => {
    const line = "include::{base}/x.adoc[]";
    for (const text of [
      line, `ifndef::nope[${line}]`, `ifndef::nope[ifndef::no[${line}]]`, `|===\na|${line}\n|===`, `|===\na|ifndef::nope[${line}]\n|===`,
      `|===\na|include::cell.adoc[]\n|===`, `[separator=¦]\n|===\na¦${line}\n|===`, `[cols="1a"]\n,===\n"${line}"\n,===`,
      `[cols="1,1a",format=tsv]\n|===\nx\t${line}\n|===`, `----\n${line}\n----`, `* a\n${line}`, "include::in.adoc[leveloffset=+1]", "include::cell.adoc[]",
    ]) {
      for (const [value, problem] of [["/home/ana/private", "missing"], ["../../home/ana", "outside"]] as const) {
        const out = await html("m.adoc", `:base: ${value}\n\nx\n\n${text}`, { "cell.adoc": `ifndef::nope[${line}]`, "in.adoc": `in\n\n${line}` });
        expect(out).toContain(notice(problem, "{base}/x.adoc"));
        expect(out).not.toContain("home/ana");
      }
    }
  });

  it("is as it is written when it looks like a reference", async () => {
    for (const [address, title] of [["a<<b.adoc#c,d>>.adoc", "a&lt;&lt;b.adoc#c,d&gt;&gt;.adoc"], ["xref:b.adoc", "xref:b.adoc"], ["<<<b.adoc>>", "&lt;&lt;&lt;b.adoc&gt;&gt;"]]) {
      expect(await html("m.adoc", `x\n\ninclude::${address}[]\n\nsee <<b.adoc,B>>`))
        .toBe([paragraph("x"), paragraph(notice("missing", title!)), paragraph('see <a href="b.html">B</a>')].join("\n"));
    }
    // Each one of a line, in its cell.
    const cells = await html("m.adoc", "|===\na|include::a<<b.adoc>>.adoc[] a|include::c<<b.adoc>>.adoc[] a|include::xref:d.adoc[] |<<b.adoc,B>>\n|===", { "a<<b.adoc>>.adoc": "text of a" });
    expect([count(cells, paragraph("text of a")), count(cells, NOTICE), count(cells, '<a href="b.html">B</a>')]).toEqual([1, 2, 1]);
    for (const title of ["c&lt;&lt;b.adoc&gt;&gt;.adoc", "xref:d.adoc"]) expect(cells).toContain(notice("missing", title));
    // This one is no include.
    expect(await html("m.adoc", "see include::<<b.adoc,B>>[]")).toContain('<a href="b.html">B</a>');
  });

  it("does not count as words of the document", async () => {
    expect(computeReadingMetricsFromHtml(await html("m.adoc", "one two\n\ninclude::a b c.adoc[]")).words).toBe(2);
    expect(computeReadingMetricsFromHtml(await html("m.md", "one two\n\n<!-- include: a b c.md -->")).words).toBe(2);
  });
});

describe("what comes after an include that shows no text", () => {
  const gone = paragraph(notice("missing", "gone.adoc"));
  const files = { "good.adoc": "== Good chapter" };

  it.each([
    ["a title", "== Next"], ["an attribute", ":v: 1\n\n{v} text"], ["a list", "* a\n* b"], ["a numbered list", ". a"], ["a description", "term:: text"],
    ["a file that starts with a title", "include::good.adoc[]"], ["code", "----\ncode\n----"], ["a table", "|===\n|a\n|==="],
    ["a macro", "image::a.png[]"], ["a rule", "\'\'\'"], ["a paragraph", "text"], ["a block with a style", "[source,js]\n----\ncode\n----"],
  ])("is still %s", async (_, next) => {
    const after = (await html("m.adoc", `x\n\n${next}`, files)).split(paragraph("x"));
    const out = await html("m.adoc", `x\n\ninclude::gone.adoc[]\n${next}`, files);
    expect(out.split(`${paragraph("x")}\n${gone}`)).toEqual(after);
  });

  it("is still another include that fails", async () => {
    expect(await html("m.adoc", "x\n\ninclude::gone.adoc[]\ninclude::../y.adoc[]\n* a"))
      .toStartWith([paragraph("x"), gone, paragraph(notice("outside", "../y.adoc")), '<div class="ulist">'].join("\n"));
  });

  it("is still a block of code, also when its line is as long as the mark", async () => {
    for (const char of ["-", "."]) {
      const blocks = Array.from({ length: 80 }, (_, i) => `include::gone.adoc[]\n${char.repeat(i + 4)}\ncode ${i}\n${char.repeat(i + 4)}`);
      const out = await html("m.adoc", `x\n\n${blocks.join("\n\n")}`);
      expect([count(out, gone), count(out, "<pre>code "), count(out, "<h")]).toEqual([80, 80, 0]);
    }
    // One length for each document: the mark cannot be longer than all of them.
    for (let length = 10; length < 60; length++) {
      const line = "-".repeat(length);
      expect(await html("m.adoc", `x\n\ninclude::gone.adoc[]\n${line}\ncode\n${line}`)).toContain("<pre>code</pre>");
    }
  });

  it("is still in the same block, in a list, an example and a cell", async () => {
    expect(await html("m.adoc", "* a\n+\ninclude::gone.adoc[]\nmore\n* b"))
      .toContain(`<p>a</p>\n${gone}\n${paragraph("more")}\n</li>\n<li>\n<p>b</p>`);
    expect(await html("m.adoc", "====\ninclude::gone.adoc[]\n* a\n===="))
      .toContain(`<div class="content">\n${gone}\n<div class="ulist">`);
    expect(await html("m.adoc", "|===\na|include::gone.adoc[]\n* a\n|==="))
      .toContain(`<div class="content">${gone}\n<div class="ulist">`);
  });

  it("is still the same table when its cells are apart by a colon", async () => {
    for (const [cols, start, end] of [["1", ":===", ":==="], ["1,format=dsv", "|===", "|==="], ['1",format="dsv', "|===", "|==="]]) {
      const out = await html("m.adoc", `[cols="${cols}"]\n${start}\na\ninclude::gone.adoc[]\nc\n${end}`.replace('"1,format=dsv"', '"1",format=dsv'));
      expect(out).toContain(`<p class="tableblock">${notice("missing", "gone.adoc")}</p>`);
      expect(count(out, "<td")).toBe(3);
    }
    const out = await html("m.adoc", '[cols="1,1",separator=:]\n|===\n:a :b\ninclude::gone.adoc[]\n:c :d\n|===');
    expect([count(out, "<td"), count(out, `b\n${notice("missing", "gone.adoc")}</p>`)]).toEqual([4, 1]);
    // The `:` comes from an attribute.
    for (const [line, value] of [['cols="1,1",separator={s}', ":"], ['cols="1,1",format={s}', "dsv"], ['cols="1,1",{s}', "separator=:"]]) {
      const psv = value !== "dsv";
      const cells = await html("m.adoc", `:s: ${value}\n\n[${line}]\n|===\n${psv ? ":" : ""}a${psv ? " " : ""}:b\ninclude::gone.adoc[]\n${psv ? ":" : ""}c${psv ? " " : ""}:d\n|===`);
      expect([line, count(cells, NOTICE), count(cells, "includenotice"), count(cells, "0000")]).toEqual([line, 1, 0, 0]);
      if (psv) expect([count(cells, "<td"), count(cells, `b\n${notice("missing", "gone.adoc")}</p>`)]).toEqual([4, 1]);
    }
  });
});

describe("the attributes that tell where the document is", () => {
  const NAMES = ["docdir", "docfile", "docname", "docfilesuffix", "user-home"];
  const print = NAMES.map((name) => `${name}=({${name}})`).join(" ");

  /** As in a webview: there the library finds no `process`. */
  const inAPage = async (filePath: string, fileContent: string, files: Files) => {
    const real = globalThis.process;
    (globalThis as { process?: unknown }).process = undefined;
    try {
      return (await convertAdoc({ filePath, fileContent, readFile: async (path) => files[path] ?? null })).html;
    } finally {
      globalThis.process = real;
    }
  };

  it.each([
    ["docs/guide/m.adoc", "docdir=(/docs/guide) docfile=(/docs/guide/m.adoc) docname=(m) docfilesuffix=(.adoc) user-home=()"],
    ["m.v2.asc", "docdir=() docfile=(/m.v2.asc) docname=(m.v2) docfilesuffix=(.asc) user-home=()"],
    ["a@/b@", "docdir=(/a@) docfile=(/a@/b@) docname=(b@) docfilesuffix=() user-home=()"],
  ])("are counted from the open folder, in each part of the page: %s", async (path, values) => {
    // The document cannot give them another value, as in the library.
    const text = `:docdir: other\n:docname: other\n\n${print}\n\n|===\n|${print}\na|${print}\n\n!===\na!${print}\n!===\n|===\n\ninclude::/part/in.adoc[]`;
    const files = { "part/in.adoc": print };
    for (const out of [await html(path, text, files), await inAPage(path, text, files)]) {
      expect(out.match(/docdir=.*?user-home=\([^)]*\)/g)).toEqual(Array(5).fill(values));
    }
  });

  it("lead to the file, in the document, in an included file and in a cell", async () => {
    const address = "include::{docdir}/parts/x.adoc[]";
    const files = {
      "docs/parts/x.adoc": "right", "parts/x.adoc": "wrong", "docs/parts/parts/x.adoc": "wrong",
      "docs/parts/in.adoc": address, "docs/m/m.adoc": "own folder",
    };
    for (const text of [address, "include::parts/in.adoc[]", `|===\na|${address}\n|===`, `|===\na|\n!===\na!${address}\n!===\n|===`, `:partsdir: {docdir}/parts\n\ninclude::{partsdir}/x.adoc[]`]) {
      for (const out of [await html("docs/m.adoc", text, files), await inAPage("docs/m.adoc", text, files)]) {
        expect([text, count(out, "right"), count(out, "wrong"), count(out, NOTICE)]).toEqual([text, 1, 0, 0]);
      }
    }
    expect(await inAPage("docs/m.adoc", "include::{docname}/{docname}{docfilesuffix}[]", files)).toBe(paragraph("own folder"));
    expect(await inAPage("m.adoc", address, { "parts/x.adoc": "at the root" })).toBe(paragraph("at the root"));
    expect(await inAPage("docs/m.adoc", "x\n\ninclude::{docdir}/../../x.adoc[]\n\ninclude::{docdir}/gone.adoc[]", files))
      .toBe([paragraph("x"), paragraph(notice("outside", "{docdir}/../../x.adoc")), paragraph(notice("missing", "{docdir}/gone.adoc"))].join("\n"));
  });
});

describe("a file that only Asciidoctor asks for", () => {
  const BOM = "\ufeff";
  it.each([
    ["a byte order mark", `${BOM}include::x.adoc[]`, {}],
    ["a byte order mark in an included file", "include::a.adoc[]", { "a.adoc": `${BOM}include::x.adoc[]` }],
    ["a condition in one line", "ifndef::nope[include::x.adoc[]]", {}],
    ["two conditions in one line", "ifndef::nope[ifndef::no[include::x.adoc[]]]", {}],
    ["a cell with another separator", "[separator=¦]\n|===\na¦include::x.adoc[]\n|===", {}],
    ["a cell of CSV", '[cols="1a"]\n,===\n"include::x.adoc[]"\n,===', {}],
    ["a line that looks like a comment before it", "----\n////\n----\n\ninclude::x.adoc[]\n\n----\n////\n----", {}],
    ["an attribute", ":p: x\n\ninclude::{p}.adoc[]", {}],
    ["an attribute of the header", "= Title\n:p: x\n\ninclude::{P}.adoc[]", {}],
    ["an attribute of an included file", "include::a.adoc[]\n\ninclude::{p}.adoc[]", { "a.adoc": ":p: x" }],
    ["an attribute with a file that has another one", ":p: a\n\ninclude::{p}.adoc[]", { "a.adoc": ":q: x\n\ninclude::{q}.adoc[]" }],
    ["a reference in its name", "include::a<<b.adoc,c>>.adoc[]", { "a<<b.adoc,c>>.adoc": "text of x" }],
  ] as [string, string, Files][])("is read and shown: %s", async (_, text, files) => {
    const asked: string[] = [];
    const out = await html("m.adoc", text, { "x.adoc": "text of x", ...files }, asked);
    expect(count(out, "text of x")).toBe(1);
    expect(out).not.toContain(NOTICE);
    expect(new Set(asked).size).toBe(asked.length);
  });

  it("with an attribute, is looked up from the folder of its file, and its parts are read", async () => {
    const files = {
      "docs/partes/intro.adoc": "intro\n\ninclude::{partials}/deep.adoc[]\n\ninclude::near.adoc[]",
      "docs/partes/partes/deep.adoc": "deep", "docs/partes/near.adoc": "near",
    };
    expect(await html("docs/m.adoc", ":partials: partes\n\nx\n\ninclude::{partials}/intro.adoc[]", files))
      .toBe(["x", "intro", "deep", "near"].map(paragraph).join("\n"));
  });

  it("is told only when it is not there", async () => {
    const out = await html("m.adoc", ":p: gone\n\nx\n\ninclude::{p}.adoc[]\n\ninclude::{p}.adoc[opts=optional]\n\nend");
    expect(out).toBe([paragraph("x"), paragraph(notice("missing", "{p}.adoc")), paragraph("end")].join("\n"));
  });

  /** How many times the page asks its worker for the HTML. */
  const rounds = async (fileContent: string, files: Files | ((path: string) => string)) => {
    let sent = 0;
    const real = new Worker(new URL("./convert-worker.ts", import.meta.url).href);
    const counted = {
      postMessage: (message: unknown) => { sent++; real.postMessage(message); },
      set onmessage(listener: Worker["onmessage"]) { real.onmessage = listener; },
    } as unknown as Worker;
    const asked: string[] = [];
    const readFile = async (path: string) => { asked.push(path); return typeof files === "function" ? files(path) : files[path] ?? null; };
    try {
      const { html: out } = await createConverter(counted).convertAdoc({ filePath: "m.adoc", fileContent, readFile });
      return { asked, out, sent };
    } finally {
      real.terminate();
    }
  };

  it("takes one more round, and a document without one is converted one time", async () => {
    const files = { "a.adoc": "a\n\ninclude::b.adoc[]", "b.adoc": "b" };
    expect((await rounds("x\n\ninclude::a.adoc[]\n\ninclude::gone.adoc[]", files)).sent).toBe(1);
    expect((await rounds(":p: a\n\nx\n\ninclude::{p}.adoc[]", files)).sent).toBe(2);
  });

  it("ends when each file names a new one by an attribute", async () => {
    const next = (path: string) => `level ${path}\n\ninclude::{p}${Number(path.slice(1, -5)) + 1}.adoc[]\n\n`;
    const { asked, out, sent } = await rounds(":p: f\n\nx\n\ninclude::{p}1.adoc[]\n\nafter", next);
    expect([sent, asked.length]).toEqual([MAX_EXTRA_ROUNDS + 1, MAX_EXTRA_ROUNDS]);
    expect(out).toContain(`level f${MAX_EXTRA_ROUNDS}.adoc`);
    expect([count(out, NOTICE), count(out, notice("limit", `{p}${MAX_EXTRA_ROUNDS + 1}.adoc`))]).toEqual([1, 1]);
    expect(out).toContain(paragraph("after"));
  });

  it("tells each place that the last round does not read", async () => {
    const next = (path: string) => `include::{p}${Number(path.slice(1, -5)) + 1}.adoc[]\n\ninclude::{p}${Number(path.slice(1, -5)) + 1}.txt[]`;
    const { out } = await rounds(":p: f\n\nx\n\ninclude::{p}1.adoc[]\n\nafter", (path) => (path.endsWith(".txt") ? "t" : next(path)));
    const last = `{p}${MAX_EXTRA_ROUNDS + 1}`;
    expect([count(out, NOTICE), count(out, notice("limit", `${last}.adoc`)), count(out, notice("limit", `${last}.txt`))]).toEqual([2, 1, 1]);
  });

  it("the limits are for all the rounds together", async () => {
    // 5,000 files: each one names 40 others.
    const many = await rounds(":p: f\n\nx\n\ninclude::{p}.adoc[]\n\nafter", (path) =>
      `n\n\n${Array.from({ length: 40 }, (_, i) => `include::{p}${path.slice(1, -5)}-${i}.adoc[]`).join("\n\n")}`);
    expect(many.asked).toHaveLength(5000);
    expect(count(many.out, NOTICE)).toBeLessThan(5);
    expect(many.out).toContain("after");
    // 64 levels: the file of level 41 is found in another round.
    const chain = await rounds(":p: f\n\nx\n\ninclude::f1.adoc[]", (path) => {
      const next = Number(path.slice(1, -5)) + 1;
      return `l\n\ninclude::${next === 41 ? "{p}" : "f"}${next}.adoc[]`;
    });
    expect(chain.asked).toHaveLength(64);
    expect(chain.out).toContain(notice("limit", "f65.adoc"));
    // 10 MB: a big document has fewer rounds.
    const big = `${"word ".repeat(120_000)}\n\n`.repeat(15);
    const slow = await rounds(`:p: f\n\nx\n\ninclude::big.adoc[]\n\ninclude::{p}1.adoc[]`, (path) =>
      path === "big.adoc" ? big : `n\n\ninclude::{p}${Number(path.slice(1, -5)) + 1}.adoc[]`);
    expect(slow.sent).toBe(3);
  }, 60_000);
});

describe("the address of the notice is text of another person", () => {
  it.each([
    [`a"onmouseover="alert(1)`, "a&quot;onmouseover=&quot;alert(1)"],
    ["<script>alert(1)</script>", "&lt;script&gt;alert(1)&lt;/script&gt;"],
    ["https://x.org/a.adoc", "https://x.org/a.adoc"],
    ["*b* _i_ `c` +p+ $&$1 $$", "*b* _i_ `c` +p+ $&amp;$1 $$"],
    ["a\u0007b\u202ec", "a\ufffdb\ufffdc"],
    ["&lt;b&gt;", "&amp;lt;b&amp;gt;"],
  ])("%j", async (address, title) => {
    expect(await html("m.adoc", `x\n\ninclude::${address}[]`)).toBe([paragraph("x"), paragraph(notice("missing", title))].join("\n"));
    expect(await html("m.md", `x\n\n<!-- include: ${address} -->`)).toBe(`<p>x</p>\n${notice("missing", title)}`);
  });

  it("is short, and cuts no letter in two", async () => {
    const title = `${"😀".repeat(300)}…`;
    expect(await html("m.adoc", `x\n\ninclude::${"😀".repeat(100_000)}[]`)).toContain(notice("missing", title));
    expect(await html("m.md", `<!-- include: ${"😀".repeat(100_000)} -->`)).toContain(notice("missing", title));
  });

  it("a document that has the mark as text keeps it", async () => {
    const out = await html("m.adoc", "includenotice0x0z\n\ninclude::gone.adoc[]\n\n<<includenotice1x0z>>");
    expect(out).toContain(paragraph("includenotice0x0z"));
    expect(count(out, NOTICE)).toBe(1);
  });

  it.each([
    ["whole", (i: number) => `includenotice${i}x0000z includenotice${i}x0z includenotice${i}x::0000[]`],
    ["in other letters", (i: number) => `IncludeNotice${i}x0000z INCLUDENOTICE${i}X0Z`],
    ["in parts", (i: number) => `{a}${i}x0000z {a}${i}x0z {a}${i}x::0000[]`],
  ])("no text of the document is taken for a mark: %s", async (_, word) => {
    const words = Array.from({ length: 30 }, (_, i) => word(i)).join("\n");
    const shown = (text: string) => count(text.toLowerCase(), "includenotice");
    const out = await html("m.adoc", `:a: includenotice\n\n${words}\n\ninclude::gone.adoc[]`);
    expect([count(out, NOTICE), shown(out)]).toEqual([1, shown(words.replaceAll("{a}", "includenotice"))]);
    const md = await html("m.md", `${words}\n\n<!-- include: gone.md -->`);
    expect([count(md, NOTICE), shown(md)]).toEqual([1, shown(words)]);
  });
});

describe("the folder of an include", () => {
  it("is the one of the file in which it is written, also after another include", async () => {
    // `part/b.adoc` is for the first include, and `b.adoc` for the document.
    const files = {
      "docs/part/a.adoc": "text of a\n\ninclude::inner.adoc[]\n\ninclude::b.adoc[]", "docs/part/inner.adoc": "inner",
      "docs/b.adoc": "right", "docs/part/b.adoc": "of part",
    };
    expect(await html("docs/m.adoc", "x\n\ninclude::part/a.adoc[]\n\ninclude::b.adoc[]", files))
      .toBe(["x", "text of a", "inner", "of part", "right"].map(paragraph).join("\n"));
    const md = Object.fromEntries(Object.entries(files).map(([name, text]) => [name.replace("adoc", "md"), text.replaceAll(/include::(\w+)\.adoc\[\]/g, "<!-- include: $1.md -->")]));
    expect(await html("docs/m.md", "<!-- include: part/a.md -->\n\n<!-- include: b.md -->", md))
      .toBe("<p>text of a</p>\n<p>inner</p>\n<p>of part</p>\n<p>right</p>\n");
  });

  it("does not take a file of the folder of the last include for one that is missing", async () => {
    const out = await html("docs/m.adoc", "x\n\ninclude::part/a.adoc[]\n\ninclude::b.adoc[]", { "docs/part/a.adoc": "a\n\ninclude::b.adoc[]", "docs/part/b.adoc": "of part" });
    expect(out).toBe(["x", "a", "of part", notice("missing", "b.adoc")].map(paragraph).join("\n"));
  });

  it("is right in a cell of a table of an included file", async () => {
    const out = await html("m.adoc", "x\n\ninclude::part/t.adoc[]", {
      "part/t.adoc": "|===\na|include::cell.adoc[]\n|===", "part/cell.adoc": "right", "cell.adoc": "wrong",
    });
    expect(out).toContain(paragraph("right"));
    expect(out).not.toContain("wrong");
  });
});

describe("the folder of an include in a cell", () => {
  // Asciidoctor reads the lines of the block first, and then the table in it.
  it.each([
    ["an example", "====\ninclude::part/t.adoc[]\n===="], ["a list", "* a\n+\ninclude::part/t.adoc[]"], ["a cell", "|===\na|include::part/t2.adoc[]\n|==="],
    ["CSV, escaped", '[cols="1a"]\n,===\ninclude::part/t3.adoc[]\n,==='],
  ])("is the one of the file with the table, when it is in %s", async (_, text) => {
    const table = "|===\na|include::cell.adoc[]\n|===";
    const out = await html("m.adoc", `x\n\n${text}`, {
      "part/t.adoc": table, "part/t2.adoc": table.replaceAll("|", "!"), "part/t3.adoc": "a\n\n\\include::cell.adoc[]", "part/cell.adoc": "right", "cell.adoc": "wrong",
    });
    expect([count(out, "right"), count(out, "wrong"), count(out, NOTICE), count(out, "includenotice")]).toEqual([1, 0, 0, 0]);
  });

  it.each([
    ["rows in a file of their own", "====\n|===\n|head\n\ninclude::part/t.adoc[]\n|===\n====", { "part/t.adoc": "a|include::cell.adoc[]" }],
    ["rows in a file of a file", "====\n|===\ninclude::part/r.adoc[]\n|===\n====", { "part/r.adoc": "|one\n\ninclude::t.adoc[]", "part/t.adoc": "a|include::cell.adoc[]" }],
    ["a table of a file, with its rows in another one", "====\ninclude::part/r.adoc[]\n====", { "part/r.adoc": "----\n|===\n----\n\n|===\ninclude::t.adoc[]\n|===", "part/t.adoc": "a|include::cell.adoc[]" }],
    ["a table after a title with a line below it", "====\nfirst\n\ninclude::part/t.adoc[]\n====", { "part/t.adoc": "[discrete]\nA title\n-------\n\n|===\na|include::cell.adoc[]\n|===" }],
    ["a table with a byte order mark before it", "====\nfirst\n\ninclude::part/t.adoc[]\n====", { "part/t.adoc": "\ufeff|===\r\na|include::cell.adoc[]\r\n|===\r\n" }],
    ["a table in a cell of a file", "====\nfirst\n\ninclude::part/t.adoc[]\n====", { "part/t.adoc": "|===\na|\nThe `include::x[]`\n\n!===\na!include::cell.adoc[]\n!===\n|===" }],
  ] as [string, string, Files][])("is the one of the file with the row: %s", async (_, text, files) => {
    const out = await html("m.adoc", text, { ...files, "part/cell.adoc": "right", "cell.adoc": "wrong" });
    expect([count(out, "right"), count(out, "wrong"), count(out, NOTICE), count(out, "includenotice")]).toEqual([1, 0, 0, 0]);
  });

  // MRK-357: an included file names the directive, and so does the document.
  it.each([
    ["two files", "include::a.adoc[]\n\ninclude::b.adoc[]"],
    ["one file, two times", "include::a.adoc[]\n\ninclude::a.adoc[]"],
    ["the document and a file", "== The `include::x.adoc[]` line\n\ntext\n\ninclude::a.adoc[]"],
    ["two lines for the title", "include::c.adoc[]\n\ninclude::a.adoc[]"],
  ])("does not change the id of a title: %s", async (_, text) => {
    const title = "The `include::x.adoc[]` line";
    const out = await html("m.adoc", `= T\n\n${text}\n\nSee <<The \`include::x.adoc[]\` line>>.`, {
      "a.adoc": `== ${title}\n\ntext`, "b.adoc": `== ${title}\n\ntext`, "c.adoc": `${title}\n${"-".repeat(title.length)}\n\ntext`,
    });
    expect(Array.from(out.matchAll(/<h2 id="([^"]*)"/g), ([, id]) => id)).toEqual(["the-includex-adoc-line", "the-includex-adoc-line-2"]);
  });

  it("does not change a title of a cell, or a link to a title by its words", async () => {
    const main = "= T\n\n== The (include::x) line\n\ntext\n\n";
    const text = "See <<The (include::x) line>>.\n\n|===\n|See <<The (include::x) line>>.\na|See <<The (include::x) line>>.\n\n[discrete]\n== Use (include::x)\n|===\n\n[discrete]\n== Use (include::x)";
    const direct = await html("m.adoc", main + text);
    expect(count(direct, '<a href="#the-includex-line">The (include::x) line</a>.')).toBe(3);
    expect(Array.from(direct.matchAll(/ id="(use[^"]*)"/g), ([, id]) => id)).toEqual(["use-includex", "use-includex-2"]);
    expect(await html("m.adoc", `${main}include::a.adoc[]`, { "a.adoc": text })).toBe(direct);
  });

  it("does not change a text that only looks like one", async () => {
    const text = "a `|include::x.adoc[]` b\n\n----\n|include::x.adoc[]\n----\n\n== The |include::x\n\n== The |include::x";
    const direct = await html("m.adoc", `x\n\n${text}`);
    expect(await html("m.adoc", "x\n\ninclude::a.adoc[]", { "a.adoc": text })).toBe(direct);
  });
});

describe("lines= and tag=", () => {
  const FILE = [
    "1 top", "// tag::a[]", "3 in a", "// tag::b[]", "5 in a and b", "// end::b[]", "7 in a", "// end::a[]",
    "9 between", "# tag::c[] and more", "11 in c", "<!-- end::c[] -->", "13 low", "// tag::open[]", "15 not closed",
    "// tag::a[]", "17 again in a", "// end::open[]", "19 after a crossed end", "// end::never[]", "// end::a[]", "22 last",
  ].join("\n");

  const TMP = join(import.meta.dir, "../../../.tmp/includes");
  mkdirSync(TMP, { recursive: true });
  const disk = mkdtempSync(join(TMP, "select-"));
  writeFileSync(join(disk, "code.txt"), FILE);
  afterAll(() => rmSync(disk, { recursive: true, force: true }));

  const shown = (out: string) => /<pre>([\s\S]*)<\/pre>/.exec(out)?.[1] ?? "";
  const ours = async (attributes: string, text = FILE) =>
    shown(await html("m.adoc", `----\ninclude::code.txt[${attributes}]\n----`, { "code.txt": text }));
  /** What the library gives for the same file on the disk, with no extension. */
  const theirs = async (attributes: string) => {
    const error = console.error;
    console.error = () => {};
    try {
      return shown(String(await asciidoctor(`----\ninclude::code.txt[${attributes}]\n----`, { base_dir: disk, safe: "unsafe" })));
    } finally {
      console.error = error;
    }
  };

  // The first lines are what the documentation of Asciidoctor says. The other ones
  // are the exceptions: there the library itself is what is right.
  it.each(([
    ["", FILE.split("\n")],
    ["lines=1", ["1 top"]],
    ["lines=9..11", ["9 between", "# tag::c[] and more", "11 in c"]],
    ["lines=1;3;5..5", ["1 top", "3 in a", "5 in a and b"]],
    ['lines="1,3"', ["1 top", "3 in a"]],
    ["lines=19..", ["19 after a crossed end", "// end::never[]", "// end::a[]", "22 last"]],
    ["lines=22..-1", ["22 last"]],
    ["lines=99", []],
    ["tag=b", ["5 in a and b"]],
    ["tag=c", ["11 in c"]],
    ["tags=b;c", ["5 in a and b", "11 in c"]],
    ['tags="b,c"', ["5 in a and b", "11 in c"]],
    ["tags=a;!b", ["3 in a", "7 in a", "17 again in a", "19 after a crossed end"]],
    ["tag=gone", []],
    // The end of `open` is inside `a`. After both ends nothing is open.
    ["tags=open;a", ["3 in a", "5 in a and b", "7 in a", "15 not closed", "17 again in a", "19 after a crossed end"]],
    ["tag=open", ["15 not closed", "17 again in a"]],
    ["lines=5..2"], ["lines=0..3"], ["lines=-4..3"], ["lines=0"], ["lines=x"], ["lines="], ["lines=;"], ["lines=3;;5"], ["lines=3..5;4..9;1"],
    ["lines=2..;9"], ["lines=9;2.."], ["lines=20..99999"], ["lines=3..5..7"], ["lines= 3 "], ["lines=3,tag=b"],
    ["tag=a"], ["tag=!a"], ["tag=!"], ["tag="], ["tag=*"], ["tag=**"], ["tag=!*"], ["tag=!**"], ["tags="], ["tags=;"], ["tag=a;b"],
    ["tags=**;!a"], ["tags=**;*"], ["tags=**;!*"], ["tags=!**;!a"], ["tags=!**;*"], ["tags=*;!b"], ["tags=!b;*"], ["tags=!*;b"], ["tags=b;!*"],
    ["tags=!a;!c"], ["tags=!a;b"], ["tags=a;!a"], ["tags=never;open"], ["tags=toString"], ["tags=__proto__"],
  ] as [string, string[]?][]).map(([attributes, lines]) => [attributes, lines ?? null] as const))("%j gives the lines of Asciidoctor", async (attributes, lines) => {
    const out = await ours(attributes);
    if (lines) expect(out.replaceAll("&lt;", "<").replaceAll("&gt;", ">")).toBe(lines.join("\n"));
    expect(out).toBe(await theirs(attributes));
  });

  it("a tag that does not close goes to the end of the file", async () => {
    expect(await ours("tag=z", "a\n// tag::z[]\nb\n// tag::y[]\nc\r\nd")).toBe("b\nc\nd");
  });

  it("an address that selects nothing shows no notice, and the text of a part is read", async () => {
    const files = { "part.adoc": "== Head\n\n// tag::t[]\ntext *bold*\n// end::t[]", "deep.adoc": "// tag::t[]\ninclude::part.adoc[tag=t]\n// end::t[]\nmore" };
    expect(await html("m.adoc", "x\n\ninclude::deep.adoc[tag=t]\n\ninclude::part.adoc[tag=none]", files))
      .toBe([paragraph("x"), paragraph("text <strong>bold</strong>")].join("\n"));
  });

  it("a link to a title that was not selected leads to the file", async () => {
    const files = { "p.adoc": "== Shown\n\n[[hid]]\n== Hidden", "l.adoc": "see <<p.adoc#hid,it>>" };
    const link = async (attributes: string) => /<a href="([^"]*)">it/.exec(await html("m.adoc", `x\n\ninclude::p.adoc[${attributes}]\n\ninclude::l.adoc[]`, files))?.[1];
    expect([await link("lines=1"), await link("")]).toEqual(["p.html#hid", "#hid"]);
  });

  it("many parts of a big file are fast", async () => {
    const lines = Array.from({ length: 2000 }, (_, i) => `// tag::t${i}[]\nin ${i}.\n// end::t${i}[]\n${"another line of the file\n".repeat(100)}`).join("");
    for (const part of [(i: number) => `lines=${i * 103 + 2}`, (i: number) => `tag=t${i}`]) {
      const start = performance.now();
      const out = await html("m.adoc", `x\n\n${Array.from({ length: 2000 }, (_, i) => `include::big.txt[${part(i)}]`).join("\n")}`, { "big.txt": lines });
      expect([count(out, "in "), out.includes("in 1999.")]).toEqual([2000, true]);
      expect(performance.now() - start).toBeLessThan(4000);
    }
  }, 60_000);

  it("is fast with ranges and tags made to be slow", async () => {
    const start = performance.now();
    const many = Array.from({ length: 20_000 }, (_, i) => `${i + 1}..99999999999999999999`).join(";");
    expect(await ours(`lines=${many}`, "a\nb")).toBe("a\nb");
    expect(await ours("lines=1..999999999999", "a\nb")).toBe("a\nb");
    expect(await ours(`lines=${"9".repeat(500)}..1`, "a\nb")).toBe("a\nb");
    // Each start of a tag in a long word, and each end far from its start.
    expect(await ours("tag=t", `${"tag::".repeat(200_000)}[]x\n// tag::t[]\ny`)).toBe("y");
    const crossed = ["tag::t[]\n".repeat(50_000), "tag::u[]\n".repeat(50_000), "end::t[]\n".repeat(50_000), "last"].join("");
    expect(await ours("tags=t;u", crossed)).toBe("last");
    expect(performance.now() - start).toBeLessThan(5000);
  }, 60_000);
});

describe("the limits of the includes", () => {
  /** `main` includes f1, which includes f2, up to f<n>. */
  const chain = (n: number, extension: string, line: (name: string) => string): Files =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => [`f${i + 1}.${extension}`, `level${i + 1}.\n\n${i + 1 < n ? line(`f${i + 2}.${extension}`) : ""}`]));
  const FORMATS = [
    ["adoc", (name: string) => `include::${name}[]`],
    ["md", (name: string) => `<!-- include: ${name} -->`],
  ] as const;

  it.each(FORMATS)("64 levels are read, and the next one is told (%s)", async (extension, line) => {
    const main = `x\n\n${line(`f1.${extension}`)}\n\n${line(`gone.${extension}`)}\n\nafter`;
    const all = await html(`m.${extension}`, main, chain(64, extension, line));
    expect(all).toContain("level64.");
    expect(count(all, NOTICE)).toBe(1);
    const asked: string[] = [];
    const over = await html(`m.${extension}`, main, chain(70, extension, line), asked);
    expect(over).toContain("level64.");
    expect(over).not.toContain("level65.");
    expect(asked).not.toContain(`f65.${extension}`);
    // The rest of the document goes on.
    expect(count(over, NOTICE)).toBe(2);
    expect(over).toContain(notice("limit", `f65.${extension}`));
    expect(over).toContain(notice("missing", `gone.${extension}`));
    expect(over).toContain("after");
  });

  it.each(FORMATS)("5,000 includes are read, and one notice tells where it stopped (%s)", async (extension, line) => {
    const main = (n: number) => `x\n\n${`${line(`a.${extension}`)}\n\n`.repeat(n)}after`;
    const files = { [`a.${extension}`]: "copy." };
    const all = await html(`m.${extension}`, main(5000), files);
    expect([count(all, "copy."), count(all, NOTICE)]).toEqual([5000, 0]);
    const over = await html(`m.${extension}`, main(5200), files);
    expect([count(over, "copy."), count(over, NOTICE)]).toEqual([5000, 1]);
    expect(over).toContain(notice("limit", `a.${extension}`));
    expect(over).toContain("after");
  }, 60_000);

  it.each(FORMATS)("5,000 files are asked for, and no more (%s)", async (extension, line) => {
    const asked: string[] = [];
    const main = `x\n\n${Array.from({ length: 5100 }, (_, i) => line(`g${i}.${extension}`)).join("\n\n")}`;
    const out = await html(`m.${extension}`, main, {}, asked);
    expect(asked).toHaveLength(5000);
    expect(count(out, notice("limit", `g5000.${extension}`))).toBe(1);
    expect(count(out, "include-limit")).toBe(1);
  }, 60_000);

  it.each(FORMATS)("files that include each other stop, with a few notices (%s)", async (extension, line) => {
    // The smallest case that grows: each file has two times the next one.
    const twice = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`f${i}.${extension}`, `n.\n\n${line(`f${i + 1}.${extension}`)}\n\n${line(`f${i + 1}.${extension}`)}`]));
    const start = performance.now();
    const out = await html(`m.${extension}`, `x\n\n${line(`f0.${extension}`)}\n\nafter`, twice);
    expect(count(out, "n.")).toBeLessThanOrEqual(5000);
    expect(count(out, "include-limit")).toBe(1);
    expect(out).toContain("after");

    // Eight files, and each one has all of them.
    const names = Array.from({ length: 8 }, (_, i) => `k${i}.${extension}`);
    const all = Object.fromEntries(names.map((name) => [name, names.map(line).join("\n\n")]));
    const mutual = await html(`m.${extension}`, `x\n\n${names.map(line).join("\n\n")}\n\nafter`, all);
    expect(count(mutual, "include-limit")).toBe(1);
    expect(count(mutual, "include-itself")).toBeLessThanOrEqual(64);
    expect(mutual).toContain("after");
    expect(performance.now() - start).toBeLessThan(20_000);
  }, 60_000);

  it.each(FORMATS)("10 MB of text are included, and no more (%s)", async (extension, line) => {
    const name = `big.${extension}`;
    // One word of 1 MB, in bytes: a letter of two bytes counts as two.
    const files = { [name]: `Q${"é".repeat(512 * 1024 - 1)}.` };
    const main = (n: number) => `x\n\n${`${line(name)}\n\n`.repeat(n)}after`;
    const all = await html(`m.${extension}`, main(10), files);
    expect([count(all, "Q"), count(all, NOTICE)]).toEqual([10, 0]);
    const over = await html(`m.${extension}`, main(13), files);
    expect([count(over, "Q"), count(over, NOTICE)]).toEqual([10, 1]);
    expect(over).toContain(notice("limit", name));
    expect(over).toContain("after");
  }, 120_000);

  it("only the selected text counts", async () => {
    const files = { "big.txt": `first\n${"z".repeat(9 * 1024 * 1024)}` };
    const out = await html("m.adoc", `x\n\n${"include::big.txt[lines=1]\n\n".repeat(20)}`, files);
    expect([count(out, "first"), count(out, NOTICE)]).toEqual([20, 0]);
  }, 60_000);

  it("text that is read and not shown does not stop the document", async () => {
    const files = {
      "log.txt": `first\n${"z".repeat(11 * 1024 * 1024)}`, "chapter.adoc": "chapter\n\ninclude::x2.adoc[]", "x2.adoc": "deep", "later.adoc": "later",
    };
    expect(await html("m.adoc", "x\n\ninclude::log.txt[lines=1]\n\ninclude::chapter.adoc[]\n\ninclude::later.adoc[]", files))
      .toBe(["x", "first", "chapter", "deep", "later"].map(paragraph).join("\n"));
  }, 60_000);

  it("a file that is named only in a comment is not read, and does not count", async () => {
    const asked: string[] = [];
    const comments = `////\n${Array.from({ length: 6000 }, (_, i) => `include::g${i}.adoc[]`).join("\n")}\n////`;
    expect(await html("m.adoc", `x\n\n${comments}\n\ninclude::a.adoc[]`, { "a.adoc": "shown" }, asked)).toBe(["x", "shown"].map(paragraph).join("\n"));
    expect(asked).toEqual(["a.adoc"]);
  });

  it("one branch over 64 levels does not stop the others", async () => {
    const files = { ...chain(70, "adoc", (name) => `include::${name}[]`), "good.adoc": "good", "p.adoc": "found" };
    const out = await html("m.adoc", ":a: p\n\nx\n\ninclude::f1.adoc[]\n\ninclude::{a}.adoc[]\n\ninclude::{nope}.adoc[]\n\ninclude::good.adoc[]", files);
    expect([count(out, NOTICE), count(out, "include-limit")]).toEqual([2, 1]);
    expect(out).toEndWith([paragraph("found"), paragraph(notice("missing", "{nope}.adoc")), paragraph("good")].join("\n"));
  });

  it("reading stops too, and what was read is shown", async () => {
    // Of 12 files with a little more than 10 MB one line is used: ten are over 100 MB.
    const size = 10 * 1024 * 1024;
    const files = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`l${i}.txt`, `first ${i}.\n${"z".repeat(size)}`]));
    const asked: string[] = [];
    const out = await html("m.adoc", `x\n\n${Array.from({ length: 12 }, (_, i) => `include::l${i}.txt[lines=1]\n\n`).join("")}include::later.adoc[]\n\ninclude::l0.txt[lines=1]`, files, asked);
    expect(asked).toHaveLength(10);
    // The first one is there two times.
    expect([count(out, "first "), count(out, NOTICE)]).toEqual([11, 1]);
    expect(out).toContain(notice("limit", "l10.txt"));
  }, 60_000);

  it("an optional include does not hide that the document stopped", async () => {
    const out = await html("m.adoc", `x\n\n${"include::gone.adoc[opts=optional]\n".repeat(5001)}`);
    expect(count(out, NOTICE)).toBe(1);
    expect(out).toContain(notice("limit", "gone.adoc"));
  }, 60_000);
});

describe("texts made to be slow", () => {
  it("in the words that a mark can have", async () => {
    const start = performance.now();
    await html("m.md", Array.from({ length: 120_000 }, (_, i) => `includenotice${i}x`).join(" "));
    expect(performance.now() - start).toBeLessThan(5000);
  }, 60_000);

  it("in the scan of AsciiDoc, with blocks of comments that do not close", () => {
    const start = performance.now();
    const open = Array.from({ length: 4000 }, (_, i) => "/".repeat(i + 4)).join("\n");
    expect(scanIncludes(`${open}\n${"include::a.adoc[]\n".repeat(200_000)}`)).toHaveLength(200_000);
    expect(scanIncludes(`${"////\n".repeat(500_001)}include::a.adoc[]`)).toEqual(["a.adoc"]);
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it("in Markdown, with starts and no end", async () => {
    const start = performance.now();
    for (const text of [
      "<!-- include: a ".repeat(100_000), `${"<!-- include: a\n".repeat(100_000)}-->`,
      `<!--${" ".repeat(300_000)}`, `<!-- include: a${" ".repeat(300_000)}b -->`,
    ]) {
      const { findMarkdownIncludes } = await import("./includes.ts");
      findMarkdownIncludes(text);
    }
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it("in Markdown, the include that was found before is still found", async () => {
    const files = { "a.md": "A", "b c.md": "a $& b" };
    expect(await html("m.md", "<!--include:a.md-->\n\n<!--\n include: b c.md\n-->\n\n<!-- include: a.md\nx -->", files))
      .toBe("<p>A</p>\n<p>a $&amp; b</p>\n<!-- include: a.md\nx -->");
  });
});
