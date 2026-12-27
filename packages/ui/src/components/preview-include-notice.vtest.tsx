// MRK-357: the notice of an include that shows no text. The converters, the
// sanitizer and the component are the real ones. What is read is the mounted HTML.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, render, waitFor } from "@solidjs/testing-library";
import { createSignal, flush } from "solid-js";
import { convertAdoc } from "@markdraw/core/asciidoc.ts";
import { convertMarkdown } from "@markdraw/core/markdown.ts";
import { switchLocale } from "@markdraw/i18n/solid";
import { Preview } from "./preview.tsx";

const defaults = {
  frontmatter: null, loading: false, searchOpen: false, syncScrollActive: false, syncScrollTargetRatio: null,
  syncScrollTargetVersion: 0, wrapTables: false, findTrigger: 0, pendingFragment: null, tocVisible: false,
  currentFilePath: "doc.md", onFragmentHandled: () => {}, onNavigate: () => {}, onScrollRatioChange: () => {},
  onSearchOpenChange: () => {}, onTocChange: () => {},
};
type Files = Record<string, string>;
const convert = async (filePath: string, fileContent: string, files: Files = {}) =>
  (await (filePath.endsWith(".md") ? convertMarkdown : convertAdoc)({ filePath, fileContent, readFile: async (path) => files[path] ?? null })).html;

function show(first: string) {
  const [html, setHtml] = createSignal(first);
  const { container } = render(() => <Preview {...defaults} html={html()} />);
  flush();
  return {
    article: () => container.querySelector("article")!,
    notices: () => Array.from(container.querySelectorAll("article .include-notice"), (notice) => notice.textContent),
    setHtml: (next: string) => { setHtml(next); flush(); },
  };
}

beforeEach(() => switchLocale("en"));
afterEach(() => {
  cleanup();
  switchLocale("en");
});

describe("an include that shows no text", () => {
  it("says why, with the address, in the two formats", async () => {
    const adoc = show(await convert("d/m.adoc", "x\n\ninclude::gone.adoc[]\n\ninclude::../../x.adoc[]\n\ninclude::m.adoc[]"));
    await waitFor(() => expect(adoc.notices()).toEqual([
      "Not included: the file was not found. gone.adoc",
      "Not included: this file is outside the open folder. ../../x.adoc",
      "Not included: the file includes itself. m.adoc",
    ]));
    const md = show(await convert("d/m.md", `<!-- include: gone.md -->\n\n${"<!-- include: a.md -->\n".repeat(5001)}`, { "d/a.md": "a" }));
    await waitFor(() => expect(md.notices()).toEqual([
      "Not included: the file was not found. gone.md",
      "Not included: this document has too many includes, or too much text in them. a.md",
    ]));
    const [notice] = md.article().querySelectorAll(".include-notice");
    // The look and the role of the notice that a document already has.
    expect([notice!.classList.contains("held-address"), notice!.getAttribute("role")]).toEqual([true, "note"]);
    expect(notice!.querySelector("code")!.textContent).toBe("gone.md");
  });

  it("shows an address with markup as text, and none of it is an element", async () => {
    const address = `"><img src=x onerror=alert(1)><a href="https://x.org">y</a>`;
    for (const html of [await convert("m.adoc", `x\n\ninclude::${address}[]`), await convert("m.md", `<!-- include: ${address} -->`)]) {
      const page = show(html);
      await waitFor(() => expect(page.notices()).toEqual([`Not included: the file was not found. ${address}`]));
      expect(page.article().querySelectorAll("img, a, script")).toHaveLength(0);
      cleanup();
    }
  });

  it("shows only the reason when there is no address", async () => {
    const page = show('<p><span class="held-address include-notice include-missing" title=""></span></p>');
    await waitFor(() => expect(page.notices()).toEqual(["Not included: the file was not found."]));
    expect(page.article().querySelector("code")).toBeNull();
  });

  it("is beside a formula of Markdown, which does not have it", async () => {
    const page = show(await convert("m.md", "$$\nx^2\n<!-- include: gone.tex -->\n$$"));
    await waitFor(() => expect(page.notices()).toEqual(["Not included: the file was not found. gone.tex"]));
    expect(page.article().querySelector(".katex .include-notice")).toBeNull();
    expect(page.article().querySelector(".katex-html")!.textContent).toBe("x2");
  });

  it("changes its words with the language, also in a block of code with colors", async () => {
    const page = show(await convert("m.adoc", "include::a.adoc[]\n\n[source,js]\n----\nlet a = 1;\ninclude::b.js[]\n----\n\n[source,js]\n----\nlet c = 1;\n----"));
    await waitFor(() => expect(page.article().querySelector(".token")).toBeTruthy());
    expect(page.notices()).toEqual(["Not included: the file was not found. a.adoc", "Not included: the file was not found. b.js"]);
    switchLocale("pt-BR");
    flush();
    await waitFor(() => expect(page.notices()).toEqual(["Não incluído: o arquivo não foi encontrado. a.adoc", "Não incluído: o arquivo não foi encontrado. b.js"]));
    switchLocale("es");
    flush();
    await waitFor(() => expect(page.notices()).toEqual(["No se incluyó: no se encontró el archivo. a.adoc", "No se incluyó: no se encontró el archivo. b.js"]));
    expect(page.article().querySelector("pre")!.textContent).toMatch(/^let a = 1;\n/);
  });

  it("goes away when the file is there", async () => {
    const text = "x\n\ninclude::a.adoc[]";
    const page = show(await convert("m.adoc", text));
    await waitFor(() => expect(page.notices()).toHaveLength(1));
    page.setHtml(await convert("m.adoc", text, { "a.adoc": "text of a" }));
    await waitFor(() => expect(page.article().textContent).toContain("text of a"));
    expect(page.notices()).toEqual([]);
  });
});
