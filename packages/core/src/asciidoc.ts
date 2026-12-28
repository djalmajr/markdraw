// AsciiDoc conversion with include:: support via File System Access API
//
// Asciidoctor.js 4 dropped the `Asciidoctor()` processor factory and the Opal
// runtime: the public API is a set of module-level named exports (`convert`,
// `load`, `Extensions`, `Registry`, …) and `convert` is async. The extension
// registry and its DSL (block/includeProcessor with `named`/`onContext`/
// `process`) are unchanged.
import { Extensions } from "@asciidoctor/core";
import { extractFrontmatter, type Frontmatter } from "./frontmatter.ts";
import { dirOf, resolveIncludePaths } from "./include-path.ts";
import { convertInRounds, convertWithIncludes, IncludeFiles, type ReadFiles } from "./includes.ts";

export type { ReadFiles };

export interface ConvertResult {
  html: string;
  frontmatter: Frontmatter | null;
}

/**
 * Scan raw AsciiDoc text for include:: targets, at the start of a line or of a
 * cell of a table: the first line of a cell with AsciiDoc can be an include.
 * Returns a list of relative paths referenced by include directives.
 *
 * It is a guess, for a fast first read: what it does not find, Asciidoctor asks for
 * (includes.ts). So one with an attribute in its address is not here, as only
 * Asciidoctor knows the value, and one in a block of comments is not either.
 */
export function scanIncludes(content: string): string[] {
  const targets: string[] = [];
  const comments = commentBlocks(content);
  let comment = 0;
  const directive = /(?:^\ufeff?|[|!][ \t]*)include::/gm;
  for (let match = directive.exec(content); match; match = directive.exec(content)) {
    const start = directive.lastIndex;
    while (comment < comments.length && comments[comment]!.end < start) comment++;
    if (comment < comments.length && comments[comment]!.start < start) {
      directive.lastIndex = comments[comment]!.end;
      continue;
    }
    // The address and its `[` are in one line. No later directive of a line
    // without one has it.
    const rest = /[[\r\n]/g;
    rest.lastIndex = start;
    const end = rest.exec(content);
    if (!end) break;
    if (end[0] === "[" && end.index > start) {
      const target = content.slice(start, end.index);
      if (!target.includes("{")) targets.push(target);
    }
    directive.lastIndex = end.index;
  }
  return targets;
}

/** The blocks between two equal lines of `////`, in their order. */
function commentBlocks(content: string): { end: number; start: number }[] {
  const lines = Array.from(content.matchAll(/^\/{4,}(?=[ \t]*$)/gm), ({ 0: line, index }) => ({ index, length: line.length }));
  const closes = new Map<number, number>();
  /** For each line, the next one that is equal. */
  const next = new Array<number | undefined>(lines.length);
  for (let i = lines.length - 1; i >= 0; i--) {
    next[i] = closes.get(lines[i]!.length);
    closes.set(lines[i]!.length, i);
  }
  const blocks: { end: number; start: number }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const close = next[i];
    if (close === undefined) continue;
    blocks.push({ end: lines[close]!.index, start: lines[i]!.index });
    i = close;
  }
  return blocks;
}

/**
 * Collect all includes (including nested) from content, layer by layer.
 * Returns a Map of resolvedPath -> content.
 *
 * Layer 0 is the includes of `content`; layer N+1 is the includes found in the
 * files layer N returned. With `readFiles` each layer is one batched read
 * (a document with 10 direct and 10 nested includes costs 2 reads instead of
 * 11); without it the files of a layer are read one by one with `readFile`.
 * Same rules as the former depth-first walk: `visited` is marked when a path
 * is first seen (cycles and repeats are read once), an unreadable file is not
 * expanded, and every target resolves against the directory of the file that
 * names it. A target that leaves the open folder is not asked for. Over the limits
 * of `includes.ts` it asks for nothing more.
 */
export async function collectIncludes(
  content: string,
  baseDirPath: string,
  readFile: (path: string) => Promise<string | null>,
  visited = new Set<string>(),
  readFiles?: ReadFiles,
): Promise<Map<string, string>> {
  const includes = new IncludeFiles(scanIncludes, readFile, readFiles, visited);
  await includes.readFrom(content, baseDirPath);
  return includes.files;
}

export interface ConvertOptions {
  filePath: string;
  fileContent: string;
  readFile: (path: string) => Promise<string | null>;
  /** Optional batched reader: nested includes are collected one layer per call. */
  readFiles?: ReadFiles;
}

/**
 * Convert AsciiDoc to HTML with full include:: support.
 *
 * The files are read before the conversion: Asciidoctor has only their text. When it
 * asks for another one, that one is read and the document is converted again.
 */
export async function convertAdoc(opts: ConvertOptions): Promise<ConvertResult> {
  const { filePath, fileContent, readFile, readFiles } = opts;

  // Strip YAML frontmatter (if any) before any other processing
  const { frontmatter, body } = extractFrontmatter(fileContent);

  // Determine the base directory of the current file
  const baseDirPath = dirOf(filePath);

  const includes = new IncludeFiles(scanIncludes, readFile, readFiles);
  await includes.readFrom(body, baseDirPath);
  const { html } = await convertInRounds(includes, () => convertWithIncludes(createRegistry(), filePath, body, includes));

  return { html, frontmatter };
}

/** The blocks of diagrams. Each conversion has its own registry. */
function createRegistry(): any {
  const registry = Extensions.create();

  // Register mermaid block processor: [mermaid] blocks become <div class="mermaid">
  // 1. Convert <br/> variants to newlines (used for multi-line labels in sequence diagrams)
  // 2. HTML-escape the result so tags don't become DOM elements (textContent stays clean)
  registry.block(function (this: any) {
    const self = this;
    self.named("mermaid");
    self.onContext(["listing", "literal", "open"]);
    self.process(function (_parent: any, reader: any) {
      const source = reader.getLines().join("\n")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
      return self.createPassBlock(
        _parent,
        `<div class="mermaid">${source}</div>`,
        {},
      );
    });
  });

  // Kroki diagram blocks (plantuml, graphviz, ditaa, etc.)
  const krokiTypes = ["plantuml", "graphviz", "ditaa", "c4plantuml", "nomnoml", "svgbob", "blockdiag", "nwdiag", "packetdiag", "rackdiag", "seqdiag", "erd", "excalidraw", "vega", "vegalite", "wavedrom"];
  for (const type of krokiTypes) {
    registry.block(function (this: any) {
      const self = this;
      self.named(type);
      self.onContext(["listing", "literal", "open"]);
      self.process(function (_parent: any, reader: any) {
        const source = reader.getLines().join("\n");
        const escaped = source
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;");
        return self.createPassBlock(
          _parent,
          `<div class="kroki" data-type="${type}">${escaped}</div>`,
          {},
        );
      });
    });
  }

  return registry;
}

/**
 * Get the include paths that the text of a file names (for watch purposes). The
 * ones that leave the open folder are left out. The files that only a conversion
 * finds, as with an attribute in the address, are the ones that it asked for.
 */
export function getIncludePaths(
  content: string,
  baseDirPath: string,
): string[] {
  return resolveIncludePaths(baseDirPath, scanIncludes(content));
}
