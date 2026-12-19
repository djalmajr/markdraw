import { afterEach, describe, expect, it, vi } from "vitest";
import { flush } from "solid-js";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import type { WorkspaceRoot } from "@markdraw/core/types.ts";
import { createAppState } from "../composables/create-app-state.ts";
import { AppShell } from "./app-shell.tsx";

afterEach(cleanup);

// MRK-116 review F1 regression — the expansion store AND its prune belong
// to the host, not the tree. Closing the LAST workspace empties the roots,
// which makes `showSidebar` false (apps/desktop/src/app.tsx derives it the
// same way: `state.sidebarVisible() && rootPaths().size > 0`) and unmounts
// FileTree while AppShell stays mounted. A tree-owned prune died with the
// unmounted tree, so the host-owned map kept the closed root's entry and
// reopening the same folder (root ids ARE the folder path —
// apps/desktop/src/lib/folder.ts, `id: path`) rendered the old expansion.
// These tests go through the mounted AppShell: the close/reopen drive the
// real app state, and the obligation is asserted on the DOM.
const ROOT: WorkspaceRoot = {
  id: "/vault",
  name: "vault",
  collapsed: false,
  entries: [
    {
      name: "notes",
      path: "notes",
      kind: "directory",
      children: [
        { name: "a.md", path: "notes/a.md", kind: "file" },
        { name: "b.md", path: "notes/b.md", kind: "file" },
      ],
    },
  ],
};

function mountShell() {
  let state!: ReturnType<typeof createAppState>;
  const view = render(() => {
    // The state is created inside the render callback so its onSettled
    // cleanups live under the component owner (disposed by cleanup()).
    state = createAppState({
      applyTheme: () => {},
      convertAdoc: async () => ({ html: "", frontmatter: null }),
      convertMarkdown: async () => ({ html: "", frontmatter: null }),
      getStoredTheme: () => "system",
    });
    return (
      <AppShell
        state={state}
        showToolbar
        showWindowControls={false}
        windowFrameToolbar
        hasRoot={state.roots().size > 0}
        showEditorTabs
        showNavButtons
        showSidebar={state.sidebarVisible() && state.roots().size > 0}
        toolbarFilePath={null}
        toolbarRootName=""
        onGoBack={vi.fn()}
        onGoForward={vi.fn()}
        onLoadFile={vi.fn()}
        onOpenFolder={vi.fn()}
      />
    );
  });
  return { ...view, getState: () => state };
}

function expandNotes(container: HTMLElement): void {
  const notes = container.querySelector<HTMLElement>('.tree-item.directory[data-path="notes"]')!;
  expect(notes, "the notes directory renders").toBeTruthy();
  // Expansion is the chevron's job (a row click only selects).
  fireEvent.click(notes.querySelector<HTMLElement>(".tree-chevron")!);
  flush();
}

describe("expansion lifecycle through the mounted host (MRK-116 review F1)", () => {
  it("drops the last closed root's expansion; reopening the same folder starts collapsed", () => {
    const { container, getState } = mountShell();
    const state = getState();
    state.addRoot(ROOT);
    flush();
    expandNotes(container);
    // Expanded: the child row renders.
    expect(container.querySelector('.tree-item[data-path="notes/a.md"]')).not.toBeNull();

    // Close the LAST workspace: the roots empty, `showSidebar` goes false
    // and the sidebar (with FileTree) unmounts while AppShell stays up.
    state.removeRoot("/vault");
    flush();
    expect(container.querySelector(".file-tree")).toBeNull();

    // Reopen the SAME folder — same root id (root ids ARE the folder path).
    state.addRoot(ROOT);
    flush();
    const notes = container.querySelector<HTMLElement>('.tree-item.directory[data-path="notes"]')!;
    expect(notes, "the reopened root renders").toBeTruthy();
    expect(notes.dataset.expanded).toBe("false");
    expect(container.querySelector('.tree-item[data-path="notes/a.md"]')).toBeNull();
  });

  it("prunes a root closed while the sidebar is hidden; showing and reopening starts collapsed", () => {
    const { container, getState } = mountShell();
    const state = getState();
    state.addRoot(ROOT);
    flush();
    expandNotes(container);
    expect(container.querySelector('.tree-item[data-path="notes/a.md"]')).not.toBeNull();

    // Hide the sidebar by hand (the root stays open), then close the root
    // while the tree is already unmounted.
    state.setSidebarVisible(false);
    flush();
    expect(container.querySelector(".file-tree")).toBeNull();
    state.removeRoot("/vault");
    flush();

    // Show the sidebar again and reopen the same folder: collapsed.
    state.setSidebarVisible(true);
    flush();
    state.addRoot(ROOT);
    flush();
    const notes = container.querySelector<HTMLElement>('.tree-item.directory[data-path="notes"]')!;
    expect(notes, "the reopened root renders").toBeTruthy();
    expect(notes.dataset.expanded).toBe("false");
    expect(container.querySelector('.tree-item[data-path="notes/a.md"]')).toBeNull();
  });
});