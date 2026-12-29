import { describe, expect, it } from "bun:test";
import { flush } from "solid-js";
import type { FSEntry } from "@markdraw/core/types.ts";
import { installLocalStorageMock } from "@markdraw/core/test-utils.ts";
import { createPaneStore, createSessionRestore } from "./create-pane-store.ts";

// createPaneStore now seeds tableWrap from the stored default, so it
// reads localStorage at construction — provide the mock like the sibling
// store tests do.
installLocalStorageMock();

describe("createPaneStore", () => {
  it("starts with empty content and preview mode", () => {
    const pane = createPaneStore("p0");
    expect(pane.paneId).toBe("p0");
    expect(pane.editorContent()).toBe("");
    expect(pane.savedContent()).toBe("");
    expect(pane.html()).toBe("");
    expect(pane.frontmatter()).toBeNull();
    expect(pane.editorMode()).toBe("preview");
    expect(pane.selectedFile()).toBeNull();
    expect(pane.selectedRootId()).toBeNull();
    expect(pane.loading()).toBe(false);
  });

  it("setters mutate only the pane they are bound to (no cross-pane leakage)", () => {
    // Domain rule: each pane owns its own signals. Mutating one pane
    // must not bleed into the other. Mutation captured: a future
    // refactor that accidentally shared signals via a module-level
    // store would fail this assertion.
    const left = createPaneStore("p0");
    const right = createPaneStore("p1");

    left.setEditorContent("hello");
    flush();
    left.setEditorMode("edit");
    flush();
    left.setLoading(true);

    flush();
    expect(right.editorContent()).toBe("");
    expect(right.editorMode()).toBe("preview");
    expect(right.loading()).toBe(false);
    expect(left.editorContent()).toBe("hello");
    expect(left.editorMode()).toBe("edit");
    expect(left.loading()).toBe(true);
  });

  it("selectedFile carries the FSEntry through unchanged", () => {
    const pane = createPaneStore("p0");
    const entry: FSEntry = { kind: "file", name: "a.md", path: "a.md" };
    pane.setSelectedFile(entry);
    flush();
    expect(pane.selectedFile()).toBe(entry);
    pane.setSelectedFile(null);
    flush();
    expect(pane.selectedFile()).toBeNull();
  });

  it("tableWrap is per-pane: seeded from the stored default, never leaks across panes", () => {
    // Domain rule: split panes own their view prefs — toggling wrap in one
    // pane must not move the other. Mutation captured: reading the wrap
    // flag from a shared AppState signal (the old global) would make
    // `right` flip when `left` does.
    localStorage.setItem("markdraw-preview-table-wrap", "true");
    const left = createPaneStore("p0");
    const right = createPaneStore("p1");
    expect(left.tableWrap()).toBe(true); // both seed from the saved default
    expect(right.tableWrap()).toBe(true);

    left.setTableWrap(false);
    flush();
    expect(left.tableWrap()).toBe(false);
    expect(right.tableWrap()).toBe(true); // unaffected
  });
});

describe("the saved tab of a file that no tree lists (MRK-366)", () => {
  const saved = (filePath: string) => ({ id: `/ws::${filePath}`, filePath, rootId: "/ws", fileName: filePath.split("/").at(-1)!, isPinned: true, editorMode: "edit" });
  const settled = async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve(); flush(); };

  /** `a.md` and `z.md` are in the tree; the disk answers about the others when it is told to. */
  function start(files: string[], active = files[0]!, listed = new Set(["a.md", "z.md"]), panes?: () => ReturnType<typeof createPaneStore>[]) {
    localStorage.clear();
    localStorage.setItem("markdraw-tab-session-p", JSON.stringify({ tabs: files.map(saved), activeTabId: `/ws::${active}` }));
    const selected: (string | undefined)[] = [];
    const pane = createPaneStore("p", (_pane, tab) => { selected.push(tab?.filePath); });
    const asked = new Map<string, (isGone: boolean) => void>();
    const restore = createSessionRestore(
      pane,
      (path) => (listed.has(path) ? { kind: "file", name: path, path } : null),
      (path) => new Promise((resolve) => { asked.set(path, resolve); }),
      panes,
    );
    restore.rootsChanged(["/ws"]);
    const toActivate = restore.settle(["/ws"]);
    const say = async (path: string, isGone: boolean) => { asked.get(path)!(isGone); await settled(); };
    return { pane, asked, listed, say, selected, toActivate, tabs: () => pane.tabs.tabs().map((tab) => tab.filePath) };
  }

  it("comes back in its place, as the active one, before the disk answers, and stays when the file is there", async () => {
    const { pane, asked, say, tabs, toActivate } = start(["a.md", ".notes/plan.md", "z.md"], ".notes/plan.md");
    expect(tabs()).toEqual(["a.md", ".notes/plan.md", "z.md"]);
    expect(toActivate).toBe("/ws::.notes/plan.md");
    expect(pane.tabs.getTab(toActivate!)).toMatchObject({ fileName: "plan.md", needsLoad: true, isPinned: true });
    // Only the disk of what the tree does not show is asked.
    expect([...asked.keys()]).toEqual([".notes/plan.md"]);
    await say(".notes/plan.md", false);
    expect(tabs()).toEqual(["a.md", ".notes/plan.md", "z.md"]);
  });

  it("leaves when the file is gone, with no place among the tabs to open again", async () => {
    const { pane, say, selected, tabs } = start(["a.md", ".gone.md", "z.md"]);
    await say(".gone.md", true);
    expect(tabs()).toEqual(["a.md", "z.md"]);
    expect(pane.tabs.reopenClosedTab()).toBeUndefined();
    flush();
    expect(selected).toEqual([]);
    await Bun.sleep(520); // longer than the wait before the session is saved
    expect(JSON.parse(localStorage.getItem("markdraw-tab-session-p")!).tabs).toHaveLength(2);
  });

  it("gives its place to a tab beside it when it was the one on the screen", async () => {
    const { pane, say, selected, tabs, toActivate } = start([".gone.md", "z.md"]);
    pane.tabs.activateTab(toActivate!);
    flush();
    await say(".gone.md", true);
    flush();
    expect([tabs(), pane.tabs.activeTabId(), selected]).toEqual([["z.md"], "/ws::z.md", ["z.md"]]);
  });

  it("stays when its text was read, or the tree lists it, before the answer", async () => {
    const read = start([".read.md", "a.md"]);
    read.pane.tabs.updateTabContent("/ws::.read.md", { needsLoad: false });
    flush();
    await read.say(".read.md", true);
    flush();
    expect(read.tabs()).toEqual([".read.md", "a.md"]);

    const shown = start([".shown.md", "a.md"]);
    shown.listed.add(".shown.md");
    await shown.say(".shown.md", true);
    expect(shown.tabs()).toEqual([".shown.md", "a.md"]);
  });

  it("leaves the pane where it is by then, and no other tab", async () => {
    const { pane, say, tabs } = start([".gone.md", "a.md"], ".gone.md", undefined, () => [other]);
    const other = createPaneStore("q");
    other.tabs.openTab({ kind: "file", name: ".gone.md", path: ".gone.md" }, "/ws");
    flush();
    other.tabs.openTab({ kind: "file", name: ".gone.md", path: ".gone.md" }, "/another", { background: true });
    for (const tab of other.tabs.tabs()) other.tabs.markTabNeedsLoad(tab.id);
    flush();
    await say(".gone.md", true);
    flush();
    expect(other.tabs.tabs().map((tab) => tab.rootId)).toEqual(["/another"]);
    expect([pane.tabs.tabs().length, tabs().length]).toEqual([2, 2]);
  });

  it("an empty tab does not come back", () => {
    expect(start(["a.md", ""]).tabs()).toEqual(["a.md"]);
  });
});
