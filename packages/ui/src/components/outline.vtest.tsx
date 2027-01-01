// MRK-266: the Outline of the right panel lists the titles as a reader sees
// them, in Markdown, AsciiDoc and HTML pages, and never with the empty phrase.
import { afterEach, describe, expect, it, vi } from "vitest";
import { flush } from "solid-js";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { convertAdoc } from "@markdraw/core/asciidoc.ts";
import { convertMarkdown } from "@markdraw/core/markdown.ts";
import { switchLocale } from "@markdraw/i18n/solid";
import { createNavigation } from "../../../../apps/desktop/src/lib/navigation.ts";
import { createAppState } from "../composables/create-app-state.ts";
import { sanitizeHtml } from "../lib/html-fragment.ts";
import { AppShell } from "./app-shell.tsx";

const noopRead = async () => null;
const settle = async () => {
  flush();
  await Promise.resolve();
  await Promise.resolve();
  flush();
};

afterEach(() => {
  cleanup();
  switchLocale("en");
  flush();
  localStorage.clear();
});

const shown = (html: string) => {
  const host = document.createElement("div");
  host.append(sanitizeHtml(html));
  document.body.append(host);
  return host;
};
const ENTRY = "#toc li > a, #toc li > span[aria-disabled]";
const entries = (host: Element): string[] =>
  Array.from(host.querySelectorAll(ENTRY), (el) => el.textContent ?? "");

function mountShell() {
  let state!: ReturnType<typeof createAppState>;
  const noop = () => {};
  const view = render(() => {
    state = createAppState({
      applyTheme: noop,
      convertAdoc,
      convertMarkdown,
      getStoredTheme: () => "system",
    });
    return (
      <AppShell
        state={state} showToolbar hasRoot showEditorTabs showNavButtons={false} showSidebar={false}
        toolbarFilePath={null} toolbarRootName="vault"
        onGoBack={noop} onGoForward={noop} onLoadFile={noop} onOpenFolder={noop}
      />
    );
  });
  const open = async (pane: ReturnType<typeof state.paneManager.activePane>, name: string, text: string) => {
    const entry = { kind: "file" as const, name, path: name };
    pane.tabs.openTab(entry, "/vault");
    pane.setSelectedFile(entry);
    pane.setSelectedRootId("/vault");
    if (/\.(?:md|adoc)$/i.test(name)) {
      const { html } = await (name.endsWith(".md")
        ? convertMarkdown({ filePath: name, fileContent: text, readFile: noopRead })
        : convertAdoc({ filePath: name, fileContent: text, readFile: noopRead }));
      pane.setHtml(html);
    } else {
      pane.setHtml("");
    }
    pane.setEditorContent(text);
    pane.setSavedContent(text);
    await settle();
  };
  const outlineState = () => ({
    list: Array.from(view.container.querySelectorAll(`.toc-panel-tree ${ENTRY}`), (el) => el.textContent ?? ""),
    phrase: view.container.querySelector(".toc-panel-empty")?.textContent ?? null,
  });
  return { state, view, open, outlineState };
}

describe("O1c/O4: the phrase and the list never show together", () => {
  it("one pane: picture, PDF, HTML page and document back and forth", async () => {
    const { state, view, open, outlineState } = mountShell();
    const violations: string[] = [];
    const origSetHasToc = state.setHasToc;
    state.setHasToc = (value: boolean) => {
      // The order of the two effects: the shared tree must be empty before
      // the empty-state flag is raised, or the phrase paints over the list.
      const tree = view.container.querySelector(".toc-panel-tree");
      if (!value && tree?.querySelector("#toc")) violations.push("flag cleared before the list was removed");
      return origSetHasToc(value);
    };
    const pane = state.paneManager.activePane();
    await open(pane, "note.md", "# First\n\n## Second\n");
    expect(outlineState()).toEqual({ list: ["First", "Second"], phrase: null });

    for (const [name, text] of [
      ["photo.png", ""],
      ["book.pdf", ""],
      ["page.html", "<h1 id='a'>Page title</h1>"],
      ["note.md", "# First\n\n## Second\n"],
    ] as const) {
      await open(pane, name, text);
      const now = outlineState();
      expect(now.list.length > 0 && now.phrase !== null).toBe(false);
    }
    expect(outlineState().list).toEqual(["First", "Second"]);
    expect(outlineState().phrase).toBeNull();
    expect(violations).toEqual([]);
  });

  it("two panes: switching between a document with titles and one without", async () => {
    const { state, open, outlineState } = mountShell();
    const first = state.paneManager.activePane();
    await open(first, "with.md", "# Alpha\n\n## Beta\n");
    const second = state.paneManager.splitFromActive()!;
    await open(second, "plain.md", "Just text, no headings.\n");
    for (const [index, pane] of [first, second, first, second, first].entries()) {
      state.paneManager.setActivePane(index % 2);
      await settle();
      const now = outlineState();
      expect(now.list.length > 0 && now.phrase !== null).toBe(false);
    }
    expect(outlineState().list).toEqual(["Alpha", "Beta"]);
    expect(outlineState().phrase).toBeNull();
  });

  it("two panes: a new text of the pane without focus does not touch the outline on the screen", async () => {
    const { state, open, outlineState } = mountShell();
    const first = state.paneManager.activePane();
    await open(first, "with.md", "# Alpha\n");
    await open(state.paneManager.splitFromActive()!, "also.md", "# Gamma\n\n## Delta\n");
    const { html } = await convertMarkdown({ filePath: "with.md", fileContent: "Just text.\n", readFile: noopRead });
    first.setHtml(html);
    await settle();
    expect(outlineState()).toEqual({ list: ["Gamma", "Delta"], phrase: null });
    expect(state.hasToc()).toBe(true);
  });
});

describe("O1d/O5: an .html page's outline comes from the text of the file", () => {
  it("shows h1 to h4 with ids, disables titles with no id, and ignores script text", async () => {
    const { state, open, view } = mountShell();
    const pane = state.paneManager.activePane();
    await open(pane, "page.html", [
      "<html><head><title>Fake title</title><script><h1>In script</h1></script></head>",
      "<body><h1 id='top'>Top</h1><h2>Plain &amp; simple</h2><h3 id='s3'>Three</h3><h4>Four</h4><h5>Five</h5></body></html>",
    ].join(""));
    const items = Array.from(view.container.querySelectorAll(`.toc-panel-tree ${ENTRY}`));
    expect(items.map((el) => el.textContent)).toEqual(["Top", "Plain & simple", "Three", "Four"]);
    expect(items[0]!.getAttribute("href")).toBe("#top");
    expect(items[1]!.getAttribute("aria-disabled")).toBe("true");
    expect(items[1]!.getAttribute("aria-label")).toContain("This title cannot be reached.");
    expect(view.container.querySelector(".toc-panel-empty")).toBeNull();
  });

  it("a click on a title with an id follows the app's HTML anchor path", async () => {
    const { state, open, view } = mountShell();
    const pane = state.paneManager.activePane();
    await open(pane, "page.html", "<h1 id='secao'>Seção</h1>");
    const link = view.container.querySelector<HTMLAnchorElement>(".toc-panel-tree #toc a[href='#secao']")!;
    fireEvent.click(link);
    flush();
    expect(state.pendingHtmlNavigation()[pane.paneId]).toEqual({
      rootId: "/vault", path: "page.html", fragment: "secao",
    });
  });

  it("a page with no h1-h4 shows only the empty phrase", async () => {
    const { state, open, view } = mountShell();
    await open(state.paneManager.activePane(), "page.html", "<p>Only text</p>");
    expect(view.container.querySelector(".toc-panel-tree #toc")).toBeNull();
    expect(view.container.querySelector(".toc-panel-empty")?.textContent)
      .toBe("No headings in this document");
  });

  it("has the words that the page shows, also of a title with marks in it", async () => {
    const { state, open, view } = mountShell();
    await open(state.paneManager.activePane(), "page.html", [
      "<style>h1::before { content: '<h1>css</h1>' }</style><!-- <h1>comment</h1> -->",
      "<h1 id='a'>One <em>two</em> <img alt='three' src='x.png'></h1><h2 id='b'><a href='#x'>Caf&eacute;</a> &mdash; <code>f()</code></h2>",
      "<noscript><h2>no script</h2></noscript><template><h2>template</h2></template><h2 hidden>hidden</h2><h3> </h3>",
    ].join(""));
    expect(entries(view.container)).toEqual(["One two three", "Café — f()"]);
  });

  it("runs nothing of the page", async () => {
    const { state, open, view } = mountShell();
    const load = vi.fn();
    vi.stubGlobal("pageRan", load);
    await open(state.paneManager.activePane(), "page.html", "<h1 id='a'>A<img src='x' onerror='pageRan()'><script>pageRan()</script></h1>");
    expect(entries(view.container)).toEqual(["A"]);
    expect(view.container.querySelector(".toc-panel-tree")!.querySelectorAll("img, script")).toHaveLength(0);
    expect(load).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});

describe("O2/O3: outline built from rendered headings", () => {
  it("O2: resolves the marks of a heading and keeps the include notice out of the link", async () => {
    const raw = `<div id="toc" class="toc"><div id="toctitle">Table of Contents</div><ul>
      <li><a href="#subject-12httpsexamplecom12-8-min">Subject ([#12](https://example.com/12)) (8 min)</a></li>
      <li><a href="#image">Image ![alt text](img.png)</a></li>
      <li><a href="#footnote">Footnote[^1]</a></li>
      </ul></div>
      <h2 id="subject-12httpsexamplecom12-8-min">Subject (<a href="https://example.com/12">#12</a>) (8 min)</h2>
      <h2 id="image">Image <img src="img.png" alt="alt text" /></h2>
      <h2 id="footnote">Footnote<sup class="footnote-ref"><a href="#fn1" id="fnref1">[1]</a></sup></h2>`;
    const host = shown(raw);
    expect(entries(host)).toEqual([
      "Subject (#12) (8 min)",
      "Image alt text",
      "Footnote",
    ]);
    expect(host.querySelector("#toc a")?.getAttribute("href")).toBe("#subject-12httpsexamplecom12-8-min");
  });

  it("O3: AsciiDoc main title is first, one level above sections, with a click to the top", async () => {
    const { html } = await convertAdoc({
      filePath: "doc.adoc",
      fileContent: "= Main Title\n\nAuthor\n\n== First\n\ntext\n\n== Second\n\nmore\n",
      readFile: noopRead,
    });
    const host = shown(html);
    expect(entries(host)).toEqual(["Main Title", "First", "Second"]);
    expect(host.querySelector("#toc > ul > li > a")?.getAttribute("href")).toBe("#_document_top");
    expect(host.querySelector("h1")?.id).toBe("_document_top");
    expect(host.querySelectorAll("#toc > ul > li").length).toBe(1);
    expect(host.querySelectorAll("#toc > ul > li > ul > li").length).toBe(2);
  });

  it("O3: the main title is there once, as the preview shows it", async () => {
    const withToc = await convertAdoc({
      filePath: "doc.adoc", fileContent: ":toc:\n\n= Main Title\n\n== First\n\ntext\n", readFile: noopRead,
    });
    expect(entries(shown(withToc.html))).toEqual(["Main Title", "First"]);

    // The preview shows the title also with this, so the outline has it.
    const noTitle = await convertAdoc({
      filePath: "doc.adoc", fileContent: ":notitle:\n\n= Main Title\n\n== First\n\nbody\n", readFile: noopRead,
    });
    const page = shown(noTitle.html);
    expect(entries(page)).toEqual([...page.querySelectorAll("h1, h2")].map((el) => el.textContent));

    const noDocTitle = await convertAdoc({
      filePath: "doc.adoc", fileContent: "== First\n\nbody\n\n== Second\n\nmore\n", readFile: noopRead,
    });
    expect(entries(shown(noDocTitle.html))).toEqual(["First", "Second"]);
  });

  it("O3: a document with only its main title has it in the outline", async () => {
    const { html } = await convertAdoc({ filePath: "doc.adoc", fileContent: "= Only This\n\ntext\n", readFile: noopRead });
    const host = shown(html);
    expect(entries(host)).toEqual(["Only This"]);
    expect(host.querySelectorAll("#toc")).toHaveLength(1);
  });

  it("O3: the parts of a book are in the book", async () => {
    const { html } = await convertAdoc({
      filePath: "doc.adoc", fileContent: "= Book\n:doctype: book\n\n= Part\n\n== Chapter\n\ntext\n", readFile: noopRead,
    });
    const host = shown(html);
    expect(entries(host)).toEqual(["Book", "Part", "Chapter"]);
    expect(host.querySelectorAll("#toc > ul > li")).toHaveLength(1);
  });

  it("two titles never have the same address, also when the document has the one of the main title", async () => {
    const { html } = await convertAdoc({
      filePath: "doc.adoc", fileContent: "= Doc\n\n[#_document_top]\n== Section\n\ntext\n", readFile: noopRead,
    });
    const links = Array.from(shown(html).querySelectorAll("#toc a"), (a) => a.getAttribute("href"));
    expect(links).toHaveLength(2);
    expect(new Set(links).size).toBe(2);
    expect(links[1]).toBe("#_document_top");
  });

  it("has a title that is only an image, by its alternative text", async () => {
    const { html } = await convertMarkdown({
      filePath: "x.md", fileContent: "# ![The *logo*](a.png)\n\n## ![Two](b.png)\n\n## Text\n", readFile: noopRead,
    });
    const host = shown(html);
    expect(entries(host)).toEqual(["The logo", "Two", "Text"]);
    for (const link of host.querySelectorAll("#toc a")) expect(host.querySelector(`h1${link.getAttribute("href")}, h2${link.getAttribute("href")}`)?.textContent).toBe(link.textContent === "Text" ? "Text" : "");
  });

  it("a title is in the one above it, also when the document skips a level", async () => {
    const { html } = await convertMarkdown({
      filePath: "x.md", fileContent: "# A\n\n### C1\n\n#### D\n\n### C2\n\n## B\n", readFile: noopRead,
    });
    const host = shown(html);
    const parent = (text: string) => Array.from(host.querySelectorAll("#toc li")).find((li) => li.firstElementChild!.textContent === text)!
      .parentElement!.closest("li")?.firstElementChild!.textContent;
    expect(["C1", "D", "C2", "B"].map(parent)).toEqual(["A", "C1", "A", "A"]);
  });

  it("O3: levels 1 to 4 nest one level below the main title", async () => {
    const { html } = await convertAdoc({
      filePath: "doc.adoc", fileContent: "= Doc\n\n== A\n\n=== B\n\n==== C\n\n===== D\n", readFile: noopRead,
    });
    const host = shown(html);
    expect(entries(host)).toEqual(["Doc", "A", "B", "C", "D"]);
    expect(host.querySelectorAll("#toc ul").length).toBe(5);
  });

  it("O2/O6: a plain Markdown document keeps its exported links and nesting", async () => {
    const { html } = await convertMarkdown({
      filePath: "x.md", fileContent: "# Top\n\n## Section A\n\n### Sub\n\n## Section B\n", readFile: noopRead,
    });
    const host = shown(html);
    expect(entries(host)).toEqual(["Top", "Section A", "Sub", "Section B"]);
    expect(Array.from(host.querySelectorAll("#toc li > a"), (a) => a.getAttribute("href")))
      .toEqual(["#top", "#section-a", "#sub", "#section-b"]);
    expect(host.querySelector("#toc > ul > li > ul > li > ul > li > a")?.textContent).toBe("Sub");
  });
});

// MRK-121-4, with the real history of the app.
describe("O7: the outline follows Go back and Go forward", () => {
  it("in each pane, over its own history", async () => {
    const { state, open, outlineState } = mountShell();
    const TEXT: Record<string, string> = { "a.md": "# Alpha\n", "b.md": "# Beta\n", "c.md": "# Gamma\n", "d.md": "# Delta\n" };
    const entryOf = (name: string) => ({ kind: "file" as const, name, path: name });
    state.setRoots(new Map([["/vault", { id: "/vault", name: "vault", collapsed: false, entries: Object.keys(TEXT).map(entryOf) }]]));
    const load = (entry: { name: string }) => open(state.paneManager.activePane(), entry.name, TEXT[entry.name]!);
    const nav = createNavigation({
      state,
      rootPaths: () => new Map([["/vault", "/vault"]]),
      loadFileContent: load,
      onOpenFile: load,
      tabStore: () => state.paneManager.activePane().tabs,
      onActivateTab: (id) => { state.paneManager.activePane().tabs.activateTab(id); },
    });
    const visit = async (name: string) => {
      await load({ name });
      state.pushNavHistory({ entry: entryOf(name), rootId: "/vault" });
      flush();
    };
    const walk = async (step: () => void) => {
      step();
      await settle();
      return outlineState().list;
    };

    await visit("a.md");
    await visit("b.md");
    expect(outlineState().list).toEqual(["Beta"]);
    expect(await walk(nav.handleGoBack)).toEqual(["Alpha"]);
    expect(await walk(nav.handleGoForward)).toEqual(["Beta"]);

    state.paneManager.splitFromActive();
    flush();
    await visit("c.md");
    await visit("d.md");
    expect(await walk(nav.handleGoBack)).toEqual(["Gamma"]);
    expect(await walk(nav.handleGoForward)).toEqual(["Delta"]);
    // The other pane keeps the one of its own document.
    expect(await walk(() => state.paneManager.setActivePane(0))).toEqual(["Beta"]);
  });
});
