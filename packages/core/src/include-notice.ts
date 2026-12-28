/**
 * What is on the screen in the place of an include that shows no text.
 *
 * The address is text of a document of another person. So no converter reads it:
 * the converter gets one mark, with a word of letters and digits, and the HTML that
 * it makes gets the notice in the place of the mark.
 *
 * The notice is an empty element. The Preview writes the words, in the language
 * of the app (packages/ui/src/lib/include-notice.ts). So a change of language
 * needs no new conversion, and the words are not text of the document.
 */
import type { MarkdownIt } from "markdown-it";
import { escapeHtml } from "./utils.ts";

/** `limit`: the document has too many includes, or too much text in them. */
export type IncludeProblem = "missing" | "outside" | "itself" | "limit";

/** Of an include that shows no text. It goes to the worker. */
export interface IncludeNotice {
  /** As it is written in the document. Empty when that cannot be told. */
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

/** The number of a mark always has the same length. */
const DIGITS = 4;
const BLOCK_MARK = /^(includenotice\d+x)::(\d+)\[(y?)x*\]$/;
/** The attributes of a table that can put `:` between its cells. What is in braces can be
 *  a `:` too. */
const COLON_TABLE = /separator *=[^\]\n]{0,50}[:{]|format *= *["']?(?:dsv|\{)/;

/** The marks of one document, and what each one stands for. */
export class IncludeNotices {
  readonly list: IncludeNotice[] = [];
  /** A word that no text of the document has. A text can also make a word from its
   *  parts, as with an attribute, so nobody can know this one before. */
  readonly word: string;
  /** Makes a mark too long or too short to be a title with the line after it. With a
   *  `y` it is a word in all the tables. */
  readonly #pad: string;

  constructor(texts: Iterable<string>) {
    const taken = new Set<string>();
    /** How long each line of `-----` is, which makes a title of the line before. */
    const lines = new Set<number>();
    let colon = "";
    for (const text of texts) {
      if (COLON_TABLE.test(text)) colon = "y";
      for (const [, word] of text.matchAll(/(includenotice\d+x)/g)) taken.add(word!);
      for (const { 0: line } of text.matchAll(/([=~^+-])\1+/g)) lines.add(line.length);
    }
    do this.word = `includenotice${Math.floor(Math.random() * 1e12)}x`;
    while (taken.has(this.word));
    const length = `${this.word}::[${colon}]`.length + DIGITS;
    let pad = 0;
    while ([-1, 0, 1].some((more) => lines.has(length + pad + more))) pad++;
    this.#pad = colon + "x".repeat(pad);
  }

  /** The mark for one more notice. */
  add(notice: IncludeNotice): string {
    return `${this.word}${String(this.list.push(notice) - 1).padStart(DIGITS, "0")}z`;
  }

  /** The mark as a macro of AsciiDoc, which is a block when a block can start. */
  asBlock(mark: string): string {
    return `${this.word}::${mark.slice(this.word.length, -1)}[${this.#pad}]`;
  }
}

/** A line of a table, with the word in the place of the macro when it needs it.
 *  `colon`: the line that starts the table says that `:` is between its cells. */
export function asWord(line: string, colon: boolean): string {
  return line.replace(BLOCK_MARK, (macro, word, number, all) => (colon || all ? `${word}${number}z` : macro));
}

/** For the renderer of Markdown: a formula has no place for a notice, so it goes
 *  before it. `env.includeWord` is the word of the document. */
export function noticesOutOfMath(md: MarkdownIt): void {
  for (const name of ["math_inline", "math_block"]) {
    const render = md.renderer.rules[name]!;
    md.renderer.rules[name] = (tokens, index, options, env, self) => {
      const token = tokens[index]!;
      const word = (env as { includeWord?: string } | undefined)?.includeWord;
      if (!word || !token.content.includes(word)) return render(tokens, index, options, env, self);
      const marks: string[] = [];
      token.content = token.content.replace(new RegExp(`<!--${word}\\d+z-->`, "g"), (mark) => {
        marks.push(mark);
        return "";
      });
      return marks.join("") + render(tokens, index, options, env, self);
    };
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
  // In the text of a block of AsciiDoc the mark is still a macro.
  const mark = `${word}(?:::)?(\\d+)(?:z|\\[y?x*\\])`;
  // Markdown has the mark in a comment, which is text in a block of code.
  const marked = `<!--${mark}-->|&lt;!(?:--|–)${mark}(?:--|–)&gt;|${mark}`;
  // As in reading-metrics.ts, what is not closed goes to the end.
  const markup = `<!--[\\s\\S]*?(?:-->|$)|<[/a-zA-Z](?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^'">]+)*(?:>|$)`;
  // The paragraph that has only the mark goes with it when nothing is shown.
  const alone = `<div class="paragraph">\\n<p>${mark}</p>\\n</div>\\n?`;
  const all = new RegExp(`${alone}|${marked}|${markup}`, "g");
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
