// MRK-207 in the host without a split handler — the browser extension's shell:
// the toolbar's "Split editor" opens the document of the pane in use in the
// new pane through `onLoadFile`, the way a click in the tree opens it; a draft
// leaves the new pane empty. The whole desktop app is in
// desktop-split-opens-document.vtest.tsx.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createComponent, flush } from "solid-js";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import type { FSEntry, WorkspaceRoot } from "@markdraw/core/types.ts";
import { createAppState } from "../composables/create-app-state.ts";
import { AppShell } from "./app-shell.tsx";

const README: FSEntry = { name: "README.md", path: "README.md", kind: "file" };
const root = (id: string): WorkspaceRoot => ({ id, name: id.slice(1), collapsed: false, entries: [README] });

let unmount: (() => void) | undefined;

beforeEach(() => localStorage.clear());
afterEach(() => {
  unmount?.();
  unmount = undefined;
  cleanup();
  localStorage.clear();
});

/** The shell with `documentRoot` open on the screen; `scratch` opens a draft instead. */
async function mountShell(documentRoot: string | null, opts: { scratch?: boolean } = {}) {
  const onLoadFile = vi.fn();
  let state!: ReturnType<typeof createAppState>;
  const { unmount: up } = render(() => {
    state = createAppState({
      applyTheme: () => {},
      convertAdoc: async () => ({ html: "", frontmatter: null }),
      convertMarkdown: async () => ({ html: "", frontmatter: null }),
      getStoredTheme: () => "system",
    });
    return createComponent(AppShell, {
      state,
      showToolbar: true,
      hasRoot: documentRoot !== null,
      showSidebar: true,
      showNavButtons: true,
      showEditorTabs: true,
      toolbarFilePath: null,
      toolbarRootName: "",
      onGoBack: vi.fn(),
      onGoForward: vi.fn(),
      onNavigate: vi.fn(),
      onLoadFile,
      onOpenFolder: vi.fn(),
    });
  });
  unmount = up;
  if (documentRoot !== null) {
    state.addRoot(root(documentRoot));
    const pane = state.paneManager.activePane();
    pane.tabs.openTab(README, documentRoot);
    pane.setSelectedFile(README);
    pane.setSelectedRootId(documentRoot);
  }
  if (opts.scratch) {
    const pane = state.paneManager.activePane();
    const draft: FSEntry = { name: "Untitled-1.md", path: "scratch://Untitled-1.md", kind: "file" };
    pane.tabs.openTab(draft, "__scratch__");
    pane.setSelectedFile(draft);
    pane.setSelectedRootId("__scratch__");
  }
  flush();
  return { state, onLoadFile };
}

const settle = async () => {
  flush();
  await Promise.resolve();
  flush();
};

const splitButton = () => document.querySelector<HTMLElement>("[aria-label='Split editor']")!;
const panes = () => document.querySelectorAll(".pane-view").length;

async function click(el: HTMLElement) {
  fireEvent.pointerDown(el, { button: 0, pointerType: "mouse" });
  fireEvent.pointerUp(el, { button: 0, pointerType: "mouse" });
  fireEvent.click(el);
  await settle();
}

describe("the shell without a split handler opens the document in the new pane (MRK-207)", () => {
  it("Split editor asks the host to open the document of the pane in use", async () => {
    const { state, onLoadFile } = await mountShell("/one");

    await click(splitButton());

    expect(panes()).toBe(2);
    // The open goes through the host, as a click in the tree would:
    // the real host loads the document into the active (new) pane.
    expect(onLoadFile).toHaveBeenCalledWith(README, "/one");
    expect(state.paneManager.activePane()).toBe(state.paneManager.panes()[1]);
  });

  it("the draft opens no document: the new pane stays empty, and the button again gives one pane", async () => {
    const { state, onLoadFile } = await mountShell("/one", { scratch: true });

    await click(splitButton());

    expect(panes()).toBe(2);
    expect(onLoadFile).not.toHaveBeenCalled();

    // The pressed button closes the split back to one pane.
    await click(splitButton());
    expect(panes()).toBe(1);
    expect(state.paneManager.panes().length).toBe(1);
  });
});
