/**
 * Reading metrics for the active document — pure parsing, no DOM,
 * no Tauri. Surfaced in the status bar via `formatReadingTime`.
 *
 * Word counting strips fenced markdown blocks (```), asciidoc
 * listing blocks (----) and link-target URLs so the "X min" estimate
 * reflects actual prose, not source code in the doc. A word is a run
 * without spaces that holds a letter or a digit: punctuation and marks
 * alone are no word. Languages written without spaces (Chinese, Japanese,
 * Thai) are segmented with `Intl.Segmenter`.
 */

export interface ReadingMetrics {
  words: number;
  readingTimeMs: number;
}

const DEFAULT_WPM = 220;

const FENCED_BLOCK = /```[\s\S]*?```/g;
const ASCIIDOC_LISTING = /^----\s*$[\s\S]*?^----\s*$/gm;
/** Strip the link target `](url)` but preserve the visible label
 *  before it — readers see "click [here](http://…)" as 2 words, not 1. */
const LINK_TARGET = /\]\([^)]*\)/g;
/** Inline backticks, asterisks, underscores, headings, blockquotes,
 *  and link brackets are all formatting noise: they separate words, as
 *  spaces do. */
const MD_DECORATIONS = "*_~#>`[]";

/** 0: separates words. 1: a letter or digit. 2: other text (punctuation, marks). */
const ASCII_FLAGS = Uint8Array.from({ length: 128 }, (_, code) => {
  const char = String.fromCharCode(code);
  if (/\s/.test(char) || MD_DECORATIONS.includes(char)) return 0;
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) ? 1 : 2;
});

/** Non-ASCII word characters (letters and digits, not marks or emoji). */
const UNICODE_WORD_CHAR = /\p{L}|\p{N}/u;
const wordCharCache = new Map<string, boolean>();

function isUnicodeWordChar(code: number, text: string, index: number): boolean {
  let char = text[index]!;
  // A surrogate pair is one code point: test the letter, not each half.
  if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
    const next = text.charCodeAt(index + 1);
    if (next >= 0xdc00 && next <= 0xdfff) char = text.slice(index, index + 2);
  }
  let known = wordCharCache.get(char);
  if (known === undefined) {
    if (wordCharCache.size > 4096) wordCharCache.clear();
    known = UNICODE_WORD_CHAR.test(char);
    wordCharCache.set(char, known);
  }
  return known;
}

/** Chinese, Japanese (kana and han) and Thai scripts, in BMP ranges. */
const CJK_THAI = /[\u0e00-\u0e7f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff66-\uff9f]/;
const CJK_THAI_ALL = new RegExp(CJK_THAI, "g");
let wordSegmenter: Intl.Segmenter | undefined;

export function computeReadingMetrics(
  content: string,
  wordsPerMinute: number = DEFAULT_WPM,
): ReadingMetrics {
  if (!content) return { words: 0, readingTimeMs: 0 };

  const stripped = content
    .replace(FENCED_BLOCK, "")
    .replace(ASCIIDOC_LISTING, "")
    .replace(LINK_TARGET, "");

  return metricsOf(stripped, wordsPerMinute);
}

/** The other characters of `\s`. */
function isWideSpace(code: number): boolean {
  return code === 0xa0 || code === 0x3000 || code === 0xfeff || code === 0x1680
    || (code >= 0x2000 && code <= 0x200a)
    || code === 0x2028 || code === 0x2029 || code === 0x202f || code === 0x205f;
}

/** The words of a run in a language that puts no space between them. */
function unspacedWords(run: string): number {
  // Where there is no segmenter, each of these characters is half a word.
  if (typeof Intl.Segmenter !== "function") return Math.ceil((run.match(CJK_THAI_ALL) ?? []).length / 2);
  wordSegmenter ??= new Intl.Segmenter(undefined, { granularity: "word" });
  let words = 0;
  for (const part of wordSegmenter.segment(run)) if (part.isWordLike) words++;
  return words;
}

/** One pass, which makes no other text when no language of `CJK_THAI` is in it: this
 *  runs on each key typed in a file that has no converter. A run without spaces is a
 *  word when it has a letter or a digit. */
function countWords(text: string): number {
  const hasUnspaced = CJK_THAI.test(text);
  let words = 0;
  for (let i = 0; i < text.length; i++) {
    const start = i;
    let isWord = false;
    for (; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code < 128) {
        const flag = ASCII_FLAGS[code]!;
        if (flag === 0) break;
        if (flag === 1) isWord = true;
      } else {
        if (isWideSpace(code)) break;
        isWord ||= isUnicodeWordChar(code, text, i);
      }
    }
    if (!isWord) continue;
    const run = hasUnspaced ? text.slice(start, i) : "";
    words += hasUnspaced && CJK_THAI.test(run) ? unspacedWords(run) : 1;
  }
  return words;
}

function metricsOf(text: string, wordsPerMinute: number): ReadingMetrics {
  const words = countWords(text);
  return { words, readingTimeMs: Math.round((words / wordsPerMinute) * 60_000) };
}

const FRONT_MATTER = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;
const MD_COMMENT = /<!--[\s\S]*?(?:-->|$)/g;
const ADOC_COMMENT_BLOCK = /^\/{4,}[ \t]*$[\s\S]*?^\/{4,}[ \t]*$/gm;
/** `// a comment` and `:attribute: value` lines. */
const ADOC_HIDDEN_LINE = /^(?:\/\/(?!\/).*|:!?\w[\w-]*!?:(?:[ \t].*)?)$/gm;

/**
 * An estimate from the source, only for a document that has no converted HTML
 * (its conversion failed). The lines that the preview never shows as text do
 * not count; the rest of the markup is only roughly removed.
 */
export function computeReadingMetricsFromSource(
  source: string,
  format: "asciidoc" | "markdown",
  wordsPerMinute: number = DEFAULT_WPM,
): ReadingMetrics {
  const body = source.replace(FRONT_MATTER, "");
  const visible = format === "markdown"
    ? body.replace(MD_COMMENT, " ")
    : body.replace(ADOC_COMMENT_BLOCK, "").replace(ADOC_HIDDEN_LINE, "");
  return computeReadingMetrics(visible, wordsPerMinute);
}

/**
 * Same metrics, but against the **converted** HTML of a Markdown or AsciiDoc
 * document: includes are expanded, and front matter, attributes and comments
 * are gone. What the converters add is not text of the document and does not
 * count: the table of contents with its title, and the marks of footnotes and
 * of code callouts. Blocks of code, diagrams (their source is not what a reader
 * sees) and the formulas of Markdown are not prose and do not count either. Code
 * inside a sentence and the formulas of AsciiDoc do: they are text in the HTML.
 */
export function computeReadingMetricsFromHtml(
  html: string,
  wordsPerMinute: number = DEFAULT_WPM,
): ReadingMetrics {
  return metricsOf(visibleText(html.replace(ADOC_FOOTNOTE_NUMBER, ""), isConverterExtra), wordsPerMinute);
}

/** The metrics of a `.html` file: the words that its page shows. */
export function computeReadingMetricsFromPage(
  html: string,
  wordsPerMinute: number = DEFAULT_WPM,
): ReadingMetrics {
  return metricsOf(visibleText(html, () => false), wordsPerMinute);
}

/** A comment, a doctype, or a tag with its name and attributes. A `>` inside a
 *  quoted attribute does not end the tag. What is not closed goes to the end, as
 *  in a browser; so no text makes this search start over and over. */
const HTML_MARKUP = /<!--[\s\S]*?(?:-->|$)|<[!?][^>]*(?:>|$)|<(\/?)([a-z][^\s/>]*)((?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^'">])*)(?:>|$)/gi;
/** What a page never shows as text. Their content is not markup. */
const HIDDEN_ELEMENT = /^(?:iframe|noscript|script|style|template|title)$/;
const HTML_ENTITY = /&(?:#(\d+)|#x([\da-f]+)|([a-z]+));/gi;
const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", apos: "'", emsp: " ", ensp: " ", gt: ">", lt: "<", nbsp: " ", quot: '"', thinsp: " ",
};

const ADOC_FOOTNOTE_NUMBER = /<a href="#_footnoteref_\d+">\d+<\/a>\./g;

function isConverterExtra(name: string, attributes: string, html: string, end: number): boolean {
  switch (name) {
    case "pre":
      return true;
    case "div":
      // Only the one that a converter made: it starts with its title. A list of
      // links that the person wrote is text of the document.
      return /\bid="toc"/.test(attributes)
        ? /^\s*<div id="toctitle"/.test(html.slice(end, end + 40))
        : /\bclass="(?:mermaid|kroki)"/.test(attributes);
    case "span":
      return /\bclass="katex(?:-error)?"/.test(attributes);
    case "sup":
      return /\bclass="footnote(?:-ref)?"/.test(attributes);
    case "a":
      return /\bclass="footnote-backref"/.test(attributes);
    case "b":
      // The number of a callout, after its icon.
      return /<i class="conum"[^>]*><\/i><b>$/.test(html.slice(Math.max(0, end - 60), end));
    default:
      return false;
  }
}

/** The text of `html` without the hidden elements and those that `skips` names. */
function visibleText(
  html: string,
  skips: (name: string, attributes: string, html: string, end: number) => boolean,
): string {
  const parts: string[] = [];
  const markup = new RegExp(HTML_MARKUP);
  let from = 0;
  // The element being left out, and how many of its name are open inside it.
  let skipped = "";
  let depth = 0;
  for (let match = markup.exec(html); match; match = markup.exec(html)) {
    if (!skipped && match.index > from) parts.push(html.slice(from, match.index));
    from = markup.lastIndex;
    const name = match[2]?.toLowerCase();
    if (!name) continue;
    const closes = match[1] === "/";
    if (skipped) {
      if (name === skipped) depth += closes ? -1 : 1;
      if (depth === 0) skipped = "";
    } else if (!closes && HIDDEN_ELEMENT.test(name)) {
      const close = new RegExp(`</${name}\\b[^>]*>`, "gi");
      close.lastIndex = from;
      from = close.exec(html) ? close.lastIndex : html.length;
      markup.lastIndex = from;
    } else if (!closes && skips(name, match[3]!, html, from)) {
      skipped = name;
      depth = 1;
    }
  }
  if (!skipped) parts.push(html.slice(from));
  const text = parts.join(" ");
  if (!text.includes("&")) return text;
  return text.replace(HTML_ENTITY, (entity, decimal, hex, name) => {
    if (name) return NAMED_ENTITIES[name.toLowerCase()] ?? entity;
    const code = decimal ? Number(decimal) : Number.parseInt(hex, 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : "\ufffd";
  });
}

/**
 * "X min" pill for the status bar. Empty string when there's nothing
 * to show — callers can chain it into the bar without an explicit
 * conditional.
 */
export function formatReadingTime(ms: number): string {
  if (ms <= 0) return "";
  // Anything non-zero rounds up to "1 min" so very short docs still
  // get a hit in the status bar; longer durations round to nearest
  // minute.
  if (ms < 30_000) return "1 min";
  const minutes = Math.round(ms / 60_000);
  return `${Math.max(1, minutes)} min`;
}
