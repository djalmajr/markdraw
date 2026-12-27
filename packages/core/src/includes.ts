/**
 * The includes of a document: which files it needs, and what of them goes in the
 * place of each one. The app reads the files in the page and converts in a worker
 * (converter.ts, convert-worker.ts); asciidoc.ts and markdown.ts do all in one
 * place. The rules are here, for the four of them.
 */
import "./heading-ids.ts";
import { load, Reader } from "@asciidoctor/core";
import { includeName, preprocessXrefs, restoreXrefNames } from "./asciidoc-names.ts";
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

  /** `parents`: the files in which the include is, the document first. `unknown`:
   *  a part of the address is the name of an attribute that does not exist. */
  find(address: string, source: string, parents: readonly string[], level: number, unknown = false): Found {
    if (++this.#count > MAX_INCLUDES) return this.#stop();
    const path = resolveIncludePath(dirOf(source), address);
    // Before anything that depends on what the disk has.
    if (path === null) return { problem: "outside" };
    if (unknown) return { problem: "missing" };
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
const DIRECTIVE = /^include::([^\s[](?:[^[]*[^\s[])?)\[.*\]$/;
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
const IN_A_CELL = /(?<=[^\p{L}\p{N}\s\\] *|\t|^\\)include::(?=[^\s[])/gmu;

/** Whether a name between braces in the address is of no attribute. */
function hasUnknownAttribute(doc: any, address: string): boolean {
  return (address.match(/\\?\{[^\s{}:]+\}/g) ?? []).some(
    (name) => !name.startsWith("\\") && doc.subAttributes(name, { attributeMissing: "skip" }) === name,
  );
}

/** `preprocessXrefs`, which would also change an address that has a reference in
 *  it: `include::a<<b.adoc>>.adoc[]`. `word`: one that the text does not have. */
function withXrefs(content: string, word: string): string {
  if (!content.includes("include::")) return preprocessXrefs(content);
  const lines = content.split("\n").map((line) => {
    const start = line.lastIndexOf("include::") + "include::".length;
    const end = line.indexOf("[", start);
    if (start < "include::".length || end < 0) return line;
    // In the text of a paragraph it is no directive. A tab can be between two cells.
    if (/[\p{L}\p{N}] *$/u.test(line.slice(Math.max(0, start - 20), start - "include::".length))) return line;
    const address = line.slice(start, end).replace(/<|xref(?=:)/g, `$&${word}`);
    return `${line.slice(0, start)}${address}${line.slice(end)}`;
  });
  return preprocessXrefs(lines.join("\n")).replaceAll(word, "");
}

// A table with `:` between its cells would break the mark that is a macro, so there it
// is a word. The lines of a table come from here, in every place where one can be.
const readLinesUntil = (Reader.prototype as any).readLinesUntil;
(Reader.prototype as any).readLinesUntil = async function (this: any, options: any, filter: any) {
  const lines: string[] = await readLinesUntil.call(this, options, filter);
  if (options?.context !== "table") return lines;
  return lines.map((line) => asWord(line, Boolean(options.terminator?.startsWith(":"))));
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
  const doc: any = await load(withXrefs(content, notices.word), {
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
  return { html: place(restoreXrefNames(await doc.convert())) };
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
  /** The lines of each open include, the last one first: only of those that can be
   *  in the header, or in a cell of a table, which has a reader of its own. */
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
  const withOrigin = (text: string | string[], path: string): string | string[] => {
    const lines = Array.isArray(text) ? text : [text];
    if (!lines.some((line) => line.search(IN_A_CELL) >= 0)) return text;
    const number = origins.push(path) - 1;
    const marked = lines.map((line) => line.replace(IN_A_CELL, `$&${notices.word}f${number}z`));
    return Array.isArray(text) ? marked : marked[0]!;
  };

  /** The address as it is written: Asciidoctor gives it with the value of its
   *  attributes, and one of them can be a folder of the computer. */
  const written = (doc: any, reader: any, target: string): string | undefined => {
    const at = reader === doc.reader ? undefined : linesAt(reader, reader.includeStack.length);
    const address = addressIn(at ? at.line(at.before) : current)?.replace(origin, "");
    // Without an attribute the two are the same, or it is the line of another one.
    return address?.includes("{") || address === target ? address : undefined;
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

  registry.includeProcessor(function (this: any) {
    // Asciidoctor asks this just before it takes the line away.
    this.handles((doc: any, _target: string) => {
      current = doc.reader._lines.at(-1);
      return true;
    });
    this.process((doc: any, reader: any, marked: string, attributes: Record<string, unknown>) => {
      if (count.stopped) return;
      const pathOf = (path: string) => (path === MAIN ? filePath : path);
      const target = marked.replace(origin, "");
      const source = target === marked ? pathOf(reader.path) : origins[Number(marked.slice(notices.word.length + 1, -target.length - 1))]!;
      const parents = reader.includeStack.map((entry: unknown[]) => pathOf(entry[3] as string));
      let level: number = reader.includeStack.length;
      // A cell of a table can be a document of its own.
      for (let outer = doc.parentDocument; outer; outer = outer.parentDocument) level++;

      const address = written(doc, reader, target);
      let found = count.find(target, source, parents, level, address !== undefined && hasUnknownAttribute(doc, address));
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
          reader.pushInclude(withOrigin(lines ?? text, path), includeName(target), path, 1, given);
          const open = sources.get(reader)?.slice(0, depth) ?? [];
          open[depth] = !doc._headerAttributes || reader !== doc.reader ? reader._lines.slice() : undefined;
          sources.set(reader, open);
          return;
        }
        found = { problem: "limit" };
      }

      const { problem } = found;
      if (problem === null) return;
      if (problem !== "limit" && "optional-option" in attributes) return;
      const mark = notices.add({ address: address ?? "", problem, source });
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
    placeNotices(origins.length > 0 ? html.replace(origin, "") : html, notices.word, notices.list, count.stopped);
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
