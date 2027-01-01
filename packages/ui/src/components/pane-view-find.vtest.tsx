// The two find bars of a pane, on the real PaneView, Editor and Preview:
// MRK-78 and MRK-117 (the search outlives the panels), MRK-203 (the results are
// those of the text on the screen) and MRK-77 (Escape anywhere in the pane).
import { createRoot, flush, For } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@solidjs/testing-library";
import { EditorView } from "@codemirror/view";
import type { FSEntry } from "@markdraw/core/types.ts";
import type { EditorMode, PaneStore } from "../composables/create-pane-store.ts";
import { createAppState } from "../composables/create-app-state.ts";
import type { EditorApi } from "./editor.tsx";
import { PaneView } from "./pane-view.tsx";

vi.mock("../lib/dnd/index.ts", async (original) => ({
  ...await original<typeof import("../lib/dnd/index.ts")>(),
  useDroppable: () => ({ ref: () => {}, isDropTarget: () => false }),
}));

interface Doc { name: string; text: string; html: string }

const NOTES: Doc = {
  name: "notes.md",
  text: "needle one\nneedle two\nneedle three",
  html: "<p>needle one</p><p>needle two</p><p>needle three</p>",
};
const OTHER: Doc = { name: "other.md", text: "a needle\nneedle", html: "<p>a needle</p><p>needle</p>" };

let dispose: (() => void) | undefined;
let scrolls: number;
/** The conversions of Markdown wait for it. */
let held: Promise<void> | undefined;
let conversions: number;
beforeEach(() => {
  held = undefined;
  conversions = 0;
  localStorage.clear();
  scrolls = 0;
  const count = () => { scrolls += 1; };
  vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(count);
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(count);
});
afterEach(() => {
  cleanup();
  dispose?.();
  dispose = undefined;
  vi.restoreAllMocks();
  localStorage.clear();
});

/** Longer than the wait of the bar before it marks the text. */
const settled = async () => {
  await new Promise((resolve) => setTimeout(resolve, 220));
  flush();
};

function show(pane: PaneStore, doc: Doc, mode: EditorMode) {
  const entry: FSEntry = { name: doc.name, path: doc.name, kind: "file" };
  pane.tabs.openTab(entry, "root");
  flush();
  pane.setSelectedFile(entry);
  pane.setSelectedRootId("root");
  pane.setEditorContent(doc.text);
  pane.setSavedContent(doc.text);
  pane.setHtml(doc.html);
  pane.setEditorMode(mode);
  flush();
}

/** Another tab of the pane, whose file the app selects with it. */
function activate(pane: PaneStore, tabId: string, doc: Doc) {
  pane.tabs.activateTab(tabId);
  pane.setSelectedFile({ name: doc.name, path: doc.name, kind: "file" });
  flush();
}

/** The "+" of the tab bar, as the app does it (app.tsx `handleNewTab`). */
function openNewTab(pane: PaneStore): string {
  pane.tabs.pinTab(pane.tabs.activeTabId()!);
  flush();
  pane.tabs.snapshotActiveTab();
  const id = pane.tabs.openTab({ name: "New Tab", kind: "file", path: "" }, "root");
  pane.setSelectedFile(null);
  pane.setHtml("");
  pane.setFrontmatter(null);
  pane.setEditorContent("");
  pane.setSavedContent("");
  pane.setEditorMode("preview");
  flush();
  return id;
}

function mount(docs: { doc: Doc; mode: EditorMode }[]) {
  const state = createRoot((stop) => {
    dispose = stop;
    return createAppState({
      applyTheme: () => {},
      convertAdoc: async ({ fileContent }) => ({ html: fileContent, frontmatter: null }),
      convertMarkdown: async ({ fileContent }) => {
        conversions += 1;
        await held;
        return { html: fileContent, frontmatter: null };
      },
      getStoredTheme: () => "system",
    });
  });
  const manager = state.paneManager;
  if (docs.length > 1) manager.splitFromActive();
  flush();
  docs.forEach(({ doc, mode }, index) => show(manager.panes()[index]!, doc, mode));
  manager.setActivePane(0);
  flush();
  render(() => (
    <For each={manager.panes()}>
      {(pane, index) => (
        <PaneView
          pane={pane} state={state} paneIndex={index()} showToolbar
          isActive={manager.activePaneIndex() === index()}
          onActivate={() => manager.setActivePane(index())}
        />
      )}
    </For>
  ));
  flush();
  return { state, pane: manager.panes()[0]!, panes: manager.panes() };
}

const paneAt = (index = 0) => document.querySelector<HTMLElement>(`[data-pane-index="${index}"]`)!;
const BARS = { editor: ".search-overlay-editor", preview: ".search-overlay-preview" } as const;
type Bar = keyof typeof BARS;
const bar = (which: Bar, index = 0) => paneAt(index).querySelector<HTMLElement>(BARS[which])!;
const field = (which: Bar, index = 0) => bar(which, index).querySelector("input")!;
const counter = (which: Bar, index = 0) => bar(which, index).querySelector(".search-count")!.textContent!.trim();
const pressed = (which: Bar, name: string) =>
  bar(which).querySelector(`button[aria-label="${name}"]`)!.getAttribute("aria-pressed");
const MARKS = { editor: ".cm-search-match", preview: "mark.search-highlight" } as const;
const marks = (which: Bar, index = 0) =>
  Array.from(paneAt(index).querySelectorAll(MARKS[which]), (mark) => mark.textContent);
/** The block with the current result. */
const current = (which: Bar) =>
  paneAt().querySelector(which === "editor" ? ".cm-search-match-active" : "mark.search-active")
    ?.closest(".cm-line, p, td, pre, li")?.textContent;

function type(which: Bar, term: string, index = 0) {
  fireEvent.input(field(which, index), { target: { value: term } });
  flush();
}
function press(which: Bar, name: string) {
  fireEvent.click(bar(which).querySelector(`button[aria-label="${name}"]`)!);
  flush();
}
async function search(view: ReturnType<typeof mount>, which: Bar, term: string) {
  if (which === "editor") view.state.setEditorSearchOpen(true);
  else view.state.setPreviewSearchOpen(true);
  flush();
  type(which, term);
  await settled();
}
function mode(pane: PaneStore, next: EditorMode) {
  pane.setEditorMode(next);
  flush();
}
/** A press of Escape where `target` is, or on the page. */
function escape(target: Element = document.body) {
  const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  flush();
  return event;
}

describe("the search of a pane comes back with it (MRK-78, MRK-117)", () => {
  it.each(["editor", "preview"] as const)("a New Tab opened and closed: the bar of the %s", async (which) => {
    const view = mount([{ doc: NOTES, mode: "split" }]);
    await search(view, which, "Needle");
    press(which, "Ignore accents");
    await settled();
    press(which, "Next");
    expect(counter(which)).toBe("2/3");
    const notes = view.pane.tabs.activeTabId()!;
    const before = field(which);

    const empty = openNewTab(view.pane);
    expect(bar(which)).toBeNull();
    scrolls = 0;
    view.pane.tabs.closeTab(empty);
    flush();
    expect(view.pane.tabs.activeTabId()).toBe(notes);
    await settled();

    expect(field(which)).not.toBe(before);
    expect(bar(which).classList.contains("search-overlay-hidden")).toBe(false);
    expect(field(which).value).toBe("Needle");
    expect([pressed(which, "Ignore case"), pressed(which, "Ignore accents")]).toEqual(["true", "false"]);
    expect(counter(which)).toBe("2/3");
    expect(marks(which)).toEqual(["needle", "needle", "needle"]);
    expect(current(which)).toBe("needle two");
    expect(scrolls).toBe(0);
  });

  it("the preview taken away by Edit comes back with its search", async () => {
    const view = mount([{ doc: NOTES, mode: "preview" }]);
    await search(view, "preview", "needle");
    mode(view.pane, "edit");
    expect(bar("preview")).toBeNull();
    scrolls = 0;
    mode(view.pane, "preview");
    await settled();
    expect(field("preview").value).toBe("needle");
    expect(counter("preview")).toBe("1/3");
    expect(marks("preview")).toHaveLength(3);
    expect(scrolls).toBe(0);
  });

  it.each([
    ["an HTML file", "page.html"],
    ["a PDF", "paper.pdf"],
  ])("%s has no bar, leaves Escape alone and gives the search back", async (_what, name) => {
    const view = mount([{ doc: NOTES, mode: "preview" }]);
    const { tabs } = view.pane;
    const notes = tabs.activeTabId()!;
    tabs.pinTab(notes);
    await search(view, "preview", "needle");
    press("preview", "Next");
    tabs.snapshotActiveTab();
    show(view.pane, { name, text: "<p>needle</p>", html: "<p>needle</p>" }, "preview");
    expect(bar("preview")).toBeNull();
    expect(escape().defaultPrevented).toBe(false);
    expect(view.state.previewSearchOpen()).toBe(true);
    activate(view.pane, notes, NOTES);
    await settled();
    expect([field("preview").value, counter("preview")]).toEqual(["needle", "2/3"]);
  });

  it("reader mode: the search comes back, follows an edit and closes with Escape", async () => {
    const view = mount([{ doc: NOTES, mode: "preview" }]);
    view.state.setReaderMode(true);
    await search(view, "preview", "needle");
    mode(view.pane, "edit");
    mode(view.pane, "preview");
    view.pane.setHtml("<p>needle</p>");
    flush();
    await settled();
    expect([field("preview").value, counter("preview")]).toEqual(["needle", "1/1"]);
    escape();
    expect(view.state.previewSearchOpen()).toBe(false);
  });

  it("the editor hidden by Preview keeps its search", async () => {
    const view = mount([{ doc: NOTES, mode: "split" }]);
    await search(view, "editor", "needle");
    press("editor", "Next");
    mode(view.pane, "preview");
    mode(view.pane, "split");
    await settled();
    expect([field("editor").value, counter("editor")]).toEqual(["needle", "2/3"]);
  });

  it("each pane and each bar has its own term", async () => {
    const view = mount([{ doc: NOTES, mode: "split" }, { doc: OTHER, mode: "split" }]);
    // MRK-73: the bars open per pane; each pane's own bar takes the term typed on it.
    for (const pane of view.panes) {
      pane.editorSearch.setOpen(true);
      pane.previewSearch.setOpen(true);
    }
    flush();
    type("editor", "one");
    type("preview", "two");
    type("editor", "a needle", 1);
    type("preview", "needle", 1);
    for (const pane of view.panes) mode(pane, "edit");
    for (const pane of view.panes) mode(pane, "split");
    await settled();
    expect([field("editor").value, field("preview").value]).toEqual(["one", "two"]);
    expect([field("editor", 1).value, field("preview", 1).value]).toEqual(["a needle", "needle"]);
    expect([counter("preview"), counter("preview", 1)]).toEqual(["1/1", "1/2"]);
  });

  it.each(["editor", "preview"] as const)("another document keeps the term of the %s and starts at its first result", async (which) => {
    const view = mount([{ doc: OTHER, mode: "split" }]);
    const { tabs } = view.pane;
    const other = tabs.activeTabId()!;
    tabs.pinTab(other);
    flush();
    tabs.snapshotActiveTab();
    show(view.pane, NOTES, "split");
    await search(view, which, "needle");
    press(which, "Next");
    press(which, "Next");
    expect(counter(which)).toBe("3/3");
    activate(view.pane, other, OTHER);
    await settled();
    expect(field(which).value).toBe("needle");
    expect(counter(which)).toBe("1/2");
    expect(current(which)).toBe("a needle");
  });

  it.each([
    ["the folder closed", (view: ReturnType<typeof mount>) => view.state.removeRoot("root")],
    ["the workspace emptied", (view: ReturnType<typeof mount>) => view.state.resetState()],
  ])("%s takes the term and the bars with it", async (_how, leave) => {
    const view = mount([{ doc: NOTES, mode: "split" }]);
    await search(view, "preview", "needle one");
    await search(view, "editor", "needle two");
    leave(view);
    flush();
    expect([view.state.previewSearchOpen(), view.state.editorSearchOpen()]).toEqual([false, false]);
    show(view.pane, OTHER, "split");
    view.state.setEditorSearchOpen(true);
    view.state.setPreviewSearchOpen(true);
    flush();
    expect([field("editor").value, field("preview").value]).toEqual(["", ""]);
  });
});

describe("the results are those of the text on the screen (MRK-203)", () => {
  /** What a conversion that ended writes. */
  function convert(pane: PaneStore, html: string) {
    pane.setHtml(html);
    flush();
  }

  it.each([
    ["before the current result", "<p>needle zero</p><p>new text</p><p>needle one</p><p>needle two</p><p>needle three</p>", "3/4", "needle two"],
    ["after it", "<p>needle one</p><p>needle two</p><p>needle three</p><p>needle four</p>", "2/4", "needle two"],
    ["on it", "<p>needle one</p><p>two</p><p>needle three</p>", "2/2", "needle three"],
  ])("an edit %s keeps the nearest result and the scroll", async (_where, html, count, block) => {
    const view = mount([{ doc: NOTES, mode: "split" }]);
    await search(view, "preview", "needle");
    press("preview", "Next");
    expect(current("preview")).toBe("needle two");
    const content = paneAt().querySelector<HTMLElement>(".content")!;
    content.scrollTop = 40;
    scrolls = 0;
    convert(view.pane, html);
    await settled();
    expect(marks("preview")).toHaveLength(Number(count.split("/")[1]));
    expect(counter("preview")).toBe(count);
    expect(current("preview")).toBe(block);
    expect(scrolls).toBe(0);
    expect(content.scrollTop).toBe(40);
  });

  it("typing in the editor keeps the nearest result of its bar", async () => {
    const view = mount([{ doc: NOTES, mode: "edit" }]);
    await search(view, "editor", "needle");
    press("editor", "Next");
    expect(current("editor")).toBe("needle two");
    const api = (view.pane as PaneStore & { editorApi: EditorApi }).editorApi;
    api.replaceRange(0, 0, "needle zero\n");
    await settled();
    expect(counter("editor")).toBe("3/4");
    expect(current("editor")).toBe("needle two");
    const text = EditorView.findFromDOM(paneAt())!.state.doc.toString();
    api.replaceRange(0, text.length, "nothing");
    await settled();
    expect([counter("editor"), marks("editor")]).toEqual(["0/0", []]);
  });

  it("the file read again from the disk starts the editor at its first result", async () => {
    const view = mount([{ doc: NOTES, mode: "edit" }]);
    await search(view, "editor", "needle");
    press("editor", "Next");
    press("editor", "Next");
    expect(counter("editor")).toBe("3/3");
    // What file-loader.ts writes when the file changed on the disk.
    const text = "needle zero\nneedle one\nneedle two\nneedle three";
    view.pane.setEditorContent(text);
    view.pane.setSavedContent(text);
    flush();
    await settled();
    expect(EditorView.findFromDOM(paneAt())!.state.doc.toString()).toBe(text);
    expect([counter("editor"), current("editor")]).toEqual(["1/4", "needle zero"]);
  });

  it("no result, and then results again", async () => {
    const view = mount([{ doc: NOTES, mode: "split" }]);
    await search(view, "preview", "needle");
    convert(view.pane, "<p>nothing</p>");
    await settled();
    expect([counter("preview"), marks("preview")]).toEqual(["0/0", []]);
    convert(view.pane, "<p>a needle</p>");
    await settled();
    expect([counter("preview"), marks("preview")]).toEqual(["1/1", ["needle"]]);
  });

  it.each([
    ["a table", "<table><tbody><tr><td>needle</td></tr></tbody></table>"],
    ["a code block", '<pre><code class="language-js">const needle = 1; // needle</code></pre>'],
    ["a formula", '<p><span class="katex"><span class="mord">needle</span></span></p>'],
    ["an AsciiDoc block", '<div class="paragraph"><p>needle</p></div>'],
  ])("the results in %s stay after an edit", async (_what, html) => {
    const view = mount([{ doc: NOTES, mode: "split" }]);
    await search(view, "preview", "needle");
    convert(view.pane, `<p>before</p>${html}`);
    await settled();
    const count = marks("preview").length;
    expect(count).toBe(html.split("needle").length - 1);
    expect(counter("preview")).toBe(`1/${count}`);
    convert(view.pane, `<p>before, edited</p>${html}`);
    await settled();
    expect(marks("preview")).toHaveLength(count);
    expect(counter("preview")).toBe(`1/${count}`);
  });

  it("the results in code stay when its colors come late, as in a long document", async () => {
    const code = (value: string) => `<pre><code class="language-js">const ${value} = 1;</code></pre>`;
    const view = mount([{ doc: NOTES, mode: "split" }]);
    await search(view, "preview", "needle");
    // The pause between two blocks of code, longer than the wait of the bar.
    const wait = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) =>
      wait(run, ms === 0 ? 200 : ms)) as typeof setTimeout);
    convert(view.pane, `<p>needle</p>${code("first")}${code("needle")}`);
    await waitFor(() => expect(marks("preview")).toEqual(["needle", "needle"]));
    expect(paneAt().querySelectorAll("pre .token.keyword")).toHaveLength(1);
    await waitFor(() => expect(paneAt().querySelectorAll("pre .token.keyword")).toHaveLength(2));
    await new Promise((resolve) => wait(resolve, 220));
    await settled();
    expect(marks("preview")).toEqual(["needle", "needle"]);
    expect(counter("preview")).toBe("1/2");
  });

  it("a term typed while the document converts goes to its first result", async () => {
    const view = mount([{ doc: NOTES, mode: "split" }]);
    await search(view, "preview", "one");
    scrolls = 0;
    type("preview", "needle");
    convert(view.pane, "<p>text</p><p>a needle</p><p>needle</p>");
    await settled();
    expect(counter("preview")).toBe("1/2");
    expect(current("preview")).toBe("a needle");
    expect(scrolls).toBe(1);
  });

  it("a conversion that ends after the pane changed document changes no result", async () => {
    const view = mount([{ doc: OTHER, mode: "split" }]);
    const other = view.pane.tabs.activeTabId()!;
    view.pane.tabs.pinTab(other);
    flush();
    view.pane.tabs.snapshotActiveTab();
    show(view.pane, NOTES, "split");
    await search(view, "preview", "needle");
    let release!: () => void;
    held = new Promise((resolve) => { release = resolve; });
    (view.pane as PaneStore & { editorApi: EditorApi }).editorApi.replaceRange(0, 0, "needle needle needle ");
    await waitFor(() => expect(conversions).toBeGreaterThan(0));
    activate(view.pane, other, OTHER);
    await settled();
    expect([counter("preview"), marks("preview")]).toEqual(["1/2", ["needle", "needle"]]);
    release();
    await settled();
    expect([counter("preview"), marks("preview")]).toEqual(["1/2", ["needle", "needle"]]);
    expect(current("preview")).toBe("a needle");
  });

  it("the signs of a regular expression are plain text", async () => {
    const view = mount([{ doc: { ...NOTES, html: "<p>a ( b</p><p>[x</p>" }, mode: "preview" }]);
    await search(view, "preview", "(");
    expect(counter("preview")).toBe("1/1");
    type("preview", "[x");
    await settled();
    expect(marks("preview")).toEqual(["[x"]);
  });
});

describe("Escape closes the bar of the preview from anywhere in the pane (MRK-77)", () => {
  const isOpen = (view: ReturnType<typeof mount>) => view.state.previewSearchOpen();

  it.each([
    ["the page, after a click on the text", () => document.body],
    ["the document", () => paneAt().querySelector(".content")!],
    ["a button of the bar", () => bar("preview").querySelector("button")!],
    ["the toolbar", () => paneAt().querySelector(".content-toolbar button")!],
    ["the editor, whose bar is closed", () => paneAt().querySelector(".cm-content")!],
  ])("with the focus on %s", async (_where, target) => {
    const view = mount([{ doc: NOTES, mode: "split" }]);
    await search(view, "preview", "needle");
    fireEvent.mouseDown(paneAt());
    const event = escape(target());
    expect(isOpen(view)).toBe(false);
    expect(event.defaultPrevented).toBe(true);
    expect(marks("preview")).toEqual([]);
    expect(escape(target()).defaultPrevented).toBe(false);
  });

  it("the bar of the editor closes first when the focus is there", async () => {
    const view = mount([{ doc: NOTES, mode: "split" }]);
    await search(view, "preview", "needle");
    await search(view, "editor", "needle");
    const editor = paneAt().querySelector<HTMLElement>(".cm-content")!;
    editor.focus();
    escape(editor);
    expect([isOpen(view), view.state.editorSearchOpen()]).toEqual([true, false]);
    escape(editor);
    expect(isOpen(view)).toBe(false);
  });

  it("a split: only the pane with the focus answers", async () => {
    const view = mount([{ doc: NOTES, mode: "preview" }, { doc: OTHER, mode: "edit" }]);
    await search(view, "preview", "needle");
    // MRK-73: the bar is of its pane; what answers is the bar's own visibility,
    // read of the pane that has it, not of whichever pane is in use.
    const openOf = () => !bar("preview", 0).classList.contains("search-overlay-hidden");
    escape(paneAt(1).querySelector(".cm-content")!);
    expect(openOf()).toBe(true);
    fireEvent.mouseDown(paneAt(1));
    flush();
    escape();
    expect(openOf()).toBe(true);
    fireEvent.mouseDown(paneAt(0));
    flush();
    escape();
    expect(openOf()).toBe(false);
  });

  it.each([
    ["the page", () => document.body],
    ["the field of the bar of the preview", () => field("preview")],
    ["the field of the bar of the editor", () => field("editor")],
    ["a button of the bar of the editor", () => bar("editor").querySelector("button")!],
  ])("a text being composed on %s keeps its Escape and its Enter", async (_where, target) => {
    const view = mount([{ doc: NOTES, mode: "split" }]);
    await search(view, "preview", "needle");
    await search(view, "editor", "needle");
    (target() as HTMLElement).focus();
    const composed = (key: string, isComposing: boolean) => {
      const event = new KeyboardEvent("keydown", { key, isComposing, bubbles: true, cancelable: true });
      target().dispatchEvent(event);
      flush();
      return event.defaultPrevented;
    };
    expect([composed("Escape", true), composed("Enter", true)]).toEqual([false, false]);
    expect([isOpen(view), view.state.editorSearchOpen()]).toEqual([true, true]);
    expect([counter("preview"), counter("editor")]).toEqual(["1/3", "1/3"]);
    // WebKit sends the last key after the composition ended: isComposing is
    // false there, and only keyCode 229 says whose key it is (MRK-245).
    const ended = (key: string) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      Object.defineProperty(event, "keyCode", { value: 229 });
      target().dispatchEvent(event);
      flush();
      return event.defaultPrevented;
    };
    expect([ended("Escape"), ended("Enter")]).toEqual([false, false]);
    expect([isOpen(view), view.state.editorSearchOpen()]).toEqual([true, true]);
    expect([counter("preview"), counter("editor")]).toEqual(["1/3", "1/3"]);
    // The composition ended: the key is of the bar again.
    expect(composed("Escape", false)).toBe(true);
    expect([isOpen(view), view.state.editorSearchOpen()].filter(Boolean)).toHaveLength(1);
  });

  it("what is out of the pane keeps its Escape", async () => {
    const view = mount([{ doc: NOTES, mode: "preview" }]);
    await search(view, "preview", "needle");
    const outside = document.body.appendChild(document.createElement("button"));
    try {
      escape(outside);
      expect(isOpen(view)).toBe(true);
    } finally {
      outside.remove();
    }
  });

  it("a layer that takes the key first leaves the bar", async () => {
    const view = mount([{ doc: NOTES, mode: "preview" }]);
    await search(view, "preview", "needle");
    const take = (event: Event) => event.preventDefault();
    document.addEventListener("keydown", take, { once: true });
    escape();
    expect(isOpen(view)).toBe(true);
    escape();
    expect(isOpen(view)).toBe(false);
  });

  it("the menu and the viewer of an image close first, and then the bar", async () => {
    const view = mount([{ doc: { ...NOTES, html: '<p>needle <img src="data:image/png;base64,AA=="></p>' }, mode: "preview" }]);
    await search(view, "preview", "needle");
    const openMenu = async () => {
      fireEvent.click(paneAt().querySelector(".doc-body img")!);
      flush();
      expect(document.querySelector(".img-size-menu")).not.toBeNull();
      await settled();
    };
    await openMenu();
    escape();
    expect(document.querySelector(".img-size-menu")).toBeNull();
    expect(isOpen(view)).toBe(true);

    await openMenu();
    fireEvent.click(document.querySelector('.img-size-btn[title^="Zoom"]')!);
    flush();
    expect(document.querySelector('[aria-modal="true"]')).not.toBeNull();
    // Before the viewer takes the focus.
    escape();
    expect(isOpen(view)).toBe(true);
    await waitFor(() => expect(document.querySelector('[aria-modal="true"]')).toBeNull());
    escape();
    expect(isOpen(view)).toBe(false);
  });

  it("a pane in Edit does not close a bar that it does not show", async () => {
    const view = mount([{ doc: NOTES, mode: "preview" }]);
    await search(view, "preview", "needle");
    mode(view.pane, "edit");
    expect(escape(paneAt().querySelector(".cm-content")!).defaultPrevented).toBe(false);
    expect(isOpen(view)).toBe(true);
  });
});

describe("each match once, and the same count in both bars (MRK-337)", () => {
  it("aaa with aa marks one aa and does not duplicate a letter (the reproduction)", async () => {
    const doc: Doc = { name: "aaa.md", text: "aaa", html: "<p>aaa</p>" };
    const view = mount([{ doc, mode: "split" }]);
    await search(view, "preview", "aa");
    expect(marks("preview")).toEqual(["aa"]);
    expect(counter("preview")).toBe("1/1");
    expect(paneAt().querySelector(".doc-body p")!.textContent).toBe("aaa");
    await search(view, "editor", "aa");
    expect(marks("editor")).toEqual(["aa"]);
    expect(counter("editor")).toBe("1/1");
  });

  it("aaaa with aa has two matches, not three", async () => {
    const doc: Doc = { name: "aaaa.md", text: "aaaa", html: "<p>aaaa</p>" };
    const view = mount([{ doc, mode: "split" }]);
    await search(view, "preview", "aa");
    expect(marks("preview")).toEqual(["aa", "aa"]);
    expect(counter("preview")).toBe("1/2");
    await search(view, "editor", "aa");
    expect(marks("editor")).toEqual(["aa", "aa"]);
    expect(counter("editor")).toBe("1/2");
  });

  it("does not change the text of the preview across bold, a link, a line and a diagram", async () => {
    const html = "<p><strong>aa</strong>a <a href=\"x\">aa</a>a</p><p>aaa</p><pre class=\"mermaid\">aaa</pre>";
    const doc: Doc = { name: "mixed.md", text: "aaa aaa\naaa\naaa", html };
    const view = mount([{ doc, mode: "split" }]);
    const before = paneAt().querySelector(".doc-body")!.textContent;
    await search(view, "preview", "aa");
    expect(paneAt().querySelector(".doc-body")!.textContent).toBe(before);
    expect(marks("preview")).toEqual(["aa", "aa", "aa", "aa"]);
    expect(counter("preview")).toBe("1/4");
  });

  it.each([
    ["capital letters", "Needle needle NEEDLE", "needle", 3],
    ["accents", "café CAFÉ cafe", "cafe", 3],
    ["a letter whose small form has another length", "İstanbul istanbul i\u0307stanbul", "istanbul", 3],
  ])("the two bars agree on %s", async (name, text, query, count) => {
    const doc: Doc = { name: "parity.md", text, html: `<p>${text}</p>` };
    const view = mount([{ doc, mode: "split" }]);
    await search(view, "editor", query);
    const editorCount = counter("editor");
    await search(view, "preview", query);
    const previewCount = counter("preview");
    expect(editorCount, name).toBe(`1/${count}`);
    expect(previewCount, name).toBe(editorCount);
    expect(marks("preview"), name).toEqual(marks("editor"));
  });
});
