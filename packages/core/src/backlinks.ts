/**
 * Backlink extraction & index — pure parsing, no I/O. The host walks
 * `flattenWorkspace`, reads each file, and feeds what `extractLinks` and
 * `extractIncludes` find in it into `buildBacklinkIndex`. The resulting Map answers "which files
 * link to X?" in O(1). A file is its open folder and its path in there: two
 * open folders can have the same path.
 *
 * Recognized link shapes:
 *   - markdown links: `[label](target.md)` or `[label](target.md#fragment)`
 *   - asciidoc xref:  `xref:target.adoc[...]`
 *   - asciidoc include: `include::target.adoc[]`
 *
 * Targets are normalized to the workspace path system (`/`-separated,
 * relative to the workspace root). Web URLs and protocol-prefixed
 * schemes (mailto:, tel:, javascript:, …) are dropped — they can't
 * be indexed.
 */

import { extractFrontmatter } from "./frontmatter.ts";
import { dirOf, resolveIncludePath } from "./include-path.ts";
import { findMarkdownIncludes } from "./includes.ts";
import { scanAdocIncludes } from "./include-scan.ts";
import type { QualifiedPath } from "./types.ts";
import { isMdFile } from "./utils.ts";

const MARKDOWN_LINK = /\[[^\]]+\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const ASCIIDOC_XREF = /xref:([^[\s]+)\[/g;

/** Strip a `#fragment` suffix and reject obvious non-document targets. */
function normalizeTarget(raw: string, sourceFilePath: string): string | null {
  // Drop a fragment if present — backlinks key on file path only.
  const hashIdx = raw.indexOf("#");
  let target = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
  if (!target) return null;

  // Reject anything that looks like a URL or protocol-prefixed link.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) return null;
  // mailto:, tel:, ftp: — short protocol prefixes too.
  if (/^[a-z][a-z0-9+.-]*:/i.test(target) && !target.includes("/")) return null;

  // Resolve relative segments (`..`, `.`) against the source file's
  // directory. Without this the index would store raw strings that
  // never match the canonical workspace paths.
  const sourceDir = sourceFilePath.includes("/")
    ? sourceFilePath.slice(0, sourceFilePath.lastIndexOf("/"))
    : "";
  if (target.startsWith("/")) {
    return target.replace(/^\/+/, "");
  }
  const dirParts = sourceDir ? sourceDir.split("/") : [];
  for (const part of target.split("/")) {
    if (part === "" || part === ".") continue;
    // One that climbs out of the folder stays: another open folder can have it.
    if (part === ".." && dirParts.length > 0 && dirParts.at(-1) !== "..") {
      dirParts.pop();
      continue;
    }
    dirParts.push(part);
  }
  target = dirParts.join("/");
  return target || null;
}

/** Parse `content` for outbound document links, the ones that a click follows.
 *  Returns an array of workspace-relative paths (no fragments, no URLs, deduped).
 *  One that leaves the folder starts with `../`. */
export function extractLinks(content: string, sourceFilePath: string): string[] {
  const targets = new Set<string>();
  for (const re of [MARKDOWN_LINK, ASCIIDOC_XREF]) {
    for (const [, target] of content.matchAll(re)) {
      const normalized = normalizeTarget(target!, sourceFilePath);
      if (normalized && normalized !== sourceFilePath) targets.add(normalized);
    }
  }
  return Array.from(targets);
}

/** The files whose text `content` includes, as the preview reads them: only from
 *  its own folder. An include that leaves the folder shows no file.
 *  Markdown has only `<!-- include: path -->`; an `include::` in a `.md`
 *  is no reference. AsciiDoc uses the preview's own scanner. */
export function extractIncludes(content: string, sourceFilePath: string): string[] {
  // The front matter is taken out first, as the converter does.
  const { body } = extractFrontmatter(content);
  const raw = isMdFile(sourceFilePath)
    ? findMarkdownIncludes(body).map(({ address }) => address)
    : scanAdocIncludes(body, sourceFilePath);
  const targets = new Set<string>();
  for (const target of raw) {
    const path = resolveIncludePath(dirOf(sourceFilePath), target);
    if (path && path !== sourceFilePath && normalizeTarget(target, sourceFilePath)) targets.add(path);
  }
  return Array.from(targets);
}

/** A file, and what `extractLinks` and `extractIncludes` found in it. */
export interface LinkSource extends QualifiedPath {
  /** Always of the folder of the file. */
  includes?: readonly string[];
  links: readonly string[];
}

/** target → the files that link to it, in the order they were given. */
export type BacklinkIndex = Map<string, QualifiedPath[]>;

const keyOf = ({ rootId, path }: QualifiedPath) => `${rootId}\0${path}`;

/** `resolve` tells which file a link of `source` leads to, or null for none. */
export function buildBacklinkIndex(
  files: readonly LinkSource[],
  resolve: (link: string, source: QualifiedPath) => QualifiedPath | null = (path, { rootId }) => ({ path, rootId }),
): BacklinkIndex {
  const index: BacklinkIndex = new Map();
  for (const { includes = [], links, path, rootId } of files) {
    const source = { path, rootId };
    // Two links can lead to one file, each written in its own way.
    const targets = new Set(includes.map((include) => keyOf({ path: include, rootId })));
    for (const link of links) {
      const target = resolve(link, source);
      if (target) targets.add(keyOf(target));
    }
    targets.delete(keyOf(source)); // self-link guard
    for (const target of targets) {
      const sources = index.get(target);
      if (sources) sources.push(source);
      else index.set(target, [source]);
    }
  }
  return index;
}

export function findBacklinks(
  target: QualifiedPath,
  index: BacklinkIndex,
): QualifiedPath[] {
  return index.get(keyOf(target)) ?? [];
}
