// AsciiDoc conversion with include:: support via File System Access API
//
// Asciidoctor.js 4 dropped the `Asciidoctor()` processor factory and the Opal
// runtime: the public API is a set of module-level named exports (`convert`,
// `load`, `Extensions`, `Registry`, …) and `convert` is async. The extension
// registry and its DSL (block/includeProcessor with `named`/`onContext`/
// `process`) are unchanged.
import { convert, Extensions } from "@asciidoctor/core";
import { preprocessXrefs, restoreXrefNames } from "./asciidoc-names.ts";
import { extractFrontmatter, type Frontmatter } from "./frontmatter.ts";
import { dirOf, resolveIncludePaths } from "./include-path.ts";
import { readIncludes, registerIncludes, type ReadFiles } from "./includes.ts";

export type { ReadFiles };

export interface ConvertResult {
  html: string;
  frontmatter: Frontmatter | null;
}

/**
 * Scan raw AsciiDoc text for include:: targets, at the start of a line or of a
 * cell of a table: the first line of a cell with AsciiDoc can be an include.
 * Returns a list of relative paths referenced by include directives.
 */
export function scanIncludes(content: string): string[] {
  const targets: string[] = [];
  const directive = /(?:^|[|!][ \t]*)include::/gm;
  for (let match = directive.exec(content); match; match = directive.exec(content)) {
    const start = directive.lastIndex;
    // The address and its `[` are in one line. No later directive of a line
    // without one has it.
    const rest = /[[\r\n]/g;
    rest.lastIndex = start;
    const end = rest.exec(content);
    if (!end) break;
    if (end[0] === "[" && end.index > start) targets.push(content.slice(start, end.index));
    directive.lastIndex = end.index;
  }
  return targets;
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
  const { files } = await readIncludes(scanIncludes, content, baseDirPath, readFile, visited, readFiles);
  return new Map(files);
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
 * The files are read before the conversion: Asciidoctor has only their text, and
 * `registerIncludes` tells it what goes in the place of each include.
 */
export async function convertAdoc(opts: ConvertOptions): Promise<ConvertResult> {
  const { filePath, fileContent, readFile, readFiles } = opts;

  // Strip YAML frontmatter (if any) before any other processing
  const { frontmatter, body } = extractFrontmatter(fileContent);

  // Determine the base directory of the current file
  const baseDirPath = dirOf(filePath);

  const includes = await readIncludes(scanIncludes, body, baseDirPath, readFile, new Set(), readFiles);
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

  const placeNotices = registerIncludes(registry, filePath, body, includes);

  // Pre-process inter-document xrefs into proper HTML links
  const processedContent = preprocessXrefs(body);

  const html = (await convert(processedContent, {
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
  })) as string;

  return { html: placeNotices(restoreXrefNames(html)), frontmatter };
}

/**
 * Get all include paths that a file depends on (for watch purposes). The ones
 * that leave the open folder are left out.
 */
export function getIncludePaths(
  content: string,
  baseDirPath: string,
): string[] {
  return resolveIncludePaths(baseDirPath, scanIncludes(content));
}
