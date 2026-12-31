// Escape with "Add to chat" on the screen, on the real AppShell: the button and
// the selected text go first, and what is behind them, the find bars, after.
import { flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@solidjs/testing-library";
import { EditorView } from "@codemirror/view";
import type { FSEntry } from "@markdraw/core/types.ts";
import type { EditorMode, PaneStore } from "../composables/create-pane-store.ts";
import { createAppState } from "../composables/create-app-state.ts";
import { AppShell } from "./app-shell.tsx";
import type { EditorApi } from "./editor.tsx";

// happy-dom dispatches `selectionchange` inside the change of the selection; a
// real browser queues it, and so does this.
let relaying = false;
const queueSelectionChange = (event: Event) => {
  if (relaying) return;
  event.stopImmediatePropagation();
  queueMicrotask(() => {
    relaying = true;
    document.dispatchEvent(new Event("selectionchange"));
    relaying = false;
  });
};

beforeEach(() => {
  localStorage.clear();
  document.addEventListener("selectionchange", queueSelectionChange, true);
  vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(() => {});
  vi.spyOn(EditorView.prototype, "coordsAtPos").mockReturnValue({ left: 1, right: 2, top: 1, bottom: 2 });
});
afterEach(() => {
  cleanup();
  document.removeEventListener("selectionchange", queueSelectionChange, true);
  window.getSelection()?.removeAllRanges();
  vi.restoreAllMocks();
  localStorage.clear();
});

const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, 200));
  flush();
};

function openIn(pane: PaneStore, name: string, text: string, mode: EditorMode) {
  const file: FSEntry = { name, path: name, kind: "file" };
  pane.tabs.openTab(file, "/vault");
  flush();
  pane.setSelectedFile(file);
  pane.setSelectedRootId("/vault");
  pane.setEditorContent(text);
  pane.setSavedContent(text);
  pane.setHtml(`<p>${text}</p>`);
  pane.setEditorMode(mode);
  flush();
}

async function mount({ panes: count = 2, helpOpen = false, onHelpClose = () => {} } = {}) {
  let state!: ReturnType<typeof createAppState>;
  const noop = () => {};
  render(() => {
    state = createAppState({
      applyTheme: noop,
      convertAdoc: async () => ({ html: "", frontmatter: null }),
      convertMarkdown: async ({ fileContent }) => ({ html: `<p>${fileContent}</p>`, frontmatter: null }),
      getStoredTheme: () => "system",
    });
    return (
      <AppShell
        state={state} showToolbar hasRoot showEditorTabs showNavButtons={false} showSidebar={false}
        toolbarFilePath="note.md" toolbarRootName="vault"
        shortcutsHelpOpen={helpOpen} onShortcutsHelpClose={onHelpClose}
        onGoBack={noop} onGoForward={noop} onLoadFile={noop} onOpenFolder={noop}
      />
    );
  });
  const manager = state.paneManager;
  if (count === 2) manager.splitFromActive();
  flush();
  manager.panes().forEach((pane, index) => openIn(pane, `note${index}.md`, "a needle here", "split"));
  manager.setActivePane(0);
  await settle();
  return { state, manager, panes: manager.panes() };
}

const paneAt = (index = 0) => document.querySelector<HTMLElement>(`[data-pane-index="${index}"]`)!;
const editorOf = (index = 0) => EditorView.findFromDOM(paneAt(index).querySelector<HTMLElement>(".cm-editor")!)!;
const button = () => document.querySelector(".selection-popover-btn");
const picked = () => window.getSelection()!.toString();

/** Text of the preview selected with the mouse. */
function selectInPreview(index = 0) {
  const paragraph = paneAt(index).querySelector(".doc-body p")!;
  const range = document.createRange();
  range.selectNodeContents(paragraph);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  fireEvent.mouseUp(paragraph);
  flush();
}
function selectInEditor(index = 0) {
  editorOf(index).dispatch({ selection: { anchor: 2, head: 8 } });
  flush();
}

/** Escape where `target` is. The key is taken when nothing behind sees it free. */
async function escape(target: Element = document.body, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  flush();
  await settle();
  return event.defaultPrevented;
}

type View = Awaited<ReturnType<typeof mount>>;
const bars = ({ state }: View) => [state.editorSearchOpen(), state.previewSearchOpen()];
async function openBars({ state }: View) {
  state.setEditorSearchOpen(true);
  state.setPreviewSearchOpen(true);
  flush();
  await settle();
}
const field = (which: "editor" | "preview") => paneAt().querySelector<HTMLInputElement>(`.search-overlay-${which} input`)!;

describe("Escape with \"Add to chat\" on the screen", () => {
  it("text of the preview: the button and the selection, and then the bar", async () => {
    const view = await mount();
    view.state.setPreviewSearchOpen(true);
    flush();
    await settle();
    selectInPreview();
    expect([button() !== null, picked()]).toEqual([true, "a needle here"]);
    expect(await escape()).toBe(true);
    expect([button(), picked()]).toEqual([null, ""]);
    expect(bars(view)).toEqual([false, true]);
    expect(await escape()).toBe(true);
    expect(bars(view)).toEqual([false, false]);
    expect(await escape()).toBe(false);
  });

  it("with no bar open, one Escape is enough", async () => {
    await mount();
    selectInPreview();
    expect(await escape()).toBe(true);
    expect([button(), picked()]).toEqual([null, ""]);
    expect(await escape()).toBe(false);
  });

  it.each([
    ["the field of the bar of the editor", () => field("editor")],
    ["the field of the bar of the preview", () => field("preview")],
    ["a button of the bar of the editor", () => paneAt().querySelector('.search-overlay-editor button[aria-label="Next"]')!],
    ["the page", () => document.body],
    ["the text", () => editorOf().contentDOM],
  ])("text of the editor, with the focus on %s", async (_where, target) => {
    const view = await mount();
    await openBars(view);
    selectInEditor();
    expect(button()).not.toBeNull();
    (target() as HTMLElement).focus();
    expect(await escape(target())).toBe(true);
    expect(button()).toBeNull();
    const { main } = editorOf().state.selection;
    expect([main.from, main.to]).toEqual([8, 8]);
    expect(bars(view)).toEqual([true, true]);
    await escape(target());
    expect(bars(view).filter(Boolean)).toHaveLength(1);
  });

  it("the selection of the other pane stays", async () => {
    await mount();
    editorOf(1).dispatch({ selection: { anchor: 0, head: 5 } });
    selectInEditor(0);
    await escape();
    expect(button()).toBeNull();
    expect(editorOf(0).state.selection.main.empty).toBe(true);
    const { main } = editorOf(1).state.selection;
    expect([main.from, main.to]).toEqual([0, 5]);
  });

  it("a selection without the button changes nothing: the bar closes", async () => {
    const view = await mount();
    view.state.setPreviewSearchOpen(true);
    flush();
    await settle();
    // Of the pane that is not in use.
    editorOf(1).dispatch({ selection: { anchor: 0, head: 5 } });
    flush();
    expect(button()).toBeNull();
    expect(await escape()).toBe(true);
    expect(bars(view)).toEqual([false, false]);
    const { main } = editorOf(1).state.selection;
    expect([main.from, main.to]).toEqual([0, 5]);
  });

  it("a layer on top closes first, also with the focus in the field of a bar", async () => {
    const onHelpClose = vi.fn();
    const view = await mount({ helpOpen: true, onHelpClose });
    await openBars(view);
    selectInEditor();
    await escape(field("editor"));
    await escape();
    expect(onHelpClose).toHaveBeenCalledTimes(2);
    expect(button()).not.toBeNull();
    expect(bars(view)).toEqual([true, true]);
  });

  it.each(["editor", "preview"] as const)("a layer over the bar of the %s, without the button, leaves the bar", async (which) => {
    const onHelpClose = vi.fn();
    const view = await mount({ helpOpen: true, onHelpClose });
    await openBars(view);
    expect(button()).toBeNull();
    await escape(field(which));
    expect(onHelpClose).toHaveBeenCalledTimes(1);
    expect(bars(view)).toEqual([true, true]);
  });

  it.each([
    ["the page", () => document.body],
    ["the field", () => field("editor")],
  ])("a text being composed keeps its Escape on %s", async (_where, target) => {
    const view = await mount();
    await openBars(view);
    selectInEditor();
    expect(await escape(target(), { isComposing: true })).toBe(false);
    expect(button()).not.toBeNull();
    expect(bars(view)).toEqual([true, true]);
  });
});

describe("the button goes with the document of its text", () => {
  it.each([
    ["another tab", ({ panes }: View) => openIn(panes[0]!, "other.md", "another", "split")],
    ["its tab closed, the only one", ({ panes }: View) => {
      panes[0]!.tabs.closeTab(panes[0]!.tabs.activeTabId()!);
      panes[0]!.setSelectedFile(null);
      flush();
    }],
    ["another tab, with the other pane in use", ({ manager, panes }: View) => {
      manager.setActivePane(1);
      flush();
      openIn(panes[0]!, "other.md", "another", "split");
    }],
  ])("%s", async (_how, leave) => {
    const view = await mount();
    selectInEditor();
    expect(button()).not.toBeNull();
    leave(view);
    await waitFor(() => { flush(); expect(button()).toBeNull(); });
  });
});

describe("the button goes with its text, in the same document", () => {
  const editorApi = ({ panes }: View) => (panes[0] as PaneStore & { editorApi: EditorApi }).editorApi;
  describe.each([1, 2])("with %i pane(s)", (panes) => {
    it.each([
      ["the file changed on the disk", ({ panes: [pane] }: View) => {
        pane!.setEditorContent("all new");
        pane!.setSavedContent("all new");
      }],
      ["the host puts another text in its place", (view: View) => editorApi(view).replaceDocument("a changed here")],
      ["the host adds text above it", (view: View) => editorApi(view).replaceDocument("above\n\na needle here")],
      ["only the preview is on the screen", ({ panes: [pane] }: View) => pane!.setEditorMode("preview")],
    ])("%s", async (_how, change) => {
      const view = await mount({ panes });
      selectInEditor();
      await settle();
      expect(button()).not.toBeNull();
      change(view);
      flush();
      await settle();
      expect(button()).toBeNull();
    });

    it("the editor that comes on the screen beside the preview leaves the button of its text", async () => {
      const view = await mount({ panes });
      view.panes[0]!.setEditorMode("edit");
      flush();
      selectInEditor();
      await settle();
      view.panes[0]!.setEditorMode("split");
      flush();
      await settle();
      expect(button()).not.toBeNull();
    });
  });
});

describe("one pane alone", () => {
  it.each([
    ["the editor", () => selectInEditor(), "needle"],
    ["the preview", () => selectInPreview(), "a needle here"],
  ])("text of %s shows the button, which takes that text to the chat", async (_name, select, text) => {
    const { state } = await mount({ panes: 1 });
    expect(button()).toBeNull();
    select();
    await settle();
    expect(button()).not.toBeNull();
    fireEvent.click(button()!);
    flush();
    expect(state.aiContextItems().map((item) => JSON.stringify(item))).toEqual([expect.stringContaining(text)]);
    expect(button()).toBeNull();
  });

  it("Escape takes the button and the selected text, and then the bar", async () => {
    const view = await mount({ panes: 1 });
    await openBars(view);
    selectInEditor();
    await settle();
    expect(await escape()).toBe(true);
    expect([button(), editorOf().state.selection.main.empty, ...bars(view)]).toEqual([null, true, true, true]);
    await escape();
    expect(bars(view)).toEqual([true, false]);
  });

  it("a step of the search is no selection of the person", async () => {
    const view = await mount({ panes: 1 });
    await openBars(view);
    fireEvent.input(field("editor"), { target: { value: "needle" } });
    editorOf().dispatch({ selection: { anchor: 0, head: 1 } });
    await settle();
    expect(button()).not.toBeNull();
    fireEvent.keyDown(field("editor"), { key: "Enter" });
    await settle();
    const { from, to } = editorOf().state.selection.main;
    expect([from, to]).toEqual([2, 8]);
    expect(button()).toBeNull();
  });

  it("Escape with the focus on the page closes the bar of the preview", async () => {
    const view = await mount({ panes: 1 });
    view.state.setPreviewSearchOpen(true);
    flush();
    await settle();
    expect(await escape()).toBe(true);
    expect(bars(view)).toEqual([false, false]);
  });
});

describe("only the place that loses its text takes away its button (MRK-345)", () => {
  it("[S3] a change on the disk keeps the button of a preview selection made after an editor selection", async () => {
    const view = await mount({ panes: 1 });
    selectInEditor();
    expect(button()).not.toBeNull();
    selectInPreview();
    expect(button()).not.toBeNull();
    // The editor's document changes under its old selection.
    view.panes[0]!.setEditorContent("all new");
    view.panes[0]!.setSavedContent("all new");
    flush();
    await settle();
    expect(button()).not.toBeNull();
    expect(view.state.selectionPopover()).toMatchObject({ source: "preview", text: "a needle here" });
    fireEvent.click(button()!);
    flush();
    expect(view.state.aiContextItems().map((item) => item.content)).toEqual(["a needle here"]);
  });

  it.each(["editor", "preview"] as const)("[S3] the other pane going to Preview keeps a selection in this pane's %s", async (which) => {
    const view = await mount();
    if (which === "editor") selectInEditor(0);
    else selectInPreview(0);
    expect(button()).not.toBeNull();
    view.panes[1]!.setEditorMode("preview");
    flush();
    await settle();
    expect(button()).not.toBeNull();
  });

  it("the button stays with the text of its own pane when another pane is in use", async () => {
    const view = await mount();
    const coords = vi.spyOn(EditorView.prototype, "coordsAtPos").mockImplementation(function (this: EditorView) {
      const top = paneAt(0).contains(this.dom) ? 100 : 300;
      return { left: 50, right: 60, top, bottom: top + 10 };
    });
    try {
      selectInEditor(0);
      view.state.paneManager.setActivePane(1);
      flush();
      selectInEditor(1);
      view.state.paneManager.setActivePane(0);
      flush();
      window.dispatchEvent(new Event("resize"));
      await settle();
      expect(document.querySelector<HTMLElement>(".selection-popover")!.style.top).toBe("316px");
    } finally {
      coords.mockRestore();
    }
  });

  it("[S4] in Edit & Preview, a preview selection stays when the mode changes to Preview", async () => {
    const view = await mount({ panes: 1 });
    selectInPreview();
    expect(button()).not.toBeNull();
    view.panes[0]!.setEditorMode("preview");
    flush();
    await settle();
    expect(button()).not.toBeNull();
    expect(view.state.selectionPopover()).toMatchObject({ source: "preview", text: "a needle here" });
  });

  it("[S1/S2] an editor selection follows the scroll and goes with its end out of the pane, keeping its text", async () => {
    const view = await mount({ panes: 1 });
    const area = paneAt().querySelector<HTMLElement>(".editor-container")!;
    vi.spyOn(area, "getBoundingClientRect").mockReturnValue({
      top: 0, bottom: 400, left: 0, right: 800, width: 800, height: 400,
      x: 0, y: 0, toJSON: () => ({}),
    } as DOMRect);
    const coords = vi.spyOn(EditorView.prototype, "coordsAtPos").mockReturnValue({ left: 100, right: 120, top: 40, bottom: 50 });
    selectInEditor();
    await settle();
    const popover = document.querySelector<HTMLElement>(".selection-popover")!;
    expect(popover.style.top).toBe("56px");
    const text = view.state.selectionPopover()!.text;

    // Scrolling moves the end of the selection down inside the pane.
    coords.mockReturnValue({ left: 100, right: 120, top: 200, bottom: 210 });
    area.dispatchEvent(new Event("scroll"));
    await settle();
    expect(document.querySelector<HTMLElement>(".selection-popover")!.style.top).toBe("216px");
    expect(view.state.selectionPopover()!.text).toBe(text);

    // Past the bottom of the pane's visible area: no button, but the text stays.
    coords.mockReturnValue({ left: 100, right: 120, top: 500, bottom: 510 });
    area.dispatchEvent(new Event("scroll"));
    await settle();
    expect(button()).toBeNull();
    expect(view.state.selectionPopover()!.text).toBe(text);
    fireEvent.click(document.body);
    expect(view.state.aiContextItems()).toHaveLength(0);

    // Scrolling back brings the button with the same text.
    coords.mockReturnValue({ left: 100, right: 120, top: 30, bottom: 40 });
    area.dispatchEvent(new Event("scroll"));
    await settle();
    expect(button()).not.toBeNull();
    fireEvent.click(button()!);
    flush();
    expect(view.state.aiContextItems().map((item) => item.content)).toEqual([text]);
  });
});
