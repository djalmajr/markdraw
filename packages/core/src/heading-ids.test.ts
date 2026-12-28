import { describe, expect, it } from "bun:test";
import { convertAdoc } from "./asciidoc.ts";
import { convertMarkdown } from "./markdown.ts";

const convert = async (filePath: string, fileContent: string) => {
  const make = filePath.endsWith(".md") ? convertMarkdown : convertAdoc;
  const { html } = await make({ filePath, fileContent, readFile: async () => null });
  return Array.from(html.matchAll(/<h\d id="([^"]*)"/g), (match) => match[1]);
};

describe("the ids of headings with the same text", () => {
  it("are the ones of the library in AsciiDoc, also when the document has one of them", async () => {
    expect(await convert("a.adoc", "== One\n\n== One-3\n\n== One\n\n== One\n\n[#one-5]\n== X\n\n== One\n\n== One\n\n== Two"))
      .toEqual(["one", "one-3", "one-2", "one-4", "one-5", "one-6", "one-7", "two"]);
  });

  it("are the ones of the library in Markdown", async () => {
    expect(await convert("a.md", "# One\n# One-2\n# One\n# One\n# One\n# constructor\n# constructor\n# Two"))
      .toEqual(["one", "one-2", "one-1", "one-3", "one-4", "constructor", "constructor-1", "two"]);
  });

  it("do not take minutes in a document with many", async () => {
    const start = performance.now();
    await convert("a.adoc", "== One\n\n".repeat(20_000));
    await convert("a.md", "# One\n".repeat(20_000));
    expect(performance.now() - start).toBeLessThan(10_000);
  }, 60_000);
});
