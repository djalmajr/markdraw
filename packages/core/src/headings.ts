/**
 * Heading extraction for the Go-to-Symbol palette. Pure parsing, no DOM.
 *
 * Markdown: ATX (`# Title`) and Setext (`Title\n===`) — the two CommonMark
 * heading shapes our renderer already supports. We do NOT use markdown-it
 * tokens here because Symbol jumps need to work without paying a full
 * render — the palette opens fast and we extract straight from the source.
 *
 * AsciiDoc: `= Title`, `== Subsection`, `=== …` — the level is the count
 * of `=` signs. The block title attribute (`.Title` on a non-section
 * block) is intentionally NOT extracted — it's not navigable.
 *
 * Front matter gives no heading in either format: `extractFrontmatter`, the
 * parser the preview uses, decides what is front matter.
 */

import { extractFrontmatter } from "./frontmatter.ts";
import { isAdocFile, isMdFile } from "./utils.ts";

export interface Heading {
  /** 1 (top) through 6. AsciiDoc supports 1-5 in practice; we cap at 6. */
  level: number;
  /** Heading text, with surrounding whitespace and leading anchor markers
   *  trimmed. NOT slugified. */
  text: string;
  /** 0-indexed line number in the source content. The CodeMirror jump
   *  uses this directly as the line index. */
  line: number;
}

/**
 * Lines starting with up to three spaces of indent count as ATX headings
 * — CommonMark §4.2. Four+ spaces would be code blocks. The trailing
 * `#`s are optional; `stripClosingHashes` removes them, because a lazy group
 * here takes quadratic time on a long run of spaces.
 */
const ATX_HEADING = /^ {0,3}(#{1,6})\s+(\S.*)$/;

/** Asciidoc section title: `=` to `=====`, then a space, then text. */
const ADOC_HEADING = /^(={1,6})\s+(\S.*)$/;

/** Setext H1 (`=== under it`) requires the *next* line to be all `=`. H2 uses `-`. */
const SETEXT_UNDERLINE_H1 = /^=+\s*$/;
const SETEXT_UNDERLINE_H2 = /^-+\s*$/;

/** Removes the optional closing `#`s of an ATX heading (`Title ##`). They only
 *  count as a closing sequence after whitespace: `C#` stays `C#`. */
function stripClosingHashes(raw: string): string {
  const text = raw.trimEnd();
  let end = text.length;
  while (end > 0 && text[end - 1] === "#") end -= 1;
  const closes = end > 0 && end < text.length && /\s/.test(text[end - 1]!);
  return (closes ? text.slice(0, end) : text).trim();
}

/** The lines the preview renders (front matter removed), without the `\r` of a
 *  Windows line end, and the source line of the first one, so headings keep
 *  their position in the whole file. */
function linesAfterFrontmatter(content: string): { lines: string[]; firstLine: number } {
  const { body } = extractFrontmatter(content);
  const removed = content.slice(0, content.length - body.length);
  const lines = body.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  return { lines, firstLine: removed.split("\n").length - 1 };
}

/**
 * Extracts headings from the given source. Returns them in the order they
 * appear in the document. Caller is responsible for picking the parser
 * by filename — `extractHeadings` dispatches to the right one.
 *
 * Mutation-survival contracts (locked in by `headings.test.ts`):
 *   - Inverting Setext detection (treating `===` as the heading itself)
 *     fails the "setext H1 line is the title line, not the underline".
 *   - Treating ATX without space (`#title`) as a heading fails the
 *     "ATX requires a space" guard.
 *   - Counting `==` in Asciidoc as level 1 (off-by-one) fails the
 *     "asciidoc heading level equals number of equals signs".
 */
export function extractHeadings(filename: string, content: string): Heading[] {
  if (isAdocFile(filename)) return extractAsciidocHeadings(content);
  if (isMdFile(filename)) return extractMarkdownHeadings(content);
  return [];
}

export function extractMarkdownHeadings(content: string): Heading[] {
  const { lines, firstLine } = linesAfterFrontmatter(content);
  const out: Heading[] = [];
  let inFence = false;
  let fenceMarker = "";

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trimStart();

    // Track ``` / ~~~ fenced code blocks so we don't pick `#` lines from inside them.
    if (!inFence) {
      const fenceMatch = trimmed.match(/^(```+|~~~+)/);
      if (fenceMatch && line.match(/^ {0,3}/)?.[0]?.length !== undefined) {
        inFence = true;
        fenceMarker = fenceMatch[1]!;
        continue;
      }
    } else {
      if (trimmed.startsWith(fenceMarker)) {
        inFence = false;
        fenceMarker = "";
      }
      continue;
    }

    const atx = line.match(ATX_HEADING);
    if (atx) {
      out.push({ level: atx[1]!.length, text: stripClosingHashes(atx[2]!), line: firstLine + i });
      continue;
    }

    // Setext: the CURRENT non-empty line is the title; the NEXT line is
    // the underline. Skip if the title is empty, is an ATX mark, or starts with `>`/list
    // marker (those preempt setext per CommonMark).
    const next = lines[i + 1] ?? "";
    if (line.trim().length > 0 && !line.match(/^ {0,3}([>*+\-]|#{1,6}(\s|$))/) && next.length > 0) {
      if (next.match(SETEXT_UNDERLINE_H1)) {
        out.push({ level: 1, text: line.trim(), line: firstLine + i });
      } else if (next.match(SETEXT_UNDERLINE_H2)) {
        out.push({ level: 2, text: line.trim(), line: firstLine + i });
      }
    }
  }

  return out;
}

export function extractAsciidocHeadings(content: string): Heading[] {
  const { lines, firstLine } = linesAfterFrontmatter(content);
  const out: Heading[] = [];
  let inListing = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";

    // ----, ====, **** are listing/example/sidebar block delimiters in
    // Asciidoc. Inside them we skip all parsing to avoid eating literal
    // content as section titles.
    if (line.match(/^----+\s*$/) || line.match(/^\*{4,}\s*$/)) {
      inListing = !inListing;
      continue;
    }
    if (inListing) continue;

    const match = line.match(ADOC_HEADING);
    if (match) {
      const level = match[1]!.length;
      out.push({ level, text: match[2]!.trim(), line: firstLine + i });
    }
  }

  return out;
}
