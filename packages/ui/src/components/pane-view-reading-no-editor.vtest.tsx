// MRK-196, MRK-444 — the guarding half of the mode fix: while the working
// buffer of the tab has not been read, no editor is mounted, and a file that
// fails to open still shows its error in the preview path. The real
// `PaneView` on the real app state; the `effectivePaneEditorMode` rule of
// `needsLoad` is what keeps this true (the toolbar stopped reading that rule,
// the panel still does), and the test is red when the rule is taken out.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@solidjs/testing-library";
import { createRoot, flush } from "solid-js";
import { createAppState } from "../composables/create-app-state.ts";

// Keep the real PaneView. Only the surrounding preview and chrome are
// stubbed, as in pane-view-preview.vtest.tsx.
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

const DOC = { name: "doc.md", path: "doc.md", kind: "file" as const };
const disposers: Array<() => void> = [];
afterEach(() => {
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
});

/** The pane of a tab that came back from the session with its text not read. */
function mountReading() {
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
  const id = pane.tabs.openTab(DOC, "root");
  pane.setSelectedFile(DOC);
  pane.setSelectedRootId("root");
  pane.tabs.markTabNeedsLoad(id);
  // The person works in Edit: the mode of the pane says edit, and the panel
  // still must not mount an editor on a buffer that has no text yet.
  pane.setEditorMode("edit");
  flush();
  return { state, pane, id, rendered: render(() => (
    <PaneView pane={pane} state={state} paneIndex={0} isActive={true} showToolbar={true} />
  )) };
}

describe("no editor before the text (MRK-196)", () => {
  it("mounts no editor and keeps the preview path while the tab is read", () => {
    const { rendered } = mountReading();
    // No editor of any kind on the screen: no editor panel, no CodeMirror.
    expect(rendered.container.querySelector(".editor-panel")).toBeNull();
    expect(rendered.container.querySelector(".cm-editor")).toBeNull();
    // The preview path, which is what shows the loading and the error, is on.
    expect(rendered.container.querySelector(".preview-panel")).not.toBeNull();
  });

  it("a file that fails to open still shows its error", () => {
    const { pane, rendered } = mountReading();
    // The loader's own publication for a failed open: the error html over a
    // tab that keeps `needsLoad` (it has no buffer to keep).
    pane.setHtml('<div class="error">Error converting file: boom</div>');
    flush();
    const preview = rendered.container.querySelector<HTMLElement>(".preview-panel");
    expect(preview).not.toBeNull();
    expect(preview!.querySelector(".error")?.textContent).toContain("boom");
    expect(rendered.container.querySelector(".editor-panel")).toBeNull();
  });

  it("the editor comes when the text comes", () => {
    const { pane, id, rendered } = mountReading();
    pane.tabs.updateTabContent(id, {
      editorContent: "hello",
      savedContent: "hello",
      html: "<p>hello</p>",
      needsLoad: false,
    });
    flush();
    // The mode of the pane (edit) now rules: the panel is on the screen.
    expect(rendered.container.querySelector(".editor-panel")).not.toBeNull();
  });
});
