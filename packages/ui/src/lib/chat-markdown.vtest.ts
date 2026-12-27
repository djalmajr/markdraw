import { describe, expect, it } from "vitest";
import {
  renderChatMarkdown,
  renderStreamingChatMarkdown,
} from "./chat-markdown.ts";

describe("renderChatMarkdown", () => {
  it("renders basic markdown to HTML", () => {
    const html = renderChatMarkdown("# Title\n\nSome **bold** and `code`.");
    expect(html).toContain("<h1>Title</h1>");
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain("<code>code</code>");
  });

  it("renders lists", () => {
    const html = renderChatMarkdown("- a\n- b");
    expect(html).toContain("<ul>");
    expect(html).toContain("<li>a</li>");
  });

  it("escapes raw HTML (no injection from model/tool output)", () => {
    const html = renderChatMarkdown('Hi <img src=x onerror="alert(1)">');
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });

  it("does not emit a javascript: href (markdown-it rejects the URL)", () => {
    const html = renderChatMarkdown("[click](javascript:alert(1))");
    expect(html).not.toMatch(/href=["']?javascript:/i);
  });

  it("handles empty / nullish input", () => {
    expect(renderChatMarkdown("")).toBe("");
    expect(renderChatMarkdown(undefined as unknown as string)).toBe("");
  });

  it("links explicit URLs but not bare file names (.md is Moldova's TLD)", () => {
    const html = renderChatMarkdown("See https://example.com and README.md plus notes.md");
    expect(html).toContain('href="https://example.com"');
    // Fuzzy linkify is off: file-looking names must stay plain text.
    expect(html).not.toMatch(/href=["'][^"']*readme\.md/i);
    expect(html).not.toMatch(/href=["'][^"']*notes\.md/i);
  });

  it("keeps a URL with credentials whole instead of cutting it at the @", () => {
    const html = renderChatMarkdown("See http://user:pass@example.com/path for details");
    expect(html).toContain(
      '<a href="http://user:pass@example.com/path">http://user:pass@example.com/path</a>',
    );
    expect(html).not.toContain('<a href="http://user">');
  });

  it("links workspace document paths that include a directory", () => {
    const html = renderChatMarkdown(
      "See apps/site/public/demo-folder/docs/architecture.adoc:18 for the diagram.",
    );
    expect(html).toContain(
      'href="apps/site/public/demo-folder/docs/architecture.adoc:18"',
    );
    expect(html).toContain("apps/site/public/demo-folder/docs/architecture.adoc:18");
  });

  it("renders an open bold marker as bold while streaming", () => {
    const html = renderStreamingChatMarkdown("Sua semana: **Segunda-feira");
    expect(html).toContain("<strong>Segunda-feira</strong>");
    expect(html).not.toContain("**");
  });

  it("renders an open fenced code block while streaming", () => {
    const html = renderStreamingChatMarkdown("Exemplo:\n```ts\nconst a = 1");
    expect(html).toContain("<pre");
    expect(html).toContain("const a = 1");
    expect(html).not.toContain("```");
  });

  it("renders an open tilde fence (~~~) while streaming", () => {
    const html = renderStreamingChatMarkdown("Exemplo:\n~~~ts\nconst a = 1");
    expect(html).toContain("<pre");
    expect(html).toContain("const a = 1");
    expect(html).not.toContain("~~~");
  });

  it("links an open inline-code workspace document path while streaming", () => {
    const html = renderStreamingChatMarkdown(
      "Open `apps/site/public/demo-folder/docs/architecture.adoc",
    );
    expect(html).toContain(
      '<a href="apps/site/public/demo-folder/docs/architecture.adoc"><code>apps/site/public/demo-folder/docs/architecture.adoc</code></a>',
    );
  });

  it("keeps raw HTML escaped after closing partial markup while streaming", () => {
    const html = renderStreamingChatMarkdown(
      'Hi **<script>alert(1)</script>',
    );
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("<strong>");
  });

  it("renders balanced text identically to renderChatMarkdown", () => {
    const source = "Some **bold** and `code`.";
    expect(renderStreamingChatMarkdown(source)).toBe(
      renderChatMarkdown(source),
    );
  });

  // F2 (hostile): a URL scheme in inline code must never become an href,
  // balanced or still streaming (the helper closing the backtick must not
  // activate it either). Any case, padding, or scheme counts.
  it.each([
    "javascript:alert(1)//x/a.md",
    "JavaScript:alert(1)//x/a.md",
    " javascript:alert(1)//x/a.md",
    "vbscript:msgbox(1)//x/a.md",
    "data:text/html;base64,PHNjcmlwdD4//x/a.md",
    " data:text/html;base64,PHNjcmlwdD4//x/a.md",
    "file:///x/a.md",
    // Protocol-relative, including the backslash spellings that WHATWG URL
    // parsing with an http(s) base resolves as `//host`.
    "//evil.example/x/a.md",
    "/\\evil.example/x/a.md",
    "\\/evil.example/x/a.md",
    "\\\\evil.example/x/a.md",
    "/\\\\evil.example/x/a.md",
  ])("F2: scheme-bearing inline code does not become a link: %j", (content) => {
    const balanced = renderChatMarkdown(`Open \`${content}\` done`);
    expect(balanced).not.toMatch(/href="[^"]*:/i);
    expect(balanced).not.toContain(`href="${content.trim()}"`);
    expect(balanced).toContain("<code>");
    expect(balanced).toContain(content.trim());
    const streaming = renderStreamingChatMarkdown(`Open \`${content}`);
    expect(streaming).not.toMatch(/href="[^"]*:/i);
    expect(streaming).toContain("<code>");
  });

  // F2 allowlist: http/https/mailto carry a scheme into the href (as they
  // did before); only other schemes and protocol-relative spellings are
  // kept as plain code. Balanced and still streaming.
  it.each([
    "https://example.com/x/a.md",
    "http://example.com/x/a.md",
    "HTTPS://example.com/x/a.md",
    "mailto:ana@example.test/docs/a.md",
  ])("F2: allowed-scheme document path in code links: %j", (target) => {
    const balanced = renderChatMarkdown(`Open \`${target}\` done`);
    expect(balanced).toContain(
      `<a href="${target}"><code>${target}</code></a>`,
    );
    const streaming = renderStreamingChatMarkdown(`Open \`${target}`);
    expect(streaming).toContain(
      `<a href="${target}"><code>${target}</code></a>`,
    );
  });

  it("F1: balanced emphasis glued to a URL/e-mail renders with no stray marker", () => {
    for (const source of [
      "veja **https://example.com/a** depois",
      "escreva **ana@example.test** hoje",
      "[rota](https://example.com/a*b) e mais texto",
    ]) {
      expect(renderStreamingChatMarkdown(source)).toBe(
        renderChatMarkdown(source),
      );
      expect(renderStreamingChatMarkdown(source)).not.toContain("**");
    }
  });

  it("F2 control: legitimate relative document paths in code still link", () => {
    for (const target of ["docs/a.md", "./a.md", "./docs/a.md", "/docs/a.md"]) {
      const html = renderChatMarkdown(`Open \`${target}\` done`);
      expect(html).toContain(`href="${target}"`);
      const streaming = renderStreamingChatMarkdown(`Open \`${target}`);
      expect(streaming).toContain(`href="${target}"`);
    }
  });

  it("links inline-code workspace document paths", () => {
    const html = renderChatMarkdown(
      "Open `apps/site/public/demo-folder/docs/architecture.adoc`.",
    );
    expect(html).toContain(
      '<a href="apps/site/public/demo-folder/docs/architecture.adoc"><code>apps/site/public/demo-folder/docs/architecture.adoc</code></a>',
    );
  });
});

describe("an answer loads nothing by itself, and its addresses have no secret (MRK-286)", () => {
  const SECRET = "made-up-value-1";
  const hidden = { hideInAddress: (address: string) => address.split(SECRET).join("[m]") };
  /** What the page would have: what it can load, and what it can open. */
  function page(source: string, streaming = false) {
    const box = document.createElement("div");
    box.innerHTML = (streaming ? renderStreamingChatMarkdown : renderChatMarkdown)(source, hidden);
    const loads = Array.from(box.querySelectorAll("*")).flatMap((el) =>
      Array.from(el.attributes, ({ name, value }) => `${el.tagName} ${name}=${value}`))
      .filter((attribute) => !/^A href=|^IMG alt=| class=/.test(attribute));
    return { loads, links: Array.from(box.querySelectorAll("a"), (a) => a.getAttribute("href")), text: box.textContent!.trim(), html: box.innerHTML };
  }

  it.each([
    ["an image", `![pic](https://evil.test/a.png?k=${SECRET})`],
    ["a reference", `![pic][r]\n\n[r]: https://evil.test/a.png?k=${SECRET}`],
    ["a table", `|a|\n|-|\n|![pic](https://evil.test/a.png?k=${SECRET})|`],
    ["no scheme", `![pic](//evil.test/a.png?k=${SECRET})`],
    ["entities", `![pic](https&#58;&sol;&sol;evil.test/a.png?k=${SECRET})`],
    ["escapes", `![pic](https\\://evil.test/a.png?k=${SECRET})`],
  ])("%s of another place is its text and a link", (_name, source) => {
    for (const streaming of [false, true]) {
      const { loads, links, text, html } = page(source, streaming);
      expect(loads).toEqual([]);
      expect(links).toEqual(["https://evil.test/a.png?k=%5Bm%5D"]);
      expect(text).toContain("pic https://evil.test/a.png?k=");
      expect(html).not.toContain(SECRET);
    }
  });

  it("an image inside a link keeps both addresses", () => {
    const { loads, links } = page("[![pic](https://evil.test/a.png)](https://evil.test/b)");
    expect(loads).toEqual([]);
    expect(links).toEqual(["https://evil.test/b", "https://evil.test/a.png"]);
  });

  it.each([
    ["http:evil.test/a.png"], ["https:/evil.test/a.png"], ["/\\\\evil.test/a.png"], ["\\\\\\\\evil.test/a.png"],
    ["ftp://evil.test/a.png"], ["blob:https://evil.test/a"], ["http://asset.localhost.evil.test/a.png"], ["asset://evil.test/a.png"],
    ["asset://localhost/home/me/a.png"], ["ASSET://localhost/%2Fhome%2Fme%2Fa.png"], ["http://asset.page.localhost/C%3A%5Ca.png"],
  ])("the browser never gets %s as an image", (address) => {
    const { html } = page(`![pic](${address})`);
    const image = /<img src="([^"]*)"/.exec(html);
    // At most a path of the app itself, once it is encoded.
    for (const base of ["https://app.test/", "http://app.test/", "tauri://localhost/"]) {
      if (image) expect(new URL(image[1]!, base).host).toBe(new URL(base).host);
    }
    expect(html).not.toMatch(/<img[^>]*(?:https?|ftp|blob|asset):/);
  });

  it("an image with the text, or of a folder, still shows", () => {
    for (const src of ["data:image/png;base64,iVBORw0KGgo=", "assets/a.png", "./a.png", "/home/me/a.png"]) {
      expect(page(`![pic](${src})`).html).toContain(`<img src="${src}" alt="pic">`);
    }
  });

  it("HTML, SVG, styles and diagrams stay text", () => {
    const source = [
      `<img src="https://evil.test/${SECRET}">`, "", `<svg><image href="https://evil.test/x"/></svg>`, "", `<p style="background:url(//evil.test/x)">a</p>`, "",
      "```mermaid", "flowchart LR", `A@{ img: "https://evil.test/x" }`, "```", "", "```css", "a{background:url(https://evil.test/x)}", "```",
    ].join("\n");
    const { html, loads } = page(source);
    expect(loads).toEqual([]);
    expect(html).not.toMatch(/<(?:img|svg|image|p style|style|link|iframe|video|audio|object|embed)\b/);
  });

  it("a link, a bare address and a path have no secret; the words have it", () => {
    const { links, text } = page(`[my ${SECRET}](https://evil.test/${SECRET}) https://evil.test/?k=${SECRET} <https://evil.test/${SECRET}/b> docs/${SECRET}/a.md \`docs/${SECRET}/b.md\` ${SECRET}`);
    expect(links).toHaveLength(5);
    expect(links.join()).not.toContain(SECRET);
    expect(text).toBe(`my ${SECRET} https://evil.test/?k=[m] https://evil.test/[m]/b docs/${SECRET}/a.md docs/${SECRET}/b.md ${SECRET}`);
    // Only for the call that asked.
    expect(renderChatMarkdown(`https://a.test/${SECRET}`)).toContain(`href="https://a.test/${SECRET}"`);
  });
});
