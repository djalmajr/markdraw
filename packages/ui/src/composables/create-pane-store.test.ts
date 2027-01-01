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
    expect(pane.tabs.getTab(toActivate!)).toMatchObject({ fileName: "plan.md", needsLoad: true, isPinned: true, editorMode: "edit" });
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

describe("each tab comes back in its mode, fixed or temporary as it was (MRK-395)", () => {
  const listed = new Set(["a.md", "b.md", "c.md", "now.md", "late.md", "back.md"]);
  const saved = (filePath: string, rootId: string, editorMode: "edit" | "split" | "preview", isPinned: boolean) => ({
    id: `${rootId}::${filePath}`, filePath, rootId,
    fileName: filePath.split("/").at(-1)!, isPinned, editorMode,
  });

  /** A session as an older version wrote it: the same fields, read as it lies. */
  function start(tabs: ReturnType<typeof saved>[], activeTabId: string | null) {
    localStorage.clear();
    localStorage.setItem("markdraw-tab-session-p", JSON.stringify({ tabs, activeTabId }));
    const pane = createPaneStore("p");
    const restore = createSessionRestore(pane, (path) =>
      listed.has(path) ? { kind: "file", name: path, path } : null);
    return { pane, restore };
  }
  const shown = (pane: ReturnType<typeof createPaneStore>) =>
    pane.tabs.tabs().map((tab) => `${tab.fileName} ${tab.editorMode}${tab.isPinned ? "" : " temporary"}`);

  it("three tabs in three modes come back each in its own, and the screen shows the one on it", async () => {
    const { pane, restore } = start(
      [saved("a.md", "/ws", "edit", true), saved("b.md", "/ws", "split", true), saved("c.md", "/ws", "preview", true)],
      "/ws::a.md",
    );
    restore.rootsChanged(["/ws"]);
    flush();
    expect(shown(pane)).toEqual(["a.md edit", "b.md split", "c.md preview"]);
    expect(restore.settle(["/ws"])).toBe("/ws::a.md");
    flush();
    pane.tabs.activateTab("/ws::a.md");
    flush();
    expect(pane.editorMode()).toBe("edit");
    pane.tabs.activateTab("/ws::b.md"); // a tab that was not on the screen brings its own mode
    flush();
    expect(pane.editorMode()).toBe("split");
    await Bun.sleep(520); // longer than the wait before the session is saved
    expect(JSON.parse(localStorage.getItem("markdraw-tab-session-p")!).tabs
      .map((tab: { fileName: string; editorMode: string; isPinned: boolean }) => [tab.fileName, tab.editorMode, tab.isPinned]))
      .toEqual([["a.md", "edit", true], ["b.md", "split", true], ["c.md", "preview", true]]);
  });

  for (const [first, second] of [["/one", "/two"], ["/two", "/one"]]) {
    it(`the saved tabs of two folders come back in their modes, ${first} opening first`, async () => {
      const { pane, restore } = start(
        [saved("a.md", "/one", "edit", true), saved("b.md", "/two", "split", true)],
        "/two::b.md",
      );
      expect(restore.rootsChanged([first])).toBeNull();
      flush();
      pane.tabs.persistSession(); // a reload that lands while the other folder still reads
      await Bun.sleep(520);
      // Both saved tabs are in the session, each with its mode; the pending one follows the live.
      expect(JSON.parse(localStorage.getItem("markdraw-tab-session-p")!).tabs
        .map((tab: { fileName: string; editorMode: string }) => [tab.fileName, tab.editorMode]).sort())
        .toEqual([["a.md", "edit"], ["b.md", "split"]]);
      restore.rootsChanged([second]);
      flush();
      expect(shown(pane).sort()).toEqual(["a.md edit", "b.md split"]); // each folder's tabs land as it opens
      expect(restore.settle(["/one", "/two"])).toBe("/two::b.md");
      flush();
      pane.tabs.activateTab("/two::b.md");
      flush();
      expect(pane.editorMode()).toBe("split");
    });
  }

  it("of two saved temporary tabs the last comes back temporary, the first fixed, none lost", () => {
    const { pane, restore } = start(
      [saved("a.md", "/ws", "preview", true), saved("b.md", "/ws", "preview", false), saved("c.md", "/ws", "edit", false)],
      "/ws::a.md",
    );
    restore.rootsChanged(["/ws"]);
    expect(restore.settle(["/ws"])).toBe("/ws::a.md");
    flush();
    expect(shown(pane)).toEqual(["a.md preview", "b.md preview", "c.md edit temporary"]);
    expect(pane.tabs.tabs()).toHaveLength(3);
  });

  it("a slow folder brings its own temporary tab to a pane that has one: the pane keeps a single one", () => {
    const { pane, restore } = start([saved("late.md", "/two", "preview", false)], "/two::late.md");
    restore.rootsChanged(["/one"]);
    flush();
    pane.tabs.loadInActiveTab({ kind: "file", name: "now.md", path: "now.md" }, "/one");
    flush();
    expect(shown(pane)).toEqual(["now.md preview temporary"]);
    restore.rootsChanged(["/two"]);
    flush();
    expect(shown(pane)).toEqual(["now.md preview", "late.md preview temporary"]);
  });

  it("the tab whose unsaved text came back first keeps the mode that path gave it", () => {
    const { pane, restore } = start([saved("back.md", "/ws", "preview", true)], "/ws::back.md");
    pane.tabs.openTab({ kind: "file", name: "back.md", path: "back.md" }, "/ws", { background: true });
    pane.tabs.updateTabContent("/ws::back.md", { editorMode: "split", cameBack: { text: "typed", base: "disk" } });
    flush();
    restore.rootsChanged(["/ws"]);
    restore.settle(["/ws"]);
    flush();
    expect(pane.tabs.tabs()).toHaveLength(1);
    expect(pane.tabs.getTab("/ws::back.md")).toMatchObject({ editorMode: "split", cameBack: { text: "typed", base: "disk" } });
  });
});
