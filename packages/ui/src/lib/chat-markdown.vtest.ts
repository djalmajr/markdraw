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

  it("F2 control: legitimate relative document paths in code still link", () => {
    for (const target of ["docs/a.md", "./a.md", "./docs/a.md"]) {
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
