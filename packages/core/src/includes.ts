/**
 * The includes of a document: which files it needs, and what of them goes in the
 * place of each one. The app reads the files in the page and converts in a worker
 * (converter.ts, convert-worker.ts); asciidoc.ts and markdown.ts do all in one
 * place. The rules are here, for the four of them.
 */
import "./heading-ids.ts";
import { Document, load, Reader } from "@asciidoctor/core";
import { includeName, registerDocumentXrefs } from "./asciidoc-names.ts";
import { asWord, type IncludeNotice, IncludeNotices, placeNotices } from "./include-notice.ts";
import { dirOf, resolveIncludePath } from "./include-path.ts";
import { type FileLines, linesOf, selectLines } from "./include-select.ts";

/** The default of Asciidoctor (`max-include-depth`). */
export const MAX_INCLUDE_LEVELS = 64;
/** In a document, the ones that fail too. */
export const MAX_INCLUDES = 5000;
/** The text that is included, of all of them, in bytes of UTF-8. */
export const MAX_INCLUDED_BYTES = 10 * 1024 * 1024;
/** What is read for one document. A file can be read and give one line, or none.
 *  How big a file is, is known only after it, so the last call can go over. */
export const MAX_READ_BYTES = 10 * MAX_INCLUDED_BYTES;
/** The files of one call of `readFiles`. */
const READ_AT_ONCE = 250;
/** How many times a document is converted again for files that only Asciidoctor
 *  knew of. Files that name one another by an attribute take one for each level. */
export const MAX_EXTRA_ROUNDS = 8;

/** Reads several workspace-relative files at once (one IPC on the desktop).
 *  A path that is missing or unreadable maps to null/undefined or is absent. */
export type ReadFiles = (
  paths: string[],
) => Promise<ReadonlyMap<string, string | null | undefined>>;

/** The bytes of `text` in UTF-8, or more than `most` when there are more. */
function byteLength(text: string, most: number): number {
  if (text.length > most) return text.length;
  let bytes = text.length;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) continue;
    // Each half of a pair is two of its four bytes.
    bytes += code < 0x800 || (code >= 0xd800 && code <= 0xdfff) ? 1 : 2;
  }
  return bytes;
}

export interface CollectedIncludes {
  files: ReadonlyMap<string, string>;
  /** Nothing more is read: over a limit of the document, or in the last round. */
  final: false | "limit" | "rounds";
  /** The ones that were asked for and have no text. */
  missing: ReadonlySet<string>;
}

/** A file that a conversion asked for and nobody read, and in how many others the
 *  include is. */
export type WantedFile = [path: string, level: number];

/**
 * The files of one document. `scan` finds the addresses in a text; it is fast, and
 * it is a guess. What only the conversion finds is read by `readMore`. The limits
 * are for all that is read, in all the rounds.
 */
export class IncludeFiles implements CollectedIncludes {
  readonly files = new Map<string, string>();
  final: CollectedIncludes["final"] = false;
  readonly missing = new Set<string>();
  #asked = 0;
  #bytes = 0;

  constructor(
    readonly scan: (content: string) => string[],
    readonly readFile: (path: string) => Promise<string | null>,
    readonly readFiles?: ReadFiles,
    readonly visited = new Set<string>(),
  ) {}

  /** The files that `content` includes, and those that they include. Each layer is
   *  one call of `readFiles`, or a few when it has many files. */
  async readFrom(content: string, dir: string): Promise<void> {
    await this.#readLayers([{ content, dir, level: 0 }]);
  }

  /** The files of `wanted`, and those that they include. */
  async readMore(wanted: readonly WantedFile[]): Promise<void> {
    const fresh = wanted.filter(([path]) => this.#ask(path));
    await this.#readLayers(await this.#read(fresh));
  }

  /** False for one that was asked for before, or that is over the limit. */
  #ask(path: string): boolean {
    if (this.visited.has(path)) return false;
    if (this.#asked >= MAX_INCLUDES) {
      this.final = "limit";
      return false;
    }
    this.visited.add(path);
    this.#asked++;
    return true;
  }

  async #readLayers(layer: Source[]): Promise<void> {
    while (layer.length > 0 && !this.final) {
      const wanted: WantedFile[] = [];
      for (const { content, dir, level } of layer) {
        if (level >= MAX_INCLUDE_LEVELS) continue;
        for (const target of this.scan(content)) {
          const path = resolveIncludePath(dir, target);
          if (path !== null && this.#ask(path)) wanted.push([path, level]);
          if (this.final) break;
        }
        if (this.final) break;
      }
      layer = await this.#read(wanted);
    }
  }

  async #read(wanted: readonly WantedFile[]): Promise<Source[]> {
    const texts: Source[] = [];
    const size = this.readFiles ? READ_AT_ONCE : 1;
    for (let from = 0; from < wanted.length; from += size) {
      if (this.#bytes > MAX_READ_BYTES) {
        this.final = "limit";
        break;
      }
      const some = wanted.slice(from, from + size);
      const loaded = await this.readFiles?.(some.map(([path]) => path));
      for (const [path, level] of some) {
        const content = loaded ? loaded.get(path) : await this.readFile(path);
        if (content === null || content === undefined) {
          this.missing.add(path);
          continue;
        }
        this.files.set(path, content);
        this.#bytes += byteLength(content, MAX_READ_BYTES);
        texts.push({ content, dir: dirOf(path), level: level + 1 });
      }
    }
    return texts;
  }
}

interface Source {
  content: string;
  dir: string;
  /** How many includes there are around it. */
  level: number;
}

/**
 * Converts with the files that were read, and again while the conversion asks for
 * others. Each round reads what the one before it asked for. The last one asks for
 * nothing, so a document cannot make this go on. The text of all the rounds counts
 * together: a big document has fewer of them.
 */
export async function convertInRounds<T extends { size?: number; wanted?: readonly WantedFile[] }>(
  includes: IncludeFiles,
  convert: () => Promise<T>,
): Promise<T> {
  let size = 0;
  for (let left = MAX_EXTRA_ROUNDS; ; left--) {
    const last = left === 0 || size > MAX_INCLUDED_BYTES;
    if (last) includes.final ||= "rounds";
    const result = await convert();
    if (last || !result.wanted?.length) return result;
    size += result.size ?? 0;
    await includes.readMore(result.wanted);
  }
}

/** What the text of an include is, or why there is none. `null`: there is nothing to
 *  tell, as the file is read for the next round, or the limit was told before. */
type Found = { path: string; text: string } | { problem: IncludeNotice["problem"] | null };

/** Counts the includes of one document against the limits. */
class IncludeCount {
  /** Over a limit of the whole document: nothing more is included. */
  stopped = false;
  /** The files to read before the next round. */
  readonly wanted = new Map<string, number>();
  /** The text that is included. */
  bytes = 0;
  #count = 0;
  readonly #sizes = new Map<string, number>();
  #told = false;

  constructor(readonly collected: CollectedIncludes) {}

  /** `parents`: the files in which the include is, the document first. */
  find(address: string, source: string, parents: readonly string[], level: number): Found {
    if (++this.#count > MAX_INCLUDES) return this.#stop();
    const path = resolveIncludePath(dirOf(source), address);
    // Before anything that depends on what the disk has.
    if (path === null) return { problem: "outside" };
    if (path && (path === source || parents.includes(path))) return { problem: "itself" };
    // Only this branch stops.
    if (level >= MAX_INCLUDE_LEVELS) return { problem: "limit" };
    const { files, final, missing } = this.collected;
    const text = files.get(path);
    if (text !== undefined) return { path, text };
    if (missing.has(path)) return { problem: "missing" };
    if (final) {
      // Thousands can be over the limit of the files.
      if (final === "limit" && this.#told) return { problem: null };
      this.#told = true;
      return { problem: "limit" };
    }
    this.wanted.set(path, Math.min(level, this.wanted.get(path) ?? level));
    return { problem: null };
  }

  /** False when the text does not fit in what is left. `path`: for a whole file. */
  fits(text: string, path?: string): boolean {
    let size = path === undefined ? undefined : this.#sizes.get(path);
    if (size === undefined) {
      size = byteLength(text, MAX_INCLUDED_BYTES);
      if (path !== undefined) this.#sizes.set(path, size);
    }
    if (this.bytes + size > MAX_INCLUDED_BYTES) {
      this.#stop();
      return false;
    }
    this.bytes += size;
    return true;
  }

  #stop(): { problem: "limit" } {
    this.stopped = true;
    return { problem: "limit" };
  }
}

// ─── AsciiDoc ───────────────────────────────────────────────────────────────

/** What Asciidoctor calls the text that it converts. */
const MAIN = "<stdin>";

/** `IncludeDirectiveRx` of Asciidoctor, without the escaped one. */
export const DIRECTIVE = /^include::([^\s[](?:[^[]*[^\s[])?)\[.*\]$/;
/** A condition with its text in the same line. */
const CONDITION = /^ifn?def::\S*?\[(.*)\]$/;

/** The address of the include in a line, as it is written. */
function addressIn(line: string | undefined): string | undefined {
  let text = line;
  for (let match = CONDITION.exec(text ?? ""); match; match = CONDITION.exec(text!)) text = match[1]!.trimEnd();
  return DIRECTIVE.exec(text ?? "")?.[1];
}

/** Where a cell of a table can have an include: after what is no word, or a tab. One
 *  that is escaped at the start of a line loses its `\` before the cell is read. */
export const IN_A_CELL = /(?<=[^\p{L}\p{N}\s\\] *|\t|^\\)include::(?=[^\s[])/gmu;

/** A line that starts or ends a table, or a block in which nothing is read. */
const FENCE = /^(?:[|,:!]={3,}|-{4,}|\.{4,}|\/{4,}|\+{4,}|```.*)$/;

/** Reads the lines of a text one by one, and says which ones are in a table. */
class Blocks {
  #before = "";

  /** `open`: the line that ends the block in which the text starts. */
  constructor(public open = "") {}

  inTable(written: string): boolean {
    const line = written.replace(/^\ufeff/, "").trimEnd();
    const before = this.#before;
    this.#before = line;
    if (this.open) {
      if (line === this.open) this.open = "";
    } else if (FENCE.test(line)) {
      // A line below a text of the same length makes a title of it.
      const isTitle = /^[-+]/.test(line) && /[\p{L}\p{N}]/u.test(before) && Math.abs(before.length - line.length) < 2;
      if (!isTitle) this.open = line.startsWith("```") ? "```" : line;
    }
    return /^[|,:!]/.test(this.open);
  }
}

// No rewrite of the text before Asciidoctor reads it: `<<...>>` of a document
// is an inline macro of Asciidoctor (asciidoc-names.ts), and `xref:`, `link:`
// and the examples in blocks go on with the library.

// A table with `:` between its cells would break the mark that is a macro, so there it
// is a word. The lines of a table come from here, in every place where one can be.
const readLinesUntil = (Reader.prototype as any).readLinesUntil;
(Reader.prototype as any).readLinesUntil = async function (this: any, options: any, filter: any) {
  const lines: string[] = await readLinesUntil.call(this, options, filter);
  if (options?.context !== "table") return lines;
  return lines.map((line) => asWord(line, Boolean(options.terminator?.startsWith(":"))));
};

/** Takes out of a line what `withOrigin` puts in it, for each document. */
const cleaners = new WeakMap<object, (line: string) => string>();

function cleanerOf(doc: any): ((line: string) => string) | undefined {
  let top = doc;
  while (top.parentDocument) top = top.parentDocument;
  return cleaners.get(top);
}

// The document of a cell. The library gives it another `docdir`, and takes an `@` from the
// end of the others. The include at its start was read before, and in what is left only the
// cells of its own tables can have one.
const parse = (Document.prototype as any).parse;
(Document.prototype as any).parse = function (this: any, data: any) {
  const clean = this.parentDocument && cleanerOf(this);
  if (clean) {
    for (const name of [...PLACE, "docdir-plain"]) this.attributes[name] = this.parentDocument.attributes[name];
    const blocks = new Blocks();
    const lines: string[] = this.reader._lines;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!blocks.inTable(lines[i]!)) lines[i] = clean(lines[i]!);
    }
  }
  return parse.call(this, data);
};

// A cell that is only text can link to a title by its words.
const resolveId = (Document.prototype as any).resolveId;
(Document.prototype as any).resolveId = function (this: any, text: string) {
  return resolveId.call(this, cleanerOf(this)?.(text) ?? text);
};

export interface AdocResult {
  html: string;
  /** The text that was read to know what is wanted. */
  size?: number;
  /** Files to read before the text is right. */
  wanted?: WantedFile[];
}

/** Converts one AsciiDoc document with the files that were read. `registry` has the
 *  other extensions. */
export async function convertWithIncludes(
  registry: any,
  filePath: string,
  content: string,
  collected: CollectedIncludes,
): Promise<AdocResult> {
  const { count, notices, place } = registerIncludes(registry, filePath, content, collected);
  const doc: any = await load(content, {
    extension_registry: registry,
    standalone: false,
    safe: "unsafe",
    attributes: {
      showtitle: true,
      icons: "font",
      sectanchors: true,
      sectlinks: true,
      idprefix: "",
      idseparator: "-",
      toc: "left",
      toclevels: 4,
    },
  });
  if (count.wanted.size > 0) return { html: "", size: content.length + count.bytes, wanted: [...count.wanted] };
  return { html: place(await doc.convert()) };
}

/**
 * Takes the private mark of `docdir` out of the final HTML. In an address
 * (`href`, `src`) the rest is relative to the open folder, as an include with
 * the same address is; in a listing, a literal block or inline code it goes
 * back to what the author wrote, `{docdir}`; in the text of the document and
 * in the text of a link it is the folder of the document, as it was before.
 */
function unmark(html: string, mark: string, dir: string): string {
  if (!html.includes(mark)) return html;
  const quoted = mark.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Only at the start of an address is the rest relative to the open folder:
  // the mark alone is the folder, and in the middle of an address it is the
  // folder of before.
  const bareAddress = new RegExp(`((?:href|src)=")${quoted}(?=")`, "g");
  const startAddress = new RegExp(`((?:href|src)=")${quoted}/`, "g");
  const parts = html.split(/(<[^>]+>)/g);
  let blocks = 0;
  // The address of the link that is open, when it was made relative.
  let short: string | null = null;
  const shortLink = new RegExp(`^<a\\b[^>]*\\shref="${quoted}/([^"]*)"`, "i");
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (part.startsWith("<")) {
      if (/^<(?:pre|code)\b/i.test(part)) blocks++;
      else if (/^<\/(?:pre|code)\b/i.test(part)) blocks = Math.max(0, blocks - 1);
      if (/^<\/?a\b/i.test(part)) short = shortLink.exec(part)?.[1] ?? null;
      parts[i] = part
        .replace(bareAddress, `$1${dir ? `/${dir}` : ""}`)
        .replace(startAddress, "$1")
        .replaceAll(mark, dir ? `/${dir}` : "");
      continue;
    }
    if (blocks > 0) parts[i] = part.replaceAll(`${mark}/`, "{docdir}/").replaceAll(mark, "{docdir}");
    // Only a link whose text is its own address shows the short one; in any
    // other text (a title, a caption, another file) it is the folder.
    else if (short !== null && part.trim() === `${mark}/${short}`) {
      parts[i] = part.replace(`${mark}/`, "");
    } else parts[i] = part.replaceAll(mark, dir ? `/${dir}` : "");
  }
  return parts.join("");
}

/** The attributes that tell where the document is. */
const PLACE = ["docdir", "docfile", "docfilesuffix", "docname", "user-home"] as const;

/** The value of each one. A `/` at the start is the open folder, as in the address of
 *  an include: nothing here is of the computer. */
export function placeOf(filePath: string): Record<(typeof PLACE)[number], string> {
  const dir = dirOf(filePath);
  const name = filePath.slice(dir ? dir.length + 1 : 0);
  const suffix = /.(\.[^.]*)$/.exec(name)?.[1] ?? "";
  return {
    docdir: dir && `/${dir}`,
    docfile: `/${filePath}`,
    docfilesuffix: suffix,
    docname: name.slice(0, name.length - suffix.length),
    // What it is in a page, where the library knows no computer.
    "user-home": "",
  };
}

/** The same for the converter: `docdir` is a private mark, the word of the notices.
 *  No text of the document has it, so a link that starts with it is of the open
 *  folder. `unmark` takes it out of the HTML; the ids of the titles are made before
 *  that, from `docdir-plain`. */
function markedPlaceOf(filePath: string, mark: string): Record<string, string> {
  const place = placeOf(filePath);
  return { ...place, docdir: mark, "docdir-plain": place.docdir };
}

/** The library joins the folder of the images and the name of one, and a `..` takes away
 *  the folder before it. The mark is no folder that can be left: it is where the relative
 *  addresses of the document start, so it goes out first. A target that has it is whole,
 *  as an address from the root is, and the folder of the images is not for it. */
function joinFromDocdir(resolver: { webPath(target: string, start?: string | null): string }, mark: string): void {
  const join = resolver.webPath.bind(resolver);
  const docdir = new RegExp(`^${mark}(?:/+|$)`);
  resolver.webPath = (target, start = null) => {
    const from = docdir.test(target) ? null : start?.replace(docdir, "") || null;
    // With nothing after it, the address is the folder itself (`unmark`).
    return join(target.replace(docdir, ""), from) || join(target, start);
  };
}

/**
 * Puts the includes of one AsciiDoc document in `registry`. Asciidoctor asks for
 * each one when it gets to its line, so the files are read before. `place` puts the
 * notices in the HTML.
 */
function registerIncludes(
  registry: any,
  filePath: string,
  content: string,
  collected: CollectedIncludes,
): { count: IncludeCount; notices: IncludeNotices; place: (html: string) => string } {
  registerDocumentXrefs(registry);
  const count = new IncludeCount(collected);
  const notices = new IncludeNotices([content, ...collected.files.values()]);
  const parts = new Map<string, FileLines>();
  /** The included files, by the number that `withOrigin` writes. */
  const origins: string[] = [];
  const origin = new RegExp(`${notices.word}f(\\d+)z`, "g");
  /** Their lines were read before the first block. */
  const atTheTop: string[] = [];
  /** The line of the include that is being read, in the reader of the document. */
  let current: string | undefined;
  /** The lines of each open include, the last one first: only of those that have
   *  includes, or that can be in the header or in a cell, which has its own reader. */
  const sources = new WeakMap<object, (string[] | undefined)[]>();

  /** The lines of the file at `depth`: how many come before the include, and each
   *  one by its number from the start. */
  const linesAt = (reader: any, depth: number): { before: number; key: string[]; line: (index: number) => string } | undefined => {
    const lines: string[] | undefined = depth === 0 ? reader.sourceLines : sources.get(reader)?.[depth - 1];
    if (!lines) return undefined;
    const left: number = (reader.includeStack[depth]?.[0] ?? reader._lines).length;
    const line = (index: number) => lines[depth === 0 ? index : lines.length - 1 - index] ?? "";
    return { before: lines.length - 1 - left, key: lines, line };
  };

  /** Asciidoctor reads the lines of a block, and then the cells of a table in it. It
   *  does not know any more of which file they are, so the address says it. */
  const withOrigin = (text: string | string[], path: string, open: string): string | string[] => {
    const lines = Array.isArray(text) ? text : text.split("\n");
    const blocks = new Blocks(open);
    const mark = `$&${notices.word}f${origins.push(path) - 1}z`;
    const marked = lines.map((line) => (blocks.inTable(line) ? line.replace(IN_A_CELL, mark) : line));
    return Array.isArray(text) ? marked : marked.join("\n");
  };

  /** What was read of the files that have includes. */
  const read = new WeakMap<string[], { blocks: Blocks; next: number }>();

  /** The block in which the include that is being read is, as `Blocks` has it. */
  const openAt = (reader: any): string => {
    const at = linesAt(reader, reader.includeStack.length);
    if (!at) return "";
    const state = read.get(at.key) ?? { blocks: new Blocks(), next: 0 };
    read.set(at.key, state);
    for (; state.next < at.before; state.next++) state.blocks.inTable(at.line(state.next));
    return state.blocks.open;
  };

  /** The address as it is written: Asciidoctor gives it with the value of its
   *  attributes, and one of them can be a folder of the computer. */
  const written = (doc: any, reader: any): string => {
    const at = reader === doc.reader ? undefined : linesAt(reader, reader.includeStack.length);
    return (addressIn(at ? at.line(at.before) : current) ?? "").replace(origin, "");
  };

  /** What the lines of a file say of the header. Each one is looked at once. */
  const seen = new WeakMap<string[], { comment: string; is: "text" | "title" | null; next: number }>();

  /** Whether the include is in the header, or before it. Asciidoctor also reads the
   *  second line of a document while it looks for the title. */
  const inHeader = (doc: any, reader: any): boolean => {
    if (doc.parentDocument || doc._headerAttributes) return false;
    for (let depth = 0; depth <= reader.includeStack.length; depth++) {
      const at = linesAt(reader, depth);
      if (!at) return false;
      const state = seen.get(at.key) ?? { comment: "", is: null, next: 0 };
      seen.set(at.key, state);
      for (; state.next < at.before && !state.is; state.next++) {
        const line = at.line(state.next);
        if (state.comment) state.comment = line === state.comment ? "" : state.comment;
        else if (/^\/{4,}$/.test(line)) state.comment = line;
        else if (/^[=#]\s+\S/.test(line)) state.is = "title";
        else if (!/^(?:$|\/\/(?!\/)|:[^:\s]|include::|ifn?def::|ifeval::|endif::)/.test(line)) state.is = "text";
      }
      if (state.is) return state.is === "title";
    }
    return true;
  };

  registry.preprocessor(function (this: any) {
    this.process((doc: any, reader: any) => {
      cleaners.set(doc, (line) => line.replace(origin, ""));
      // The document cannot change them, as in the library.
      for (const values of [doc.attributes, doc._attributeOverrides]) Object.assign(values, markedPlaceOf(filePath, notices.word));
      joinFromDocdir(doc.pathResolver, notices.word);
      return reader;
    });
  });

  registry.includeProcessor(function (this: any) {
    // Asciidoctor asks this just before it takes the line away.
    this.handles((doc: any, _target: string) => {
      current = doc.reader._lines.at(-1);
      return true;
    });
    this.process((doc: any, reader: any, marked: string, attributes: Record<string, unknown>) => {
      if (count.stopped) return;
      const pathOf = (path: string) => (path === MAIN ? filePath : path);
      let target = marked.replace(origin, "");
      const source = target === marked ? pathOf(reader.path) : origins[Number(marked.slice(notices.word.length + 1, -target.length - 1))]!;
      // `{docdir}` in the address of an include is the open folder, and here
      // it is the mark: the rest is relative to the folder of the document.
      if (target.startsWith(`${notices.word}/`)) {
        const dir = dirOf(filePath);
        target = `/${dir ? `${dir}/` : ""}${target.slice(notices.word.length + 1)}`;
      } else if (target === notices.word) {
        target = `/${dirOf(filePath)}`;
      }
      const parents = reader.includeStack.map((entry: unknown[]) => pathOf(entry[3] as string));
      let level: number = reader.includeStack.length;
      // A cell of a table can be a document of its own.
      for (let outer = doc.parentDocument; outer; outer = outer.parentDocument) level++;

      const address = written(doc, reader);
      let found = count.find(target, source, parents, level);
      if ("path" in found) {
        const { path, text } = found;
        const lines = selectLines(() => {
          let file = parts.get(path);
          if (!file) parts.set(path, (file = linesOf(text)));
          return file;
        }, attributes);
        if (lines === null ? count.fits(text, path) : count.fits(lines.join("\n"))) {
          const depth = reader.includeStack.length;
          const given = lines === null ? attributes : { ...attributes, "partial-option": "" };
          const shown = lines ?? text;
          const includes = Array.isArray(shown) ? shown.some((line) => line.includes("include::")) : shown.includes("include::");
          const block = includes ? openAt(reader) : "";
          reader.pushInclude(includes ? withOrigin(shown, path, block) : shown, includeName(target), path, 1, given);
          const open = sources.get(reader)?.slice(0, depth) ?? [];
          const kept: string[] | undefined = includes || !doc._headerAttributes || reader !== doc.reader ? reader._lines.slice() : undefined;
          open[depth] = kept;
          if (kept) read.set(kept, { blocks: new Blocks(block), next: 0 });
          sources.set(reader, open);
          return;
        }
        found = { problem: "limit" };
      }

      const { problem } = found;
      if (problem === null) return;
      if (problem !== "limit" && "optional-option" in attributes) return;
      const mark = notices.add({ address, problem, source });
      // In the header a line of text would be the author, and before it, it would
      // take the title away.
      if (inHeader(doc, reader)) atTheTop.push(mark);
      else reader.unshiftLine(notices.asBlock(mark));
    });
  });

  // Where a block can start, the mark is one by itself, and what comes after it is
  // what it was. In the text of another block it is a line of that text.
  registry.blockMacro(function (this: any) {
    this.named(notices.word);
    this.parseContentAs("text");
    this.process((parent: any, target: string, attributes: Record<string, unknown>) => {
      delete attributes.text;
      return this.createParagraph(parent, `${notices.word}${target}z`, attributes);
    });
  });

  registry.treeProcessor(function (this: any) {
    this.process((doc: any) => {
      doc.blocks.unshift(...atTheTop.map((mark) => this.createParagraph(doc, mark, {})));
    });
  });

  const place = (html: string) =>
    unmark(placeNotices(origins.length > 0 ? html.replace(origin, "") : html, notices.word, notices.list, count.stopped), notices.word, dirOf(filePath));
  return { count, notices, place };
}

// ─── Markdown ───────────────────────────────────────────────────────────────

interface MarkdownInclude {
  address: string;
  end: number;
  start: number;
}

/**
 * The `<!-- include: path -->` of a Markdown text: the address is in one line, and
 * the spaces around it can be more than one. It looks at each letter a fixed number
 * of times, also in a text with many starts and no end.
 */
export function findMarkdownIncludes(content: string): MarkdownInclude[] {
  const found: MarkdownInclude[] = [];
  const start = /<!--\s*include:\s*/g;
  let close = -1;
  /** Where the text before `close` ends, and the first break of line after `lineOf`. */
  let textEnd = 0;
  for (let match = start.exec(content); match; match = start.exec(content)) {
    const from = start.lastIndex;
    if (close < from) {
      close = content.indexOf("-->", from);
      if (close < 0) break;
      textEnd = close;
      while (textEnd > from && /\s/.test(content[textEnd - 1]!)) textEnd--;
    }
    // Only a comment.
    if (textEnd <= from) continue;
    const address = content.slice(from, textEnd);
    // The address goes to the end of the line, and here it goes on.
    const lineEnd = address.search(/[\n\r\u2028\u2029]/);
    if (lineEnd >= 0) {
      // No start of this line has its end in it.
      start.lastIndex = from + lineEnd;
      continue;
    }
    found.push({ address, end: close + 3, start: match.index });
    start.lastIndex = close + 3;
  }
  return found;
}

export interface ExpandedMarkdown {
  content: string;
  notices: IncludeNotice[];
  stopped: boolean;
  word: string;
}

/** `content` with the text of its includes. A mark stands for each one that shows
 *  no text, in a comment as the include was: so the blocks around it are the same. */
export function expandMarkdownIncludes(
  content: string,
  filePath: string,
  collected: CollectedIncludes,
): ExpandedMarkdown {
  // The scan of Markdown finds the same ones that are here.
  const count = new IncludeCount({ files: collected.files, final: collected.final || "limit", missing: collected.missing });
  const notices = new IncludeNotices([content, ...collected.files.values()]);
  const parts: string[] = [];
  const known = new Map<string, MarkdownInclude[]>();

  const expand = (text: string, source: string, parents: readonly string[]): void => {
    let includes = known.get(source);
    if (!includes) known.set(source, (includes = findMarkdownIncludes(text)));
    let from = 0;
    for (const { address, end, start } of includes) {
      parts.push(text.slice(from, start));
      from = end;
      if (count.stopped) continue;
      let found = count.find(address, source, parents, parents.length);
      if ("path" in found) {
        if (count.fits(found.text, found.path)) {
          expand(found.text, found.path, [...parents, source]);
          continue;
        }
        found = { problem: "limit" };
      }
      if (found.problem) parts.push(`<!--${notices.add({ address, problem: found.problem, source })}-->`);
    }
    parts.push(text.slice(from));
  };
  expand(content, filePath, []);
  return { content: parts.join(""), notices: notices.list, stopped: count.stopped, word: notices.word };
}
