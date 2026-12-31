// MRK-266: the Outline lists the titles of the document as a reader sees them.
// Core tests run in bun without a DOM, so the oracle parses the converted HTML
// with the same happy-dom that the UI tests use and reads `heading.textContent`.
import { describe, expect, it } from "bun:test";
import { Window } from "../../ui/node_modules/happy-dom/lib/index.js";
import { convertMarkdown } from "./markdown.ts";

const noopRead = async () => null;
const read = (html: string) => {
  const doc = new Window().document;
  doc.body.innerHTML = html;
  return doc;
};
const tocTexts = (doc: ReturnType<typeof read>): string[] =>
  Array.from(doc.querySelectorAll("#toc li > a"), (a) => a.textContent ?? "");
const headingTexts = (doc: ReturnType<typeof read>): string[] =>
  Array.from(doc.querySelectorAll("h1, h2, h3, h4, h5, h6"), (h) => h.textContent ?? "");

const O1A = [
  "## Subject ([#12](https://example.com/12)) (8 min)",
  "## Bold **word** and *em*",
  "## Code `x = 1`",
  "## Image ![alt text](img.png)",
  "## Footnote[^1]",
  "## Autolink <https://example.com>",
  "## Tag <span>hello</span>",
  "## Entity &amp; &lt;",
  "## Formula $x^2 + y$",
  "## Escaped \\*star\\*",
].join("\n") + "\n\n[^1]: note text\n";

const O1A_EXPECTED = [
  "Subject (#12) (8 min)",
  "Bold word and em",
  "Code x = 1",
  "Image alt text",
  "Footnote",
  "Autolink https://example.com",
  "Tag hello",
  "Entity & <",
  "Formula x^2 + y",
  "Escaped *star*",
];

describe("O1a/O2: Markdown outline words", () => {
  it("O1a: every mark in a heading is solved in the outline", async () => {
    const { html } = await convertMarkdown({ filePath: "x.md", fileContent: O1A, readFile: noopRead });
    expect(tocTexts(read(html))).toEqual(O1A_EXPECTED);
  });

  const fragments = [
    "**bold**", "*em*", "_under_", "`code`", "~~strike~~", "==mark==", "++ins++",
    "^sup^", "~sub~", "[label](https://example.com)", "&#169;", "&amp;", "&lt;",
    "&gt;", "&quot;", "<span>span</span>", "<em>raw em</em>", "\\*star\\*",
    "\\_under\\_", "\\[brackets\\]", "example.com", ":smile:", "a *b* c",
    "1 and 2", "H~2~O", "2^nd^", "**a `b` c**", "[**bold** link](/x)",
    "text (note)", "C#", "a & b", "<https://example.org>", "`a < b`",
    "*nested **bold***", "[x](y) and [z](w)", "([#12](https://example.com/12)) (8 min)",
    "A—B", "café", "中文", "العنوان", "não", "[[wiki]]", "++added++ ==marked==",
  ];

  it("O2 oracle: 40+ made titles match the heading textContent in converted HTML", async () => {
    // Every fragment has a well-defined textContent; the oracle is the DOM's
    // own textContent of each rendered heading, not a second extractor.
    const lines = fragments.map((f, i) => `## Title ${i}: ${f}`);
    const { html } = await convertMarkdown({ filePath: "titles.md", fileContent: lines.join("\n"), readFile: noopRead });
    const doc = read(html);
    const headings = headingTexts(doc);
    const toc = tocTexts(doc);
    expect(headings.length).toBe(fragments.length);
    expect(toc.length).toBe(fragments.length);
    expect(toc).toEqual(headings);
  });

  it("each entry goes to its own title, also with a link in it and with the same words", async () => {
    const { html } = await convertMarkdown({
      filePath: "x.md",
      fileContent: "# Plain Title\n\n## Second Title\n\n## Second Title\n\n## See [#12](https://example.com/12)\n\n## With ![x](y.png)\n",
      readFile: noopRead,
    });
    const doc = read(html);
    const links = Array.from(doc.querySelectorAll("#toc li > a"), (a) => a.getAttribute("href"));
    expect(links).toEqual(Array.from(doc.querySelectorAll("h1, h2"), (title) => `#${title.id}`));
    expect(links.slice(0, 3)).toEqual(["#plain-title", "#second-title", "#second-title-1"]);
  });
});

it("the worker of the app makes the same table of contents", async () => {
  const text = `${O1A}\n## Same\n\n## Same\n\n#### ![The *logo*](a.png)\n`;
  const worker = new Worker(new URL("./convert-worker.ts", import.meta.url).href);
  const made = await new Promise<string>((resolve, reject) => {
    worker.onmessage = ({ data }) => data.error ? reject(new Error(data.error)) : resolve(data.html);
    worker.postMessage({ type: "convert-md", id: 1, processedContent: text });
  });
  worker.terminate();
  const { html } = await convertMarkdown({ filePath: "a.md", fileContent: text, readFile: noopRead });
  const toc = (one: string) => one.slice(0, one.indexOf("</div>\n<h"));
  expect(toc(html)).toContain('href="#same-1"');
  expect(toc(html)).toContain(">The logo<");
  expect(toc(made)).toBe(toc(html));
});

describe("O6: exported HTML outline structure", () => {
  it("keeps the ids, links and nesting of exported Markdown HTML", async () => {
    const { html } = await convertMarkdown({
      filePath: "x.md",
      fileContent: "# Top\n\n## Section A\n\n### Sub\n\n## Section B\n",
      readFile: noopRead,
    });
    const doc = read(html);
    expect(Array.from(doc.querySelectorAll("#toc li > a"), (a) => a.getAttribute("href")))
      .toEqual(["#top", "#section-a", "#sub", "#section-b"]);
    expect(doc.querySelector("#toc > ul > li > ul > li > ul > li > a")?.textContent).toBe("Sub");
  });
});
