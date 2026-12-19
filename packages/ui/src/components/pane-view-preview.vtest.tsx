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

describe("PaneView Preview keeps the editor history alive", () => {
  it("restores the pre-edit text without recreating the Editor", async () => {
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
    pane.setEditorContent("before");
    pane.setSavedContent("before");
    pane.setHtml("<p>before</p>");
    pane.setEditorMode("edit");
    flush();

    const { container } = render(() => (
      <PaneView pane={pane} state={state} paneIndex={0} isActive={true} showToolbar={true} />
    ));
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
