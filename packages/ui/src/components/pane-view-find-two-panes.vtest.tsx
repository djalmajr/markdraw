// MRK-73: with the app split, each find bar is of its pane alone. The open
// flag, the terms, the results and the keys (Ctrl+F, Enter, Escape) answer to
// the pane they are on — one pane never opens, presses or closes the bar of
// the other. The real PaneViews, Editor and Preview, over the real AppState.
import { createRoot, flush, For } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { EditorView } from "@codemirror/view";
import type { FSEntry } from "@markdraw/core/types.ts";
import type { EditorMode, PaneStore } from "../composables/create-pane-store.ts";
import { createAppState } from "../composables/create-app-state.ts";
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
beforeEach(() => {
  localStorage.clear();
  vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(() => {});
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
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

/** The two panes, each with its document, in Edit & Preview. */
async function mountTwo() {
  const state = createRoot((stop) => {
    dispose = stop;
    return createAppState({
      applyTheme: () => {},
      convertAdoc: async ({ fileContent }) => ({ html: fileContent, frontmatter: null }),
      convertMarkdown: async ({ fileContent }) => ({ html: fileContent, frontmatter: null }),
      getStoredTheme: () => "system",
    });
  });
  const manager = state.paneManager;
  manager.splitFromActive();
  flush();
  show(manager.panes()[0]!, NOTES, "split");
  show(manager.panes()[1]!, OTHER, "split");
  manager.setActivePane(0);
  flush();
  render(() => (
    <For each={manager.panes()}>
      {(pane, index) => (
        <PaneView pane={pane} state={state} paneIndex={index()} showToolbar
          isActive={manager.activePaneIndex() === index()}
          onActivate={() => manager.setActivePane(index())} />
      )}
    </For>
  ));
  flush();
  await settled();
  return { state, manager, panes: manager.panes() };
}

const paneAt = (index: number) => document.querySelector<HTMLElement>(`[data-pane-index="${index}"]`)!;
const BARS = { editor: ".search-overlay-editor", preview: ".search-overlay-preview" } as const;
type Bar = keyof typeof BARS;
const bar = (which: Bar, index: number) => paneAt(index).querySelector<HTMLElement>(BARS[which])!;
const open = (which: Bar, index: number) => !bar(which, index).classList.contains("search-overlay-hidden");
const field = (which: Bar, index: number) => bar(which, index).querySelector("input")!;
const counter = (which: Bar, index: number) => bar(which, index).querySelector(".search-count")!.textContent!.trim();
const findButton = (which: Bar, index: number) => {
  const label = which === "editor" ? "Find in editor" : "Find in preview";
  const found = paneAt(index).querySelector<HTMLElement>(`button[aria-label="${label}"]`);
  if (!found) throw new Error(`no ${label} button in pane ${index}: ${paneAt(index).outerHTML.slice(0, 400)}`);
  return found;
};
const editorOf = (index: number) =>
  EditorView.findFromDOM(paneAt(index).querySelector<HTMLElement>(".cm-editor")!)!;

describe("the find bars with the app split (MRK-73)", () => {
  it("the bar of the editor opens in the pane that asked, alone", async () => {
    await mountTwo();
    findButton("editor", 1).click();
    flush();
    await settled();
    expect([open("editor", 0), open("editor", 1)]).toEqual([false, true]);
    // The buttons of the toolbar say which pane has a bar — each its own,
    // not the one in use.
    expect(findButton("editor", 1).getAttribute("aria-pressed")).toBe("true");
    expect(findButton("editor", 0).getAttribute("aria-pressed")).toBe("false");
    // The bars of the preview know nothing about it.
    expect([open("preview", 0), open("preview", 1)]).toEqual([false, false]);
  });

  it("the bar of the preview opens in the pane that asked, alone", async () => {
    await mountTwo();
    findButton("preview", 0).click();
    flush();
    await settled();
    expect([open("preview", 0), open("preview", 1)]).toEqual([true, false]);
    expect([open("editor", 0), open("editor", 1)]).toEqual([false, false]);
  });

  it("Ctrl+F opens the bar of the pane holding the focus", async () => {
    await mountTwo();
    editorOf(1).focus();
    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    flush();
    await settled();
    expect([open("editor", 0), open("editor", 1)]).toEqual([false, true]);
  });

  it.each([0, 1])("Ctrl+F in the preview of pane %i, the one in use, opens its bar alone", async (index) => {
    const { manager } = await mountTwo();
    manager.setActivePane(index);
    flush();
    findButton("preview", index).focus();
    fireEvent.keyDown(document.activeElement!, { key: "f", ctrlKey: true });
    flush();
    await settled();
    expect([open("preview", 0), open("preview", 1)]).toEqual([index === 0, index === 1]);
    expect([open("editor", 0), open("editor", 1)]).toEqual([false, false]);
  });

  it("Ctrl+F on an open bar closes that bar, whoever is the pane in use", async () => {
    await mountTwo();
    findButton("editor", 1).click();
    flush();
    await settled();
    expect([open("editor", 0), open("editor", 1)]).toEqual([false, true]);
    // Pane 0 is the one in use and has no bar: the key answers to the bar of
    // the pane holding the focus, not to the state of the pane in use.
    field("editor", 1).focus();
    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    flush();
    await settled();
    expect([open("editor", 0), open("editor", 1)]).toEqual([false, false]);
  });

  it("Enter in a bar goes to the next result of its own pane", async () => {
    await mountTwo();
    findButton("editor", 0).click();
    findButton("editor", 1).click();
    flush();
    await settled();
    fireEvent.input(field("editor", 1), { target: { value: "needle" } });
    await settled();
    expect(counter("editor", 1)).toBe("1/2");
    field("editor", 1).focus();
    fireEvent.keyDown(field("editor", 1), { key: "Enter" });
    flush();
    await settled();
    // The other pane's bar did not move, did not search, did not open.
    expect(counter("editor", 1)).toBe("2/2");
    expect(counter("editor", 0)).toBe("0/0");
    expect(open("editor", 0)).toBe(true);
  });

  it("Escape closes the bar of the pane it is in and leaves the other open", async () => {
    await mountTwo();
    findButton("editor", 0).click();
    findButton("editor", 1).click();
    flush();
    await settled();
    expect([open("editor", 0), open("editor", 1)]).toEqual([true, true]);
    field("editor", 1).focus();
    fireEvent.keyDown(field("editor", 1), { key: "Escape", bubbles: true, cancelable: true });
    flush();
    await settled();
    expect([open("editor", 0), open("editor", 1)]).toEqual([true, false]);
    // From the pane's own text, not the field: the key is of the panel the
    // focus is in — the other pane's open bar does not answer to it.
    findButton("editor", 1).click();
    flush();
    await settled();
    expect([open("editor", 0), open("editor", 1)]).toEqual([true, true]);
    editorOf(1).contentDOM.focus();
    fireEvent.keyDown(editorOf(1).contentDOM, { key: "Escape", bubbles: true, cancelable: true });
    flush();
    await settled();
    expect([open("editor", 0), open("editor", 1)]).toEqual([true, false]);
  });

  it("the bar stays with its pane when the other becomes the one in use", async () => {
    const { manager } = await mountTwo();
    findButton("editor", 0).click();
    flush();
    await settled();
    manager.setActivePane(1);
    flush();
    await settled();
    // The bar is not a hat for whichever pane is in use: it is of pane 0.
    expect([open("editor", 0), open("editor", 1)]).toEqual([true, false]);
  });

  it("a search typed in one pane is not on the screen of the other", async () => {
    await mountTwo();
    findButton("editor", 0).click();
    findButton("editor", 1).click();
    flush();
    await settled();
    fireEvent.input(field("editor", 0), { target: { value: "needle" } });
    await settled();
    expect(counter("editor", 0)).toBe("1/3");
    // The marks of the query are of the pane that searched.
    expect(paneAt(0).querySelectorAll(".cm-search-match")).toHaveLength(3);
    expect(paneAt(1).querySelectorAll(".cm-search-match")).toHaveLength(0);
    expect(field("editor", 1).value).toBe("");
  });

  it("the panes joining: the one that stays keeps its own bar, the other's goes with it", async () => {
    const { manager } = await mountTwo();
    findButton("editor", 0).click();
    findButton("editor", 1).click();
    flush();
    await settled();
    fireEvent.input(field("editor", 0), { target: { value: "needle" } });
    fireEvent.input(field("editor", 1), { target: { value: "otherword" } });
    await settled();
    manager.collapseRightPane();
    flush();
    await settled();
    // One pane on the screen; it kept its own bar and its own text.
    expect(document.querySelectorAll("[data-pane-index]")).toHaveLength(1);
    expect(open("editor", 0)).toBe(true);
    expect(field("editor", 0).value).toBe("needle");
    expect(counter("editor", 0)).toBe("1/3");
    // The bar of the pane that went did not come over to the one that stays:
    // with only pane 1 having asked, the collapse takes its bar out of the
    // screen instead of leaving it on the survivor.
    manager.splitFromActive();
    flush();
    await settled();
    show(manager.panes()[1]!, OTHER, "split");
    findButton("editor", 0).click(); // pane 0's bar goes closed first
    flush();
    await settled();
    findButton("editor", 1).click();
    flush();
    await settled();
    expect([open("editor", 0), open("editor", 1)]).toEqual([false, true]);
    manager.collapseRightPane();
    flush();
    await settled();
    expect(document.querySelectorAll("[data-pane-index]")).toHaveLength(1);
    expect(open("editor", 0)).toBe(false);
  });
});
