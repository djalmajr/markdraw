import { describe, expect, it } from "bun:test";
import {
  computeReadingMetrics,
  computeReadingMetricsFromHtml,
  computeReadingMetricsFromPage,
  computeReadingMetricsFromSource,
  formatReadingTime,
} from "./reading-metrics.ts";
import { convertAdoc } from "./asciidoc.ts";
import { convertMarkdown } from "./markdown.ts";

/**
 * Coverage shape — the goal is to prove the metric, not the regex.
 * Each test names a mutation that would flip it red, per
 * `wiki/testing/conventions.md`.
 */
describe("computeReadingMetrics", () => {
  it("returns zeros for empty content", () => {
    // Mutation: defaulting `words` to 1 (or any non-zero) on empty
    // input would render a misleading reading-time pill in the
    // status bar.
    const m = computeReadingMetrics("");
    expect(m.words).toBe(0);
    expect(m.readingTimeMs).toBe(0);
  });

  it("counts whitespace-separated runs as words (markdown body)", () => {
    // Mutation: collapsing `split(/\s+/)` to `split(" ")` would
    // miscount text with newlines / tabs.
    const m = computeReadingMetrics("alpha beta\tgamma\ndelta");
    expect(m.words).toBe(4);
  });

  it("counts 6 words in a sentence with markdown decorations (bold/code/link/text)", () => {
    // Mutation: stripping the *content* inside backticks/brackets
    // (instead of just the delimiters) would collapse `code` and
    // `link` to nothing — readers consume the words themselves,
    // so they must survive the strip.
    const m = computeReadingMetrics("**bold** and `code` and [link](http://x.test) text");
    expect(m.words).toBe(6);
  });

  it("ignores fenced code blocks (the user is reading prose, not source)", () => {
    // Mutation: dropping the fenced-code strip would inflate word
    // counts on docs heavy with code samples — making "reading
    // time" useless for technical content.
    const text = `intro paragraph here\n\n\`\`\`ts\nconst x = 1;\nconst y = 2;\nconsole.log(x + y);\n\`\`\`\n\nclosing paragraph`;
    const m = computeReadingMetrics(text);
    // "intro paragraph here closing paragraph" → 5 words
    expect(m.words).toBe(5);
  });

  it("ignores asciidoc source blocks", () => {
    // Mutation: removing the `----` listing block strip would
    // double-count adoc code samples the same way fenced blocks
    // were in the markdown case.
    const text = `intro paragraph here\n\n----\nfn main() { println!(\"hi\"); }\n----\n\nclosing paragraph`;
    const m = computeReadingMetrics(text);
    expect(m.words).toBe(5);
  });

  it("scales reading time linearly with word count at 220 wpm", () => {
    // Mutation: hardcoding wpm to a different baseline (e.g. 200)
    // would shift every value below — reading time is purely
    // words / wpm * 60_000.
    const m = computeReadingMetrics("a ".repeat(220).trim());
    expect(m.words).toBe(220);
    expect(m.readingTimeMs).toBe(60_000); // exactly 1 minute
  });

  it("respects a caller-supplied wpm override", () => {
    // Mutation: ignoring the second argument would make the
    // reader-preference setting silently no-op.
    const m = computeReadingMetrics("a ".repeat(110).trim(), 110);
    expect(m.readingTimeMs).toBe(60_000);
  });
});

describe("what separates words", () => {
  it("is every space of Unicode and every mark of formatting, and nothing else", () => {
    // Chinese, Japanese and Thai go through Intl.Segmenter, which splits
    // scripts regardless of these separators (MRK-339); they have their own tests.
    const segmented = /[\u0e00-\u0e7f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff66-\uff9f]/;
    const separators: number[] = [];
    for (let code = 0; code <= 0xffff; code++) {
      const char = String.fromCharCode(code);
      if (!segmented.test(char) && computeReadingMetrics(`a${char}b`).words === 2) separators.push(code);
    }
    const spaces = [9, 10, 11, 12, 13, 32, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006,
      0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff];
    const marks = Array.from("*_~#>`[]", (char) => char.charCodeAt(0));
    expect(separators).toEqual([...spaces, ...marks].sort((a, b) => a - b));
  });
});

describe("computeReadingMetricsFromHtml", () => {
  it("counts visible text only — ignores tags and attributes", () => {
    // Mutation: stripping tags with `replace(/<[^>]+>/g, "")` but
    // forgetting to also strip <script>/<style> contents would let
    // their bodies inflate the count.
    const html = "<p>hello <strong>world</strong></p>";
    const m = computeReadingMetricsFromHtml(html);
    expect(m.words).toBe(2);
  });

  it("expands `include::`-style content because asciidoctor inlined it during render", () => {
    // Regression: a README.adoc with `include::partials/intro.adoc[]`
    // shows full TOC + body in preview yet `editorContent` only has
    // the raw `include::` line. Counting against html catches the
    // expanded body the user actually reads.
    const html = `
      <h1>Outer</h1>
      <p>top paragraph</p>
      <section>
        <h2>Included section</h2>
        <p>body of include with several extra words</p>
      </section>
    `;
    const m = computeReadingMetricsFromHtml(html);
    // "Outer top paragraph Included section body of include with
    // several extra words" → 12 words.
    expect(m.words).toBe(12);
  });

  it("strips <pre><code> blocks (rendered fenced code) the same way it strips source fences", () => {
    // Mutation: leaving rendered code blocks in the count would
    // re-introduce the inflate-on-technical-docs problem the
    // fenced-block strip was designed to prevent.
    const html = `
      <p>intro paragraph</p>
      <pre><code>const a = 1; const b = 2;</code></pre>
      <p>outro paragraph</p>
    `;
    const m = computeReadingMetricsFromHtml(html);
    // "intro paragraph outro paragraph" → 4 words
    expect(m.words).toBe(4);
  });

  it("ignores embedded <script> and <style> bodies", () => {
    // Mutation: a naïve `innerText`-style implementation that
    // doesn't filter scripts / styles would count CSS and JS as
    // prose.
    const html = `<style>.x { color: red; }</style><p>just three words</p><script>var ignored = 'x';</script>`;
    const m = computeReadingMetricsFromHtml(html);
    expect(m.words).toBe(3);
  });

  it("decodes html entities so \"don&#39;t\" counts as one token, not two", () => {
    // Mutation: counting after entity escaping leaves `don&#39;t`
    // as raw text and inflates by one (`&#39` becomes its own
    // token).
    const html = "<p>users&nbsp;don&#39;t miss this</p>";
    const m = computeReadingMetricsFromHtml(html);
    // "users don't miss this" → 4 words
    expect(m.words).toBe(4);
  });
});

describe("formatReadingTime", () => {
  it("rounds up to 1 minute for any non-zero word count under a minute", () => {
    // Mutation: flooring instead of ceiling would render 0 min for
    // every short doc — the user wouldn't see anything in the bar.
    expect(formatReadingTime(15_000)).toBe("1 min");
    expect(formatReadingTime(1)).toBe("1 min");
  });

  it("rounds to nearest minute for longer durations", () => {
    expect(formatReadingTime(60_000)).toBe("1 min");
    expect(formatReadingTime(150_000)).toBe("3 min"); // 2.5 → 3
    expect(formatReadingTime(149_999)).toBe("2 min"); // just under 2.5
  });

  it("returns an empty string when there's nothing to display", () => {
    // Mutation: returning "0 min" instead would clutter the status
    // bar when no file is open.
    expect(formatReadingTime(0)).toBe("");
  });
});

describe("words of a converted document (MRK-81)", () => {
  const readFile = async () => null;
  const md = async (fileContent: string) =>
    computeReadingMetricsFromHtml((await convertMarkdown({ filePath: "a.md", fileContent, readFile })).html).words;
  const adoc = async (fileContent: string) =>
    computeReadingMetricsFromHtml((await convertAdoc({ filePath: "a.adoc", fileContent, readFile })).html).words;

  it.each([
    ["front matter and headings", "---\ntitle: hidden words\n---\n# One two\n\n## Three\n\nfour\n", 4],
    ["a list of links written by hand", "# One\n\n- [Two](#two)\n- [Three](#three)\n\n## Two\n\n## Three\n", 5],
    ["a block with the id of the outline written by hand", '<div id="toc">my own list</div>\n', 3],
    ["a footnote, once and without its marks", "one[^1] two\n\n[^1]: the note\n", 4],
    ["a code block", "one two\n\n```js\nlet no = 1;\n```\n\nthree\n", 3],
    ["formulas", "one $x^2 + 1$ two\n\n$$\ny = 2\n$$\n\nthree\n", 3],
    ["the source of a diagram", "one\n\n```mermaid\ngraph TD; A --> B\n```\n\n```plantuml\nA -> B\n```\n\ntwo\n", 2],
    ["a table", "|a|b|\n|-|-|\n|c|d e|\n", 5],
    ["an image, whose alternative text is not on the page", "one ![no such > words](a.png) two\n", 2],
    ["a comment", "one <!-- no such words --> two\n", 2],
  ])("Markdown: %s", async (_name, text, words) => {
    expect(await md(text)).toBe(words);
  });

  it.each([
    ["attributes and :toc:", "= One\n:toc:\n:hidden: some value\n\ntwo\n\n== Three\n\nfour\n", 4],
    ["the place of the outline", "= One\n:toc: macro\n\ntoc::[]\n\n== Two\n\nthree\n", 3],
    ["a footnote, once and without its marks", "onefootnote:[the note] two\n", 4],
    ["code with callouts", "one\n\n----\nputs 1 <1>\n----\n<1> two three\n\nfour\n", 4],
    ["the source of a diagram", "one\n\n[mermaid]\n----\ngraph TD\n----\n\n[plantuml]\n----\nA -> B\n----\n\ntwo\n", 2],
    ["a table", "|===\n|a |b\n|c |d e\n|===\n", 5],
    ["an image with a caption, with the number that the preview shows", ".Big cat\nimage::a.png[no such words]\n", 4],
  ])("AsciiDoc: %s", async (_name, text, words) => {
    expect(await adoc(text)).toBe(words);
  });

  it("a sentence of Japanese counts its words, with Intl.Segmenter (MRK-339)", async () => {
    // 日本語 / の / 文章 / です / 次 / の / 文 / 二つ / 目 → 9 words.
    expect(await md("日本語の文章です。次の文。\n\n二つ目\n")).toBe(9);
  });
});

describe("marks and scripts do not make words (MRK-339)", () => {
  // Each case is counted by hand from what the reader sees.
  it.each([
    ["a link with its punctuation", "See [it](x).", 2],
    ["bold with a comma", "**bold**, and", 2],
    ["an em dash alone", "a — b", 2],
    ["parentheses alone", "( x )", 1],
    ["an ellipsis alone", "...", 0],
    ["numbers and contractions", "3.14 it's e-mail C++", 4],
    ["an emoji alone", "😀", 0],
    ["an emoji between words", "hello 😀 world", 2],
  ])("%s", (name, text, words) => {
    expect(computeReadingMetrics(text).words, name).toBe(words);
  });

  it.each([
    ["a link with its punctuation", "<p>See <a href=\"x\">it</a>.</p>", 2],
    ["bold with a comma", "<p><strong>bold</strong>, and</p>", 2],
    ["an em dash alone", "<p>a — b</p>", 2],
    ["parentheses alone", "<p>( x )</p>", 1],
    ["an ellipsis alone", "<p>…</p>", 0],
    ["an emoji alone", "<p>😀</p>", 0],
  ])("HTML: %s", (name, html, words) => {
    expect(computeReadingMetricsFromHtml(html).words, name).toBe(words);
  });

  it.each([
    ["Chinese", "你好世界，这是一个测试。", 6],
    ["Japanese", "日本語の文章です。次の文。\n\n二つ目", 9],
    ["Thai", "สวัสดีครับ วันนี้ อากาศ ดี", 6],
  ])("%s words are segmented, not one run", (name, text, words) => {
    expect(computeReadingMetrics(text).words, name).toBe(words);
  });

  it("one word of Japanese does not change how the other words count", () => {
    const text = "an e-mail to a well-known client";
    expect(computeReadingMetrics(text).words).toBe(6);
    expect(computeReadingMetrics(`${text} 日本語`).words).toBe(7);
  });

  it("falls back to half a word per character when Intl.Segmenter is absent", () => {
    const segmenter = Intl.Segmenter;
    try {
      Object.defineProperty(Intl, "Segmenter", { value: undefined, configurable: true });
      // 日本語の文章です = 8 characters → 4 half-words; punctuation is no word.
      expect(computeReadingMetrics("日本語の文章です。").words).toBe(4);
    } finally {
      Object.defineProperty(Intl, "Segmenter", { value: segmenter, configurable: true });
    }
  });

  it("counts emoji and punctuation in converted documents as no words", async () => {
    const readFile = async () => null;
    const html = (await convertMarkdown({ filePath: "a.md", fileContent: "See [it](x). **bold**, and a — b ( x ) ... 😀", readFile })).html;
    // See / it / bold / and / a / b / x → 7.
    expect(computeReadingMetricsFromHtml(html).words).toBe(7);
  });
});

describe("the cost of metricsOf (MRK-339 S10)", () => {
  const megabyte = (piece: string) =>
    piece.repeat(Math.ceil(1024 * 1024 / Buffer.byteLength(piece, "utf8")));
  /** Warm the JIT once, then take the median of 5 runs of one megabyte. */
  const measure = (text: string) => {
    computeReadingMetrics("warm up a café 日本語");
    const times: number[] = [];
    let words = 0;
    for (let i = 0; i < 5; i++) {
      const started = performance.now();
      words = computeReadingMetrics(text).words;
      times.push(performance.now() - started);
    }
    return { ms: times.sort((a, b) => a - b)[2]!, words };
  };

  it("stays fast for 1 MB of English, Portuguese with links and Japanese", () => {
    const english = megabyte("The quick brown fox jumps over the lazy dog. ");
    const portuguese = megabyte("O [link](https://example.com/docs/guide) tem acentuação e mais texto. ");
    const japanese = megabyte("日本語の文章です。次の文。");

    const en = measure(english);
    const pt = measure(portuguese);
    const ja = measure(japanese);
    expect(en.words).toBeGreaterThan(100_000);
    expect(pt.words).toBeGreaterThan(20_000);
    expect(ja.words).toBeGreaterThan(20_000);
    // A wide limit, for a busy computer: a cost that grows with the square of the text
    // is far over it. Alone, 1 MB takes 2 ms, and 20 ms in Japanese.
    expect(Math.max(en.ms, pt.ms)).toBeLessThan(200);
    expect(ja.ms).toBeLessThan(1_000);
  });
});

describe("computeReadingMetricsFromPage (MRK-82)", () => {
  it.each([
    ["hidden elements", "<head><title>no</title><style>no { no: no }</style></head><body><p>one two</p><script>if (a<b && c>'</p>') no();</script><p>three</p></body>", 3],
    ["code, which the page shows", "<pre>one two</pre><p>three</p>", 3],
    ["a > in an attribute", '<p title="no > no">one</p>', 1],
    ["spaces written as entities", "one&#32;two&#x20;three&ensp;four&amp;nbsp;", 4],
    ["an entity of no character (its replacement mark is no word)", "one &#99999999; two", 2],
    ["a tag that is not closed", "one two <p class=no", 2],
    ["text that is not HTML", "# Probe heading\nHello from the probe file.", 7],
  ])("%s", (_name, html, words) => {
    expect(computeReadingMetricsFromPage(html).words).toBe(words);
  });

  it("reads each part of a broken page only once", () => {
    // Mutation: a tag that must be closed to match makes this quadratic.
    const started = performance.now();
    for (const piece of ['<a "', "<a ", "<!--", "<script>"]) computeReadingMetricsFromPage(piece.repeat(250_000));
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

describe("computeReadingMetricsFromSource", () => {
  it("leaves out what the preview of the document would not show", () => {
    const front = "---\ntitle: no\n---\n";
    expect(computeReadingMetricsFromSource(`${front}one <!-- no\nno --> two\n:three: four`, "markdown").words).toBe(4);
    expect(computeReadingMetricsFromSource(`${front}:toc:\n:no: no\n\n// no\none\n\n////\nno\n////\n\ntwo\n`, "asciidoc").words).toBe(2);
  });
});
