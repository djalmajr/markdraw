// The table of contents of a Markdown document, for the two converters
// (`markdown.ts` and `convert-worker.ts`).

import type { Token } from "markdown-it";
import { escapeHtml } from "./utils.ts";

interface TocEntry {
  id: string;
  text: string;
  level: number;
}

/**
 * Build a TOC HTML string that matches the structure AsciiDoc's #toc produces,
 * so the same CSS and scroll-tracking logic works for both formats.
 */
function buildTocHtml(entries: TocEntry[]): string {
  if (entries.length === 0) return "";

  let html = '<div id="toc" class="toc">\n<div id="toctitle" class="title">Table of Contents</div>\n';

  // Build nested list based on heading levels
  const minLevel = Math.min(...entries.map((e) => e.level));

  // Normalize levels so they start at 0
  const normalized = entries.map((e) => ({
    ...e,
    depth: e.level - minLevel,
  }));

  let currentDepth = 0;
  html += "<ul>\n";

  for (let i = 0; i < normalized.length; i++) {
    const entry = normalized[i]!;
    const nextDepth = normalized[i + 1]?.depth ?? 0;

    // Close levels when going shallower
    while (currentDepth > entry.depth) {
      html += "</ul></li>\n";
      currentDepth--;
    }

    // Open the <li> with the link
    html += `<li><a href="#${entry.id}">${escapeHtml(entry.text)}</a>`;

    if (nextDepth > entry.depth) {
      // Next item is deeper — keep <li> open and start child <ul>
      html += "\n<ul>\n";
      currentDepth = entry.depth + 1;
    } else {
      html += "</li>\n";
    }
  }

  // Close remaining open levels
  while (currentDepth > 0) {
    html += "</ul></li>\n";
    currentDepth--;
  }

  html += "</ul>\n</div>\n";
  return html;
}

/** The words that a title shows: not the marks of its source, nor a footnote. */
function titleWords(title: Token): string {
  return (title.children ?? []).map((token) => {
    switch (token.type) {
      case "image":
        return titleWords(token);
      case "code_inline":
      case "emoji":
      case "math_inline":
      case "text":
        return token.content;
      case "hardbreak":
      case "softbreak":
        return " ";
      case "html_inline":
        return /^<br\b/i.test(token.content) ? " " : "";
      default:
        return "";
    }
  }).join("");
}

export function tocOf(tokens: Token[]): string {
  const entries: TocEntry[] = [];
  for (const [i, token] of tokens.entries()) {
    const title = tokens[i + 1];
    if (token.type !== "heading_open" || title?.type !== "inline") continue;
    // The id that the title has: two titles with the same words have not the same.
    entries.push({ id: String(token.attrGet("id") ?? ""), text: titleWords(title), level: Number(token.tag.slice(1)) });
  }
  return buildTocHtml(entries);
}
