// MRK-181 — what the app shell tells the tree and the chat about the document on
// the screen, by its path and its own folder. Here the host opens nothing, so a
// click shows only what the shell does with it; the whole app is in
// desktop-open-document.vtest.tsx.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flush } from "solid-js";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import type { FSEntry, WorkspaceRoot } from "@markdraw/core/types.ts";
import { createAppState } from "../composables/create-app-state.ts";
import { AppShell } from "./app-shell.tsx";

const README: FSEntry = { name: "README.md", path: "README.md", kind: "file" };
const root = (id: string): WorkspaceRoot => ({ id, name: id.slice(1), collapsed: false, entries: [README] });

let scrolled: string[];
const label = (el: HTMLElement) => `${el.dataset.rootId}/${el.dataset.path}`;

beforeEach(() => {
  localStorage.clear();
  scrolled = [];
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains("tree-item")) scrolled.push(label(this));
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

const settle = async () => {
  flush();
  await Promise.resolve();
  flush();
};

/** README.md of `documentRoot` on the screen, with `selected` chosen in the tree. */
async function mountShell(roots: string[], documentRoot: string, selected: string) {
  let state!: ReturnType<typeof createAppState>;
  const onLoadFile = vi.fn();
  const { container } = render(() => {
    state = createAppState({
      applyTheme: () => {},
      convertAdoc: async () => ({ html: "", frontmatter: null }),
      convertMarkdown: async () => ({ html: "", frontmatter: null }),
      getStoredTheme: () => "system",
    });
    return (
      <AppShell
        state={state} showToolbar hasRoot showEditorTabs showNavButtons showSidebar
        toolbarFilePath={null} toolbarRootName=""
        onGoBack={vi.fn()} onGoForward={vi.fn()} onLoadFile={onLoadFile} onOpenFolder={vi.fn()}
      />
    );
  });
  for (const id of roots) state.addRoot(root(id));
  const pane = state.paneManager.activePane();
  pane.tabs.openTab(README, documentRoot);
  pane.setSelectedFile(README);
  pane.setSelectedRootId(selected);
  pane.setEditorContent("# README");
  await settle();
  const rows = () => [...container.querySelectorAll<HTMLElement>(".tree-item")];
  return {
    state,
    onLoadFile,
    marked: () => rows().filter((el) => el.classList.contains("selected")).map(label),
    async click(path: string) {
      fireEvent.click(rows().find((el) => label(el) === path)!);
      await settle();
    },
  };
}

describe("the open document, by its path and its folder", () => {
  it.each([
    { roots: ["/a", "/b"], document: "/a", selected: "/b" },
    { roots: ["/b", "/a"], document: "/a", selected: "/b" },
    { roots: ["/a", "/b"], document: "/a", selected: "/a" },
  ])("$document/README.md is marked and scrolled to, with $selected selected, in $roots", async ({ roots, document, selected }) => {
    const shell = await mountShell(roots, document, selected);
    expect(shell.marked()).toEqual([`${document}/README.md`]);
    expect(scrolled).toEqual([`${document}/README.md`]);
  });

  it("a document whose folder is closed marks no row and scrolls to none", async () => {
    const shell = await mountShell(["/b"], "/a", "/b");
    expect(shell.marked()).toEqual([]);
    expect(scrolled).toEqual([]);
  });

  it("marks no row once the folder of the document closes", async () => {
    const shell = await mountShell(["/a", "/b"], "/a", "/b");
    shell.state.removeRoot("/a");
    shell.state.paneManager.activePane().setSelectedFile(README);
    await settle();
    expect(shell.marked()).toEqual([]);
  });

  it("the chip taken out comes back by a click on the open file, and not on its twin in the other folder", async () => {
    const shell = await mountShell(["/a", "/b"], "/a", "/b");
    shell.state.dismissActiveFileContext();
    flush();
    await shell.click("/b/README.md");
    expect(shell.onLoadFile).toHaveBeenLastCalledWith(README, "/b");
    expect(shell.state.activeFileContext()).toBeNull();
    await shell.click("/a/README.md");
    expect(shell.onLoadFile).toHaveBeenLastCalledWith(README, "/a");
    expect(shell.state.activeFileContext()).toEqual({ label: "README.md", path: "README.md", rootId: "/a" });
  });
});
