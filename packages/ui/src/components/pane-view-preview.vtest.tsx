import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@solidjs/testing-library";
import { createRoot, flush } from "solid-js";
import { undoDepth } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { createAppState } from "../composables/create-app-state.ts";

// Keep the real Editor and PaneView. Only the surrounding preview and
// chrome are stubbed so this test can drive CodeMirror's public API.
vi.mock("../lib/dnd/index.ts", () => ({
  useDroppable: () => ({ ref: () => {}, isDropTarget: () => false }),
}));
vi.mock("./preview.tsx", () => ({
  Preview: (props: { html?: string }) => <div data-testid="preview" innerHTML={props.html ?? ""} />,
}));
vi.mock("./content-toolbar.tsx", () => ({ ContentToolbar: () => null }));
vi.mock("./tab-bar.tsx", () => ({ TabBar: () => null }));
vi.mock("./empty-state.tsx", () => ({ EmptyState: () => null }));

import { PaneView } from "./pane-view.tsx";

const disposers: Array<() => void> = [];
afterEach(() => {
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
});

function mountPane(initialContent = "before") {
  let dispose!: () => void;
  const state = createRoot((stop) => {
    dispose = stop;
    return createAppState({
      applyTheme: () => {},
      convertAdoc: async ({ fileContent }) => ({ html: fileContent, frontmatter: null }),
      convertMarkdown: async ({ fileContent }) => ({ html: fileContent, frontmatter: null }),
      getStoredTheme: () => "system",
    });
  });
  disposers.push(dispose);
  const pane = state.paneManager.activePane();
  pane.setSelectedFile({ name: "doc.md", path: "doc.md", kind: "file" });
  pane.setSelectedRootId("root");
  pane.setEditorContent(initialContent);
  pane.setSavedContent(initialContent);
  pane.setHtml(`<p>${initialContent}</p>`);
  pane.setEditorMode("edit");
  flush();
  const rendered = render(() => (
    <>
      <button data-testid="preview-toggle" onClick={() => pane.setEditorMode("preview")}>Preview</button>
      <PaneView pane={pane} state={state} paneIndex={0} isActive={true} showToolbar={true} />
    </>
  ));
  return { ...rendered, state, pane };
}

describe("PaneView Preview keeps the editor history alive", () => {
  it("restores the pre-edit text without recreating the Editor", async () => {
    const { container, pane } = mountPane();
    await waitFor(() => expect(container.querySelector(".cm-editor")).not.toBeNull());
    const panel = container.querySelector<HTMLElement>(".editor-panel")!;
    const editorElement = container.querySelector<HTMLElement>(".cm-editor")!;
    const view = EditorView.findFromDOM(editorElement)!;
    const api = (pane as typeof pane & { editorApi?: {
      replaceRange(from: number, to: number, insert: string): void;
    } }).editorApi!;
    expect(view.state.doc.toString()).toBe("before");
    expect(undoDepth(view.state)).toBe(0);

    // Use the same imperative edit path as the production editor API.
    api.replaceRange(view.state.doc.length, view.state.doc.length, " edited");
    flush();
    expect(view.state.doc.toString()).toBe("before edited");
    expect(undoDepth(view.state)).toBeGreaterThan(0);
    await waitFor(() => expect(pane.html()).toContain("before edited"));

    pane.setEditorMode("preview");
    flush();
    expect(container.querySelector(".editor-panel")).toBe(panel);
    expect(panel.hidden).toBe(true);
    expect(panel.style.display).toBe("none");
    expect(EditorView.findFromDOM(editorElement)).toBe(view);
    expect(container.querySelector('[data-testid="preview"]')?.textContent).toContain("before edited");

    pane.setEditorMode("edit");
    flush();
    expect(container.querySelector(".editor-panel")).toBe(panel);
    expect(panel.hidden).toBe(false);
    expect(EditorView.findFromDOM(editorElement)).toBe(view);
    expect(undoDepth(view.state)).toBeGreaterThan(0);

    const undo = container.querySelector<HTMLButtonElement>('button[aria-label="Undo"]')!;
    expect(undo.getAttribute("aria-disabled")).toBe("false");
    fireEvent.click(undo);
    flush();
    expect(view.state.doc.toString()).toBe("before");
    expect(undoDepth(view.state)).toBe(0);
  });
});

describe("PaneView Preview hides editor input", () => {
  it("does not type into the hidden editor after a keyboard tab switch", async () => {
    let dispose!: () => void;
    const state = createRoot((stop) => {
      dispose = stop;
      return createAppState({
        applyTheme: () => {},
        convertAdoc: async ({ fileContent }) => ({ html: fileContent, frontmatter: null }),
        convertMarkdown: async ({ fileContent }) => ({ html: fileContent, frontmatter: null }),
        getStoredTheme: () => "system",
      });
    });
    disposers.push(dispose);
    const pane = state.paneManager.activePane();
    const a = { name: "a.md", path: "a.md", kind: "file" as const };
    const b = { name: "b.md", path: "b.md", kind: "file" as const };
    pane.tabs.openTab(a, "root");
    pane.setSelectedFile(a);
    pane.setSelectedRootId("root");
    pane.setEditorContent("A before");
    pane.setSavedContent("A before");
    pane.setHtml("<p>A before</p>");
    pane.setEditorMode("edit");
    const bId = pane.tabs.openTab(b, "root", { background: true });
    pane.tabs.updateTabContent(bId, {
      editorContent: "A before edited",
      savedContent: "A before edited",
      html: "<p>A before edited</p>",
      editorMode: "preview",
    });
    flush();
    const { container } = render(() => (
      <PaneView pane={pane} state={state} paneIndex={0} isActive={true} showToolbar={true} />
    ));
    await waitFor(() => expect(container.querySelector(".cm-editor")).not.toBeNull());
    const view = EditorView.findFromDOM(container.querySelector<HTMLElement>(".cm-editor")!)!;
    const api = (pane as typeof pane & { editorApi?: {
      replaceRange(from: number, to: number, insert: string): void;
    } }).editorApi!;
    api.replaceRange(view.state.doc.length, view.state.doc.length, " edited");
    flush();
    view.focus();
    flush();
    expect(view.hasFocus).toBe(true);

    // This is the tab-store activation used by the desktop tab.next/tab.prev
    // keyboard commands; the second tab is already in Preview mode.
    pane.tabs.activateTab(bId);
    pane.setSelectedFile(b);
    pane.setSelectedRootId("root");
    flush();
    const panel = container.querySelector<HTMLElement>(".editor-panel")!;
    expect(panel.hidden).toBe(true);
    const before = view.state.doc.toString();
    const active = document.activeElement as HTMLElement;
    fireEvent.keyDown(active, { key: "z", ctrlKey: true });
    fireEvent.keyDown(active, { key: "x" });
    fireEvent.keyDown(active, { key: "f", ctrlKey: true });
    flush();
    expect(view.state.doc.toString()).toBe(before);
    expect(state.editorSearchOpen()).toBe(false);
    expect(view.hasFocus).toBe(false);

    // Inert must also stop a later programmatic focus, not merely blur the
    // element that happened to be focused during the mode transition.
    view.focus();
    flush();
    expect(view.hasFocus).toBe(false);
  });

  it("blurs a focused editor on the direct Preview path and ignores its keys", async () => {
    const { container, pane, state } = mountPane();
    await waitFor(() => expect(container.querySelector(".cm-editor")).not.toBeNull());
    const view = EditorView.findFromDOM(container.querySelector<HTMLElement>(".cm-editor")!)!;
    view.focus();
    flush();
    expect(view.hasFocus).toBe(true);
    pane.setEditorMode("preview");
    flush();
    const panel = container.querySelector<HTMLElement>(".editor-panel")!;
    expect(panel.hidden).toBe(true);
    const before = view.state.doc.toString();
    const active = document.activeElement as HTMLElement;
    fireEvent.keyDown(active, { key: "z", ctrlKey: true });
    fireEvent.keyDown(active, { key: "x" });
    fireEvent.keyDown(active, { key: "f", ctrlKey: true });
    flush();
    expect(view.state.doc.toString()).toBe(before);
    expect(state.editorSearchOpen()).toBe(false);
    expect(view.hasFocus).toBe(false);

    pane.setEditorMode("edit");
    flush();
    expect(panel.hasAttribute("inert")).toBe(false);
    view.focus();
    flush();
    expect(view.hasFocus).toBe(true);
  });

  it("does not focus the hidden editor for a scroll-to-line jump", async () => {
    const { container, pane } = mountPane("before\nsecond");
    await waitFor(() => expect(container.querySelector(".cm-editor")).not.toBeNull());
    const view = EditorView.findFromDOM(container.querySelector<HTMLElement>(".cm-editor")!)!;
    const panel = container.querySelector<HTMLElement>(".editor-panel")!;
    const toggle = container.querySelector<HTMLButtonElement>('[data-testid="preview-toggle"]')!;
    toggle.focus();
    fireEvent.click(toggle);
    flush();
    expect(panel.hidden).toBe(true);
    const setScrollToLine = (pane as typeof pane & { setScrollToLine?: (line: number) => void }).setScrollToLine!;
    setScrollToLine(0);
    flush();
    expect(view.hasFocus).toBe(false);
    expect(panel.contains(document.activeElement)).toBe(false);

    // Leaving Preview restores the normal jump behavior in Edit mode.
    pane.setEditorMode("edit");
    flush();
    setScrollToLine(1);
    flush();
    expect(view.hasFocus).toBe(true);
  });

  it("shows imperative edits in Preview instead of hiding them", async () => {
    const { container, pane } = mountPane();
    await waitFor(() => expect(container.querySelector(".cm-editor")).not.toBeNull());
    const view = EditorView.findFromDOM(container.querySelector<HTMLElement>(".cm-editor")!)!;
    pane.setEditorMode("preview");
    flush();
    const api = (pane as typeof pane & { editorApi?: {
      replaceRange(from: number, to: number, insert: string): void;
      proposeDiff(find: string, replace: string): { ok: boolean; message: string };
      undoNearestDiff(): void;
    } }).editorApi!;
    api.replaceRange(0, 0, "x");
    await waitFor(() => expect(
      container.querySelector('[data-testid="preview"]')?.textContent,
    ).toContain("xbefore"));
    expect(view.state.doc.toString()).toBe("xbefore");
    expect(pane.editorContent()).toBe("xbefore");

    expect(api.proposeDiff("xbefore", "ybefore").ok).toBe(true);
    await waitFor(() => expect(
      container.querySelector('[data-testid="preview"]')?.textContent,
    ).toContain("ybefore"));
    expect(view.state.doc.toString()).toBe("ybefore");
    api.undoNearestDiff();
    await waitFor(() => expect(
      container.querySelector('[data-testid="preview"]')?.textContent,
    ).toContain("xbefore"));
    expect(view.state.doc.toString()).toBe("xbefore");
  });
});

describe("PaneView gives a tab its place in the editor once (MRK-261)", () => {
  const KEPT = EditorView.scrollIntoView(3);

  /** A tab shown in Preview whose editor was left at `KEPT`. */
  async function mountKept() {
    const { container, pane } = mountPane("one\ntwo\nthree");
    const id = pane.tabs.openTab({ name: "doc.md", path: "doc.md", kind: "file" }, "root");
    pane.tabs.updateTabContent(id, { editorContent: "one\ntwo\nthree", savedContent: "one\ntwo\nthree", editorPlace: KEPT });
    pane.setEditorMode("preview");
    flush();
    await waitFor(() => expect(container.querySelector(".cm-editor")).not.toBeNull());
    const view = EditorView.findFromDOM(container.querySelector<HTMLElement>(".cm-editor")!)!;
    const dispatch = vi.spyOn(view, "dispatch");
    const setMode = async (mode: "edit" | "preview") => {
      pane.setEditorMode(mode);
      flush();
      await Promise.resolve();
    };
    return { pane, id, setMode, given: () => dispatch.mock.calls.filter(([spec]) => (spec as { effects?: unknown }).effects === KEPT).length };
  }

  it("when the editor appears, and not again when the person comes back to it", async () => {
    const { setMode, given } = await mountKept();
    await Promise.resolve();
    expect(given()).toBe(0);
    await setMode("edit");
    expect(given()).toBe(1);
    await setMode("preview");
    await setMode("edit");
    expect(given()).toBe(1);
  });

  it("not over a jump to a line asked for in Preview", async () => {
    const { pane, setMode, given } = await mountKept();
    (pane as typeof pane & { setScrollToLine?: (line: number) => void }).setScrollToLine!(1);
    flush();
    await setMode("edit");
    expect(given()).toBe(0);
  });

  it("a snapshot leaves the place of an editor that was not shown alone, and then takes the last it showed", async () => {
    const { pane, id, setMode } = await mountKept();
    pane.tabs.snapshotActiveTab();
    flush();
    expect(pane.tabs.getTab(id)).toMatchObject({ editorPlace: KEPT });
    await setMode("edit");
    const shown = pane.tabs.placeOf(id).editorPlace;
    expect(shown).toBeDefined();
    expect(shown).not.toBe(KEPT);
    await setMode("preview");
    pane.tabs.snapshotActiveTab();
    flush();
    expect(pane.tabs.getTab(id)?.editorPlace).toEqual(shown);
  });
});
