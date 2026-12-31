// MRK-358: the address of a file of the computer is only for the app to write.
// The converters, the sanitizer and the component are the real ones.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@solidjs/testing-library";
import { convertAdoc } from "@markdraw/core/asciidoc.ts";
import { convertMarkdown } from "@markdraw/core/markdown.ts";
import { switchLocale } from "@markdraw/i18n/solid";
import { sanitizeDrawing } from "../lib/html-fragment.ts";
import { namesLocalFile } from "../lib/local-file-address.ts";

const drawn = vi.hoisted(() => ({ mermaid: [] as string[], kroki: [] as string[], svg: "<svg><g></g></svg>" }));
vi.mock(import("../lib/mermaid-frame.ts"), async (original) => ({
  ...await original(),
  ensureMermaidWarm: async () => {},
  renderInFrame: async (_id: string, source: string) => { drawn.mermaid.push(source); return { svg: '<svg id="d"><g></g></svg>' }; },
}));
vi.mock(import("@markdraw/core/kroki.ts"), async (original) => ({
  ...await original(),
  renderKroki: async (_type: string, source: string) => { drawn.kroki.push(source); return drawn.svg; },
}));

import { Preview } from "./preview.tsx";

const defaults = {
  frontmatter: null, loading: false, searchOpen: false, syncScrollActive: false, syncScrollTargetRatio: null,
  syncScrollTargetVersion: 0, wrapTables: false, findTrigger: 0, pendingFragment: null, tocVisible: false,
  currentFilePath: "doc.md", onFragmentHandled: () => {}, onNavigate: () => {}, onScrollRatioChange: () => {},
  onSearchOpenChange: () => {}, onTocChange: () => {},
};
const read = { readFile: async () => null };
const markdown = async (fileContent: string) => (await convertMarkdown({ filePath: "doc.md", fileContent, ...read })).html;
const adoc = async (fileContent: string) => (await convertAdoc({ filePath: "doc.adoc", fileContent, ...read })).html;

/** As the app does for an image of the folder, and for one that it does not know. */
const resolveImageSrc = (src: string) => (/^[a-z][a-z0-9+.-]*:/i.test(src) ? null : `asset://localhost/folder/${src}`);

/** What came to the page, before the app wrote its own addresses. */
let loaded: string[];
beforeEach(() => {
  switchLocale("en");
  loaded = [];
  drawn.mermaid.length = drawn.kroki.length = 0;
  drawn.svg = "<svg><g></g></svg>";
  const real = document.importNode.bind(document);
  vi.spyOn(document, "importNode").mockImplementation(((node: Node, deep: boolean) => {
    const copy = real(node, deep) as DocumentFragment;
    for (const el of copy.querySelectorAll?.("*") ?? []) for (const { value } of el.attributes) loaded.push(value);
    return copy;
  }) as typeof document.importNode);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const show = async (html: string) => {
  const { container } = render(() => <Preview {...defaults} html={html} resolveImageSrc={resolveImageSrc} />);
  await waitFor(() => expect(container.querySelector("article")!.textContent).toContain("the end"));
  return container.querySelector("article")!;
};

const FILE = "asset://localhost/%2Fhome%2Fme%2Fa.png";
const ON_WINDOWS = "http://asset.page.localhost/C%3A%5Ca.png";
/** Ways that a browser reads as the address of a file. */
const FORMS = [
  FILE, ON_WINDOWS, "ASSET://localhost/a.png", "asset:/a.png", " asset://localhost/a.png", "as\tset://localhost/a.png",
  "//asset.page.localhost/a.png", "http:\\\\asset.page.localhost\\a.png", "HTTP://Asset.Page.LocalHost./a.png",
  "http://asset%2Epage.localhost/a.png", "http://x@asset.page.localhost:80/a.png",
];
const escaped = (text: string) => text.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("\t", "&#9;");

describe("a document that has the address of a file of the computer", () => {
  it.each(FORMS)("shows an image that did not load for %j, and the image after it", async (address) => {
    const article = await show(await markdown(`<img alt="one" src="${escaped(address)}">\n\n![two](two.png)\n\nthe end`));
    const [one, two] = article.querySelectorAll("img");
    expect([one!.alt, one!.getAttribute("src")]).toEqual(["one", "data:,"]);
    expect(two!.getAttribute("src")).toBe("asset://localhost/folder/two.png");
    expect(loaded).toContain("data:,");
    expect(loaded.join("\n")).not.toMatch(/asset|localhost/i);
  });

  it.each([
    ["Markdown", () => markdown(`![one](${FILE})\n\nthe end`)],
    ["AsciiDoc, as a block", () => adoc(`image::${FILE}[one]\n\nthe end`)],
    ["AsciiDoc, in a line", () => adoc(`see image:${FILE}[one] here, the end`)],
  ])("%s", async (_, html) => {
    const article = await show(await html());
    expect(article.querySelector("img")!.getAttribute("src")).toBe("data:,");
    expect(loaded.join("\n")).not.toContain("asset:");
  });

  it.each([
    ["src of a video", `<video src="${FILE}"></video>`, "video", "src"],
    ["src of a sound", `<audio src="${FILE}"></audio>`, "audio", "src"],
    ["poster", `<video poster="${FILE}"></video>`, "video", "poster"],
    ["src of a source", `<video><source src="${FILE}"></video>`, "source", "src"],
    ["srcset of a source", `<picture><source srcset="a.png 1x, ${FILE} 2x"><img src="b.png"></picture>`, "source", "srcset"],
    ["srcset", `<img src="b.png" srcset="a.png 1x,${ON_WINDOWS} 2x">`, "img", "srcset"],
    ["an image button", `<input type="image" src="${FILE}">`, "input", "src"],
    ["background", `<table background="${FILE}"><tr><td>a</td></tr></table>`, "table", "background"],
    ["an SVG image", `<svg><image href="${FILE}"/></svg>`, "image", "href"],
    ["an SVG image, by the old name", `<svg><image xlink:href="${FILE}"/></svg>`, "image", "xlink:href"],
  ])("does not load by %s", async (_, html, tag, name) => {
    const article = await show(`<div>${html}</div><p>the end</p>`);
    expect(article.querySelector(tag)!.getAttribute(name)).toBe("data:,");
    expect(loaded.join("\n")).not.toMatch(/asset/i);
  });

  it.each([
    `background:url(${FILE})`, `background:url( '${FILE}' )`, `background:URL("ASSET://localhost/a.png")`,
    `background:url(${ON_WINDOWS})`, "background:url(\\61 sset://localhost/a.png)", "background:url(\\000061sset\\:\\/\\/localhost/a.png)",
    'background:url("as\\\nset://localhost/a.png")', 'background:url("as\\a set://localhost/a.png")',
    `background-image:image-set("${FILE}" 1x)`, `--a:url(${FILE});background:var(--a)`, `list-style:square url(${FILE})`,
  ])("does not load by the style %j, and keeps the text and the other styles", async (style) => {
    const article = await show(`<p id="a" style="${style.replaceAll('"', "&quot;")}">text</p><p id="b" style="color: red">the end</p>`);
    expect(article.querySelector("#a")!.hasAttribute("style")).toBe(false);
    expect(article.querySelector("#a")!.textContent).toBe("text");
    expect(article.querySelector("#b")!.getAttribute("style")).toBe("color: red");
  });

  it("does not load by a paint of an SVG", async () => {
    const article = await show(`<svg><rect fill="url(${FILE}#a)" width="8"/><rect fill="url(#b)"/></svg><p>the end</p>`);
    expect(Array.from(article.querySelectorAll("rect"), (el) => el.getAttribute("fill"))).toEqual([null, "url(#b)"]);
  });

  it("keeps the words, the links and what only looks like one", async () => {
    const html = `<img alt="asset://localhost/a" title="asset: a" src="https://x.test/asset/a.png"><img src="https://asset.page.localhost.x.test/a.png">
      <p style="color: red">asset://localhost/a.png</p><a href="${FILE}">link</a><p>the end</p>`;
    const article = await show(html);
    const [one, two] = article.querySelectorAll("img");
    expect([one!.alt, one!.title, one!.getAttribute("src")]).toEqual(["asset://localhost/a", "asset: a", "https://x.test/asset/a.png"]);
    expect(two!.getAttribute("src")).toBe("https://asset.page.localhost.x.test/a.png");
    expect(article.querySelector("a")!.getAttribute("href")).toBe(FILE);
    expect(article.textContent).toContain("asset://localhost/a.png");
  });

  it("does not load by the drawing of a diagram", async () => {
    drawn.svg = `<svg><image href="${FILE}"/><text>drawn</text></svg>`;
    const article = await show(await markdown("```plantuml\nA -> B\n```\n\nthe end"));
    await waitFor(() => expect(article.textContent).toContain("drawn"));
    expect(article.querySelector("image")!.getAttribute("href")).toBe("data:,");
  });

  it.each([
    "flowchart LR\nA[asset:///fonts/a.ttf] --> B[Loader]",
    "flowchart LR\nA{asset://localhost/a.png} -->|http://asset.page.localhost/a.png| B([asset:/b.png])",
    'flowchart LR\nA["see asset://localhost/a.png"] --> B[asset: a car]',
    "sequenceDiagram\nApp->>Store: GET myasset://localhost/a.png",
  ])("the words of a diagram stay as they are written: %j", async (source) => {
    await show(await markdown(`\`\`\`mermaid\n${source}\n\`\`\`\n\n\`\`\`plantuml\n${source}\n\`\`\`\n\nthe end`));
    await waitFor(() => expect([drawn.mermaid.length, drawn.kroki.length]).toEqual([1, 1]));
    expect([drawn.mermaid[0]!.trim(), drawn.kroki[0]!.trim()]).toEqual([source, source]);
    cleanup();
    // The same source has its drawing already, and is not asked for again.
    const other = `${source}\n%% of AsciiDoc`;
    await show(await adoc(`[mermaid]\n----\n${other}\n----\n\n[plantuml]\n----\n${other}\n----\n\nthe end`));
    await waitFor(() => expect([drawn.mermaid.length, drawn.kroki.length]).toEqual([2, 2]));
    expect([drawn.mermaid[1]!.trim(), drawn.kroki[1]!.trim()]).toEqual([other, other]);
  });

  it("does not read the drawing of a path as addresses", () => {
    const parse = vi.spyOn(URL, "canParse");
    const path = Array.from({ length: 2000 }, (_, i) => `L${i} ${i}`).join("\n");
    const svg = sanitizeDrawing(`<svg><path d="${path}"/><polygon points="${path}" transform="scale(1)\n"/></svg>`);
    expect(svg.querySelector("path")!.getAttribute("d")).toBe(path);
    // Nor a style with many lines, as each diagram has.
    expect(namesLocalFile("g { fill: url(#a) }\n".repeat(500))).toBe(false);
    expect(parse).not.toHaveBeenCalled();
  });

  it("does not load by the style of a drawing, and another style stays", () => {
    const style = (css: string) => sanitizeDrawing(`<svg></svg><style>${css}</style>`).querySelector("style")!.textContent;
    expect(style(`g{fill:url(${FILE})}`)).toBe("");
    expect(style("g{fill:red}")).toBe("g{fill:red}");
  });
});

describe("a dot-folder image (L3)", () => {
  it("asks for the blob address that the desktop host resolves through the confined read", async () => {
    const asked: string[] = [];
    const html = await markdown("![a](.assets/a.png)\n\n![b](notes/.img/a.png)\n\nthe end");
    const { container } = render(() => (
      <Preview
        {...defaults}
        html={html}
        resolveImageSrc={async (src) => {
          asked.push(src);
          await Promise.resolve();
          return `blob:markdraw/${encodeURIComponent(src)}`;
        }}
      />
    ));
    await waitFor(() => expect(container.querySelector("article")!.textContent).toContain("the end"));
    await waitFor(() => expect(
      Array.from(container.querySelectorAll("article img"), (img) => img.getAttribute("src")),
    ).toEqual([
      "blob:markdraw/.assets%2Fa.png",
      "blob:markdraw/notes%2F.img%2Fa.png",
    ]));
    expect(asked).toEqual([".assets/a.png", "notes/.img/a.png"]);
  });
});
