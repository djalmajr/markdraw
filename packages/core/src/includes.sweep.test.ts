// MRK-357, MRK-376: random documents with includes. The ones here are a small part of
// what was run; to run more, change `DOCUMENTS`.
import { afterAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { convert as asciidoctor } from "@asciidoctor/core";
import { convertAdoc } from "./asciidoc.ts";
import { createConverter } from "./converter.ts";

const DOCUMENTS = 300;
const worker = new Worker(new URL("./convert-worker.ts", import.meta.url).href);
const app = createConverter(worker);
afterAll(() => worker.terminate());

let s = 0;
const rnd = () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const int = (n: number) => Math.floor(rnd() * n);
const pick = <T,>(a: readonly T[]): T => a[int(a.length)]!;

// ─── What is around an include that shows no text ───────────────────────────

type Block = { open: boolean; text: string };
const closed = (text: string): Block => ({ open: false, text });
const open = (text: string): Block => ({ open: true, text });
let files: Record<string, string>;
let failed: number;
const BLOCK = () => `@B${failed++}@`, TEXT = () => `@T${failed++}@`;
const CONT = () => `@C${failed++}@`;
const maybeText = () => (rnd() < 0.3 ? `\n${TEXT()}` : "");
const fence = (c: string) => c.repeat(4 + int(40));

function block(depth: number): Block {
  const f = fence(pick(["-", "."]));
  const kinds: (() => Block)[] = [
    () => closed(BLOCK()), () => closed(BLOCK()), () => closed(BLOCK()), () => closed(BLOCK()),
    () => closed(depth ? "image::a.png[]" : `== Head ${int(9)}`),
    () => closed(depth ? "'''" : `=== Sub ${int(9)}`),
    () => closed(`:v: ${int(99)}`),
    () => open(`text {v} *bold*${maybeText()}${rnd() < 0.5 ? "\nmore text" : ""}`),
    () => open(`* one${maybeText()}\n* two\n** deep${maybeText()}`),
    () => open(`. first${maybeText()}\n. second`),
    () => open(`term:: def${maybeText()}\nother:: def`),
    () => open(`* item\n+\n${CONT()}${rnd() < 0.5 ? "\npart of the item" : ""}\n* next`),
    () => open(depth ? "* item" : `* item\n+\n--\n${blocks(3)}\n--\n* next`),
    () => closed(`${f}\ncode${maybeText()}\n\n${rnd() < 0.3 ? `${TEXT()}\n` : ""}end\n${f}`),
    () => closed(`[source,js]\n${f}\nlet a = 1;${maybeText()}\n${f}`),
    () => closed(depth > 3 ? "'''" : `|===\n|a |b${maybeText()}\n|c |d\n|===`),
    () => closed(`,===\na,b\nc,d\n,===`),
    () => closed(`[cols="1,1"]\n:===\na:b\nc:d${maybeText()}\n:===`),
    () => open(`NOTE: note${maybeText()}`),
    () => closed(".Title\n====\nin\n===="),
    () => closed("ifdef::nope[]\nhidden\nendif::[]"),
    () => closed("// comment"),
    () => closed("////\nold\n////"),
    () => open("[quote]\nsaid"),
    () => closed("[[anchor]]\n'''"),
    () => open(" literal text"),
    () => { const name = `f${Object.keys(files).length}.adoc`; files[name] = ""; const last = list(depth + 1); files[name] = last.text; return { open: last.open, text: `include::${name}[]` }; },
  ];
  if (depth < 2) for (const c of ["=", "*", "_"]) kinds.push(() => { const d = fence(c); return closed(`${d}\n${blocks(depth + 1)}\n${d}`); });
  // Asciidoctor drops the comment lines of a table, so a cell starts with a text, and the
  // first row is told not to be a header. A table in a cell is written in another way.
  if (depth < 3) kinds.push(() => closed(`[%noheader]\n|===\na|cell\n\n${blocks(4)}\n|===`));
  return pick(kinds)();
}
function list(depth: number): Block {
  let text = "", isOpen = false;
  for (let i = 0, n = 1 + int(5); i < n; i++) {
    const next = block(depth);
    text += i === 0 ? next.text : (isOpen || rnd() < 0.4 ? "\n\n" : "\n") + next.text;
    isOpen = next.open;
  }
  return { open: isOpen, text };
}
const blocks = (depth: number): string => list(depth).text;

const SPAN = '(?:<span class="held-address include-notice include-[a-z]+" title="[^"]*"></span>|QZ)';
const clean = (html: string) => html
  .replace(new RegExp(`<div class="paragraph">\\n<p>${SPAN}</p>\\n</div>\\n?`, "g"), "").replace(new RegExp(`\\n?${SPAN}`, "g"), "")
  .replace(/\n+(?=<\/(?:div|td|blockquote|li|dd)>)/g, "")
  // A document with a title has its first paragraphs in a box, which is empty without them.
  .replace(/<div id="preamble">\n<div class="sectionbody"><\/div><\/div>\n/, "").trimEnd();

describe("a document with includes that fail", () => {
  // Where a block can start, the reference has a paragraph `QZ` and a blank line, and `QZ`
  // is taken out as the notice is. After the `+` of a list a blank line would end the item,
  // so there it is a comment line. In the text of a block the reference has no line.
  it("is, without its notices, the same as one without them", async () => {
    s = 77;
    for (let i = 0; i < DOCUMENTS; i++) {
      files = {};
      failed = 0;
      const main = pick(["", "", "= Book\n\n", "= Book\nAna Lima\n:v: 1\n\n"]) + list(0).text;
      const put = (text: string, bad: boolean) => text.replace(/\n?@([BCT])(\d+)@/g, (all: string, kind: string, n: string, at: number, whole: string) => {
        const reference = kind === "C" ? "// x" : at + all.length === whole.length ? "QZ\n\n" : "QZ\n";
        const line = bad ? pick([`include::gone-${n}.adoc[]`, `include::../../out-${n}.adoc[]`, `include::{nope}/x-${n}.adoc[]`]) : reference;
        return kind !== "T" || bad ? (all.startsWith("\n") ? `\n${line}` : line) : "";
      });
      const run = async (bad: boolean) => {
        const disk = Object.fromEntries(Object.entries(files).map(([name, text]) => [`d/${name}`, put(text, bad)]));
        return (await convertAdoc({ filePath: "d/m.adoc", fileContent: put(main, bad), readFile: async (path) => disk[path] ?? null })).html;
      };
      const ours = await run(true);
      const source = JSON.stringify([main, files]);
      expect([source, ours.split("include-notice").length - 1]).toEqual([source, failed]);
      expect([source, clean(ours)]).toEqual([source, clean(await run(false))]);
    }
  }, 60_000);
});

// ─── The ways to write an include ───────────────────────────────────────────

const WAYS: ((line: string) => string)[] = [
  (l) => l, (l) => `${l}  `, (l) => `ifdef::yes[${l}]`, (l) => `ifndef::nope[${l}]`, (l) => `ifndef::nope,no[${l}]`,
  (l) => `ifdef::yes[]\n${l}\nendif::[]`, (l) => `ifeval::["{yes}" == "1"]\n${l}\nendif::[]`, (l) => `ifdef::yes[ifndef::nope[${l}]]`,
  (l) => `|===\na|${l}\n|===`, (l) => `|===\n|x a| ${l}\n|===`, (l) => `|===\na|x\n${l}\n|===`,
  (l) => `[separator=¦]\n|===\na¦${l}\n|===`, (l) => `[cols="1a",separator=;]\n|===\n;${l}\n|===`, (l) => `[cols="1,1"]\n|===\n2+a|${l}\n|===`,
  (l) => `[cols="1a"]\n,===\n"${l}"\n,===`, (l) => `[cols="1a"]\n,===\n${l}\n,===`, (l) => `[format=csv,cols="1a,1a"]\n|===\nx,"${l}"\n|===`,
  (l) => `[format=tsv,cols="1,1a"]\n|===\nx\t${l}\n|===`, (l) => `|===\na|\n!===\na!${l}\n!===\n|===`,
  (l) => `|===\na|ifdef::yes[${l}]\n|===`, (l) => `|===\na|ifndef::nope[ifdef::yes[${l}]]\n|===`,
  (l) => `----\n${l}\n----`, (l) => `----\n////\n----\n\n${l}\n\n----\n////\n----`, (l) => `====\n${l}\n====`, (l) => `* a\n+\n${l}`, (l) => `* a\n${l}`, (l) => `NOTE: a\n${l}`,
  (l) => `////\n${l}\n////`, (l) => `// ${l}`, (l) => `\\${l}`, (l) => `ifdef::nope[${l}]`, (l) => `text ${l}`, (l) => `[comment]\n${l}`,
];
const NAMES = ["a.adoc", "um título.adoc", "a<<b.adoc,c>>.adoc", "xref:b.adoc#c.adoc", "a&b.adoc", "c.txt", "p.asc", "a'b.adoc"];
const TMP = join(import.meta.dir, "../../../.tmp/includes");

describe("the ways to write an include", () => {
  // The library alone reads the same files from the disk, and says which ones are shown.
  // It loses the folder of a cell when the table is in a block that includes its file, and
  // says "Unresolved": there the file is on our page, and not on its own.
  it("show each file that Asciidoctor shows, and tell no value of an attribute", async () => {
    s = 78;
    mkdirSync(TMP, { recursive: true });
    const root = mkdtempSync(join(TMP, "ways-"));
    const error = console.error;
    let shown = 0;
    try {
      for (let i = 0; i < DOCUMENTS; i++) {
        const disk: Record<string, string> = {};
        let marks = 0;
        /** An include of a new file, or of none, from a file of the folder `dir`. */
        const include = (dir: string, depth: number): string => {
          if (rnd() < 0.25) return `include::${pick(["{secret}/gone.adoc", "{nope}/gone.adoc", "../../../..{secret}/x.adoc", "gone.adoc", "{secret}/a<<b.adoc>>.adoc"])}[${pick(["", "lines=1", "opts=optional"])}]`;
          const folder = pick(["", "parts/", "parts/deep/"]);
          const name = `${i}-${marks}-${pick(NAMES)}`;
          const path = join(dir, folder, name);
          const text = `SHOWN${marks++}E`;
          const inner = depth < 3 && rnd() < 0.5 ? `\n\n${pick(WAYS)(include(dirname(path) === "." ? "" : dirname(path), depth + 1))}` : "";
          disk[path] = `${rnd() < 0.2 ? "\ufeff" : ""}${text}${inner}`;
          const address = folder === "parts/" && dir === "" ? pick(["parts/", "{parts}/", "{PARTS}/", "{late}/", "{both}"]) : folder;
          return `include::${address}${name}[${pick(["", "leveloffset=+1", "indent=0"])}]`;
        };
        const attributes = ":yes: 1\n:parts: parts\n:secret: /home/ana/private\n:dot: .\n:both: {dot}/{parts}/";
        disk["attributes.adoc"] = attributes;
        const header = pick([`= Title\n${attributes}\n\n`, `${attributes}\n\n`, "include::attributes.adoc[]\n\n", "include::{empty}attributes.adoc[]\n\n"]);
        let main = `${header}:late: parts\n\n${Array.from({ length: 1 + int(4) }, () => pick(WAYS)(include("", 0))).join("\n\n")}`;
        if (rnd() < 0.2) main = `\ufeff${main}`;
        if (rnd() < 0.2) main = main.replaceAll("\n", "\r\n");
        const base = join(root, String(i));
        for (const [name, text] of Object.entries(disk)) {
          mkdirSync(dirname(join(base, name)), { recursive: true });
          writeFileSync(join(base, name), text);
        }
        console.error = () => {};
        const theirs = String(await asciidoctor(main, { base_dir: base, safe: "unsafe" }));
        const options = { filePath: "m.adoc", fileContent: main, readFile: async (path: string) => (Object.hasOwn(disk, path) ? disk[path]! : null) };
        const ours = (await convertAdoc(options)).html;
        expect((await app.convertAdoc(options)).html).toBe(ours);
        console.error = error;

        const source = JSON.stringify([main, disk]);
        const copies = (html: string) => Array.from({ length: marks }, (_, k) => html.split(`SHOWN${k}E`).length - 1);
        const lost = /Unresolved directive in [^\n]*? - include::[^\n]*?\d+-\d+-/.test(theirs);
        const least = copies(ours).map((n, k) => (lost ? Math.min(n, copies(theirs)[k]!) : n));
        expect([source, least]).toEqual([source, copies(theirs)]);
        shown += copies(ours).filter((n) => n > 0).length;
        const known = ["{secret}/gone.adoc", "{nope}/gone.adoc", "../../../..{secret}/x.adoc", "gone.adoc", "{secret}/a&lt;&lt;b.adoc&gt;&gt;.adoc"];
        const told = Array.from(ours.matchAll(/include-notice include-\w+" title="([^"]*)"/g), ([, title]) => title!);
        expect([source, told.filter((title) => !known.includes(title))]).toEqual([source, []]);
      }
    } finally {
      console.error = error;
      rmSync(root, { recursive: true, force: true });
    }
    expect(shown).toBeGreaterThan(DOCUMENTS);
  }, 60_000);
});
