/**
 * What is on the screen in the place of an include that shows no text.
 *
 * The address is text of a document of another person. So no converter reads it:
 * the converter gets one mark, a word of letters and digits, and the HTML that it
 * makes gets the notice in the place of the mark.
 *
 * The notice is an empty element. The Preview writes the words, in the language
 * of the app (packages/ui/src/lib/include-notice.ts). So a change of language
 * needs no new conversion, and the words are not text of the document.
 */
import { escapeHtml } from "./utils.ts";

/** `limit`: the document has too many includes, or too much text in them. */
export type IncludeProblem = "missing" | "outside" | "itself" | "limit";

/** Of an include that shows no text. It goes to the worker. */
export interface IncludeNotice {
  /** As it is written in the document. */
  address: string;
  problem: IncludeProblem;
  /** The file in which it is written. */
  source: string;
}

const MAX_ADDRESS = 300;
/** They break the line, or change the order in which the rest is read. */
const UNSEEN = /[\p{Cc}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu;

function noticeHtml({ address, problem }: IncludeNotice): string {
  const start = address.slice(0, MAX_ADDRESS * 2);
  const letters = Array.from(start);
  const short = letters.length > MAX_ADDRESS || start.length < address.length ? `${letters.slice(0, MAX_ADDRESS).join("")}…` : address;
  const text = escapeHtml(short.replace(UNSEEN, "\ufffd"));
  return `<span class="held-address include-notice include-${problem}" title="${text}"></span>`;
}

/** The marks of one document, and what each one stands for. */
export class IncludeNotices {
  readonly list: IncludeNotice[] = [];
  /** A word that no text of the document has. */
  readonly word: string;

  constructor(texts: Iterable<string>) {
    const all = [...texts];
    let n = 0;
    while (all.some((text) => text.includes(`includenotice${n}x`))) n++;
    this.word = `includenotice${n}x`;
  }

  /** The mark for one more notice. */
  add(notice: IncludeNotice): string {
    return `${this.word}${this.list.push(notice) - 1}z`;
  }
}

/** A diagram has no place for a notice: it goes before it. */
const DIAGRAM = /^<div class="(?:mermaid|kroki)"/;

/**
 * Puts the notices in the place of their marks in `html`. In a comment or in an
 * attribute there is no place for one. `stopped`: the document went over a limit,
 * and the copies of one include can be thousands, so each one is told once.
 */
export function placeNotices(html: string, word: string, notices: readonly IncludeNotice[], stopped: boolean): string {
  if (notices.length === 0) return html;
  const mark = `${word}(\\d+)z`;
  // Markdown has the mark in a comment, which is text in a block of code.
  const marked = `<!--${mark}-->|&lt;!(?:--|–)${mark}(?:--|–)&gt;|${mark}`;
  // As in reading-metrics.ts, what is not closed goes to the end.
  const markup = `<!--[\\s\\S]*?(?:-->|$)|<[/a-z](?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^'">]+)*(?:>|$)`;
  // The paragraph that has only the mark goes with it when nothing is shown.
  const alone = `<div class="paragraph">\\n<p>${mark}</p>\\n</div>\\n?`;
  const all = new RegExp(`${alone}|${marked}|${markup}`, "gi");
  const inside = new RegExp(mark, "g");

  const told = new Set<string>();
  const placed = new Set<number>();
  const show = (index: number): string => {
    const notice = notices[index];
    if (!notice) return "";
    placed.add(index);
    // How many copies there are says nothing about the include itself.
    if (stopped || notice.problem === "limit") {
      const key = JSON.stringify([notice.problem, notice.source, notice.address]);
      if (told.has(key)) return "";
      told.add(key);
    }
    return noticeHtml(notice);
  };

  const parts: string[] = [];
  let from = 0;
  let diagram = -1;
  for (const match of html.matchAll(all)) {
    parts.push(html.slice(from, match.index));
    from = match.index + match[0].length;
    const found = match.slice(1).find((index) => index !== undefined);
    if (found === undefined) {
      if (DIAGRAM.test(match[0])) diagram = parts.length;
      else if (match[0].startsWith("</div")) diagram = -1;
      parts.push(match[0].includes(word) ? match[0].replace(inside, "") : match[0]);
      continue;
    }
    const text = show(Number(found));
    if (diagram >= 0) parts[diagram] = text + parts[diagram];
    else if (match[1] !== undefined && text) parts.push(match[0].replace(inside, () => text));
    else parts.push(text);
  }
  parts.push(html.slice(from));

  // One that the converter dropped, as in a row of a table without all its cells.
  for (let index = 0; index < notices.length; index++) {
    if (placed.has(index)) continue;
    const text = show(index);
    if (text) parts.push(`\n<div class="paragraph">\n<p>${text}</p>\n</div>`);
  }
  return parts.join("");
}
