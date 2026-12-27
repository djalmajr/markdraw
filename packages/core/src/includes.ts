/**
 * The includes of a document: which files it needs, and what of them goes in the
 * place of each one. The app reads the files in the page and converts in a worker
 * (converter.ts, convert-worker.ts); asciidoc.ts and markdown.ts do all in one
 * place. The rules are here, for the four of them.
 */
import "./heading-ids.ts";
import { includeName } from "./asciidoc-names.ts";
import { type IncludeNotice, IncludeNotices, placeNotices } from "./include-notice.ts";
import { dirOf, resolveIncludePath } from "./include-path.ts";
import { selectLines } from "./include-select.ts";

/** The default of Asciidoctor (`max-include-depth`). */
export const MAX_INCLUDE_LEVELS = 64;
/** In a document, the ones that fail too. */
export const MAX_INCLUDES = 5000;
/** The text of all of them, in bytes of UTF-8. */
export const MAX_INCLUDED_BYTES = 10 * 1024 * 1024;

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
  /** The ones that were asked for and have no text. */
  missing: ReadonlySet<string>;
  /** The document has more than the limits: not all its files were read. */
  incomplete: boolean;
}

/**
 * The files that `content` includes, and those that they include. `scan` finds the
 * addresses in a text. Each layer of nested files is one call of `readFiles`; the
 * order and the rules are told in `collectIncludes` (asciidoc.ts).
 */
export async function readIncludes(
  scan: (content: string) => string[],
  content: string,
  baseDirPath: string,
  readFile: (path: string) => Promise<string | null>,
  visited = new Set<string>(),
  readFiles?: ReadFiles,
): Promise<CollectedIncludes> {
  const files = new Map<string, string>();
  const missing = new Set<string>();
  let layer: { content: string; dir: string }[] = [{ content, dir: baseDirPath }];
  let asked = 0;
  let bytes = 0;

  for (let level = 0; layer.length > 0; level++) {
    const wanted: string[] = [];
    let more = false;
    for (const { content: source, dir } of layer) {
      for (const target of scan(source)) {
        const resolved = resolveIncludePath(dir, target);
        if (resolved === null || visited.has(resolved)) continue;
        if (level >= MAX_INCLUDE_LEVELS || asked >= MAX_INCLUDES || bytes > MAX_INCLUDED_BYTES) {
          more = true;
          break;
        }
        visited.add(resolved);
        wanted.push(resolved);
        asked++;
      }
      if (more) break;
    }

    const loaded = readFiles && wanted.length > 0 ? await readFiles(wanted) : undefined;
    layer = [];
    for (const path of wanted) {
      const text = loaded ? loaded.get(path) : await readFile(path);
      if (text === null || text === undefined) {
        missing.add(path);
        continue;
      }
      files.set(path, text);
      bytes += byteLength(text, MAX_INCLUDED_BYTES);
      layer.push({ content: text, dir: dirOf(path) });
    }
    if (more) return { files, incomplete: true, missing };
  }
  return { files, incomplete: false, missing };
}

/** What the text of an include is, or why there is none. */
type Found = { path: string; text: string } | { problem: IncludeNotice["problem"] };

/** Counts the includes of one document against the limits. */
class IncludeCount {
  /** Over a limit of the whole document: nothing more is included. */
  stopped = false;
  #bytes = 0;
  #count = 0;
  readonly #sizes = new Map<string, number>();

  constructor(readonly collected: CollectedIncludes) {}

  /** `parents`: the files in which the include is, the document first. */
  find(address: string, source: string, parents: readonly string[], level: number): Found {
    if (++this.#count > MAX_INCLUDES) return this.#stop();
    const path = resolveIncludePath(dirOf(source), address);
    // Before anything that depends on what the disk has.
    if (path === null) return { problem: "outside" };
    if (path && (path === source || parents.includes(path))) return { problem: "itself" };
    if (level >= MAX_INCLUDE_LEVELS) return { problem: "limit" };
    const { files, incomplete, missing } = this.collected;
    const text = files.get(path);
    if (text !== undefined) return { path, text };
    return incomplete && !missing.has(path) ? this.#stop() : { problem: "missing" };
  }

  /** False when the text does not fit in what is left. `path`: for a whole file. */
  fits(text: string, path?: string): boolean {
    let size = path === undefined ? undefined : this.#sizes.get(path);
    if (size === undefined) {
      size = byteLength(text, MAX_INCLUDED_BYTES);
      if (path !== undefined) this.#sizes.set(path, size);
    }
    if (this.#bytes + size > MAX_INCLUDED_BYTES) {
      this.#stop();
      return false;
    }
    this.#bytes += size;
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

/**
 * Puts the includes of one AsciiDoc document in `registry`. Asciidoctor asks for
 * each one when it gets to its line, so the files are read before. The returned
 * function puts the notices in the HTML.
 */
export function registerIncludes(
  registry: any,
  filePath: string,
  content: string,
  collected: CollectedIncludes,
): (html: string) => string {
  const count = new IncludeCount(collected);
  const notices = new IncludeNotices([content, ...collected.files.values()]);
  /** Their lines were read before the first block. */
  const atTheTop: string[] = [];
  /** The lines of each open include, the last one first: only of those with an
   *  attribute in an address, or that can be in the header. */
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

  /** The address as it is written: Asciidoctor gives it with the value of its
   *  attributes, and one of them can be a folder of the computer. */
  const written = (reader: any, target: string): string => {
    const at = linesAt(reader, reader.includeStack.length);
    return /^include::([^[]+)\[/.exec(at?.line(at.before) ?? "")?.[1] ?? target;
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
    this.handles(() => true);
    this.process((doc: any, reader: any, target: string, attributes: Record<string, unknown>) => {
      if (count.stopped) return;
      const pathOf = (path: string) => (path === MAIN ? filePath : path);
      const source = pathOf(reader.path);
      const parents = reader.includeStack.map((entry: unknown[]) => pathOf(entry[3] as string));
      let level: number = reader.includeStack.length;
      // A cell of a table can be a document of its own.
      for (let outer = doc.parentDocument; outer; outer = outer.parentDocument) level++;

      let found = count.find(target, source, parents, level);
      if ("path" in found) {
        const { path, text } = found;
        const lines = selectLines(text, attributes);
        if (lines === null ? count.fits(text, path) : count.fits(lines.join("\n"))) {
          const depth = reader.includeStack.length;
          const given = lines === null ? attributes : { ...attributes, "partial-option": "" };
          reader.pushInclude(lines ?? text, includeName(target), path, 1, given);
          const open = sources.get(reader)?.slice(0, depth) ?? [];
          const needed = !doc._headerAttributes || /^include::[^[\n]*\{/m.test(text);
          open[depth] = needed ? reader._lines.slice() : undefined;
          sources.set(reader, open);
          return;
        }
        found = { problem: "limit" };
      }

      const { problem } = found;
      if (problem !== "limit" && "optional-option" in attributes) return;
      const mark = notices.add({ address: written(reader, target), problem, source });
      // In the header a line of text would be the author, and before it, it would
      // take the title away.
      if (inHeader(doc, reader)) atTheTop.push(mark);
      else reader.unshiftLine(mark);
    });
  });

  registry.treeProcessor(function (this: any) {
    this.process((doc: any) => {
      doc.blocks.unshift(...atTheTop.map((mark) => this.createParagraph(doc, mark, {})));
    });
  });

  return (html) => placeNotices(html, notices.word, notices.list, count.stopped);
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
  const count = new IncludeCount(collected);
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
      parts.push(`<!--${notices.add({ address, problem: found.problem, source })}-->`);
    }
    parts.push(text.slice(from));
  };
  expand(content, filePath, []);
  return { content: parts.join(""), notices: notices.list, stopped: count.stopped, word: notices.word };
}
