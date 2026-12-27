// MRK-357, MRK-359: what is in the place of an include, and what an include gives.
// Each case goes through the two ways to convert: the page with its worker, as in
// the app, and all in one place.
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { convert as asciidoctor } from "@asciidoctor/core";
import { convertAdoc } from "./asciidoc.ts";
import { createConverter } from "./converter.ts";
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

  it("does not count as words of the document", async () => {
    expect(computeReadingMetricsFromHtml(await html("m.adoc", "one two\n\ninclude::a b c.adoc[]")).words).toBe(2);
    expect(computeReadingMetricsFromHtml(await html("m.md", "one two\n\n<!-- include: a b c.md -->")).words).toBe(2);
  });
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

  it("an optional include does not hide that the document stopped", async () => {
    const out = await html("m.adoc", `x\n\n${"include::gone.adoc[opts=optional]\n".repeat(5001)}`);
    expect(count(out, NOTICE)).toBe(1);
    expect(out).toContain(notice("limit", "gone.adoc"));
  }, 60_000);
});

describe("texts made to be slow", () => {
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
