import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { flush } from "solid-js";
import type { FSEntry } from "@markdraw/core/types.ts";
import { installLocalStorageMock } from "@markdraw/core/test-utils.ts";
import { createPaneManager } from "./create-pane-manager.ts";

installLocalStorageMock();

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  localStorage.clear();
});

describe("createPaneManager", () => {
  it("starts with a single pane, active index 0, default split ratio 0.5", () => {
    const m = createPaneManager();
    expect(m.panes()).toHaveLength(1);
    expect(m.activePaneIndex()).toBe(0);
    expect(m.activePane()).toBe(m.panes()[0]!);
    expect(m.splitRatio()).toBe(0.5);
  });

  it("splitFromActive adds a second pane and focuses it", () => {
    const m = createPaneManager();
    const added = m.splitFromActive();
    flush();
    expect(added).toBe(m.panes()[1]);
    expect(m.panes()).toHaveLength(2);
    expect(m.activePaneIndex()).toBe(1);
    expect(m.activePane()).toBe(m.panes()[1]!);
  });

  it("splitFromActive is idempotent at MAX_PANES — third call is a no-op", () => {
    // Mutation captured: replacing `>= MAX_PANES` with `>` would let a
    // third pane through and the assertion below fails.
    const m = createPaneManager();
    const added = m.splitFromActive();
    flush();
    expect(added).toBe(m.panes()[1]);
    expect(m.splitFromActive()).toBeUndefined();
    flush();
    expect(m.panes()).toHaveLength(2);
  });

  it("collapseRightPane removes the right pane and resets the active index", () => {
    const m = createPaneManager();
    m.splitFromActive();
    flush();
    expect(m.panes()).toHaveLength(2);
    expect(m.activePaneIndex()).toBe(1);

    m.collapseRightPane();
    flush();
    expect(m.panes()).toHaveLength(1);
    expect(m.activePaneIndex()).toBe(0);
  });

  it("collapseRightPane on a single-pane workspace is a no-op", () => {
    const m = createPaneManager();
    m.collapseRightPane();
    flush();
    expect(m.panes()).toHaveLength(1);
  });

  it("setActivePane only accepts valid indices", () => {
    const m = createPaneManager();
    m.splitFromActive();

    flush();
    m.setActivePane(0);
    flush();
    expect(m.activePaneIndex()).toBe(0);
    m.setActivePane(1);
    flush();
    expect(m.activePaneIndex()).toBe(1);

    // Out-of-range values are silently dropped — keeps the focus
    // contract (`activePaneIndex() < panes().length`) safe even when
    // the host fires a stale Cmd+2 right after a collapse.
    m.setActivePane(2);
    flush();
    expect(m.activePaneIndex()).toBe(1);
    m.setActivePane(-1);
    flush();
    expect(m.activePaneIndex()).toBe(1);
  });

  it("split ratio is clamped to [0.1, 0.9] so neither pane collapses to 0", () => {
    // Mutation captured: removing the `clamp` would let the user push
    // the splitter to 0 (invisible right pane) and the test below fails.
    const m = createPaneManager();
    m.setSplitRatio(0.05);
    flush();
    expect(m.splitRatio()).toBe(0.1);
    m.setSplitRatio(0.95);
    flush();
    expect(m.splitRatio()).toBe(0.9);
    m.setSplitRatio(0.42);
    flush();
    expect(m.splitRatio()).toBe(0.42);
  });

  it("split ratio NaN falls back to the default", () => {
    const m = createPaneManager();
    m.setSplitRatio(Number.NaN);
    flush();
    expect(m.splitRatio()).toBe(0.5);
  });

  it("split ratio persists to localStorage and is restored on next manager", () => {
    const m1 = createPaneManager();
    m1.setSplitRatio(0.32);
    const m2 = createPaneManager();
    flush();
    expect(m2.splitRatio()).toBe(0.32);
  });

  it("explicit initialSplitRatio in config overrides the persisted value", () => {
    localStorage.setItem("markdraw-pane-split-ratio", "0.32");
    const m = createPaneManager({ initialSplitRatio: 0.7 });
    expect(m.splitRatio()).toBe(0.7);
  });

  it("each pane owns independent state (regression: setSelectedFile on pane 1 leaks)", () => {
    const m = createPaneManager();
    m.splitFromActive();
    flush();
    const [left, right] = m.panes();

    left!.setEditorContent("left content");
    flush();
    left!.setEditorMode("edit");
    flush();
    right!.setEditorContent("right content");

    flush();
    expect(left!.editorContent()).toBe("left content");
    expect(right!.editorContent()).toBe("right content");
    expect(left!.editorMode()).toBe("edit");
    expect(right!.editorMode()).toBe("preview");
  });

  it("activePane() reactively follows setActivePane", () => {
    const m = createPaneManager();
    m.splitFromActive();
    flush();
    m.setActivePane(0);
    flush();
    expect(m.activePane().paneId).toBe("pane-0");
    m.setActivePane(1);
    flush();
    expect(m.activePane().paneId).toBe("pane-1");
  });

  it("layout persists: paneCount + activePaneIndex are restored on next manager", () => {
    // Mutation captured: removing the `persistLayout()` call inside
    // `splitFromActive` (or `setActivePane`) leaves the second manager
    // restored as single-pane / index 0 — fails this assertion.
    const m1 = createPaneManager();
    m1.splitFromActive();
    flush();
    m1.setActivePane(1);
    flush();
    expect(m1.panes()).toHaveLength(2);
    expect(m1.activePaneIndex()).toBe(1);

    const m2 = createPaneManager();
    expect(m2.panes()).toHaveLength(2);
    expect(m2.activePaneIndex()).toBe(1);
  });

  it("collapseRightPane shrinks the persisted layout back to single-pane", () => {
    const m1 = createPaneManager();
    m1.splitFromActive();
    flush();
    expect(m1.panes()).toHaveLength(2);
    m1.collapseRightPane();
    flush();
    expect(m1.panes()).toHaveLength(1);

    const m2 = createPaneManager();
    expect(m2.panes()).toHaveLength(1);
    expect(m2.activePaneIndex()).toBe(0);
  });

  it("invalid persisted layout (paneCount=99) is ignored — falls back to single pane", () => {
    localStorage.setItem(
      "markdraw-pane-layout",
      JSON.stringify({ paneCount: 99, activePaneIndex: 5 }),
    );
    const m = createPaneManager();
    expect(m.panes()).toHaveLength(1);
    expect(m.activePaneIndex()).toBe(0);
  });
});

describe("createPaneManager — collapseRightPane merges the closing pane's tabs (MRK-72)", () => {
  function fileEntry(name: string): FSEntry {
    return { name, path: name, kind: "file" };
  }

  it("appends the closing pane's tabs to the survivor's strip in order, skipping files it already holds", () => {
    // Mutation captured: dropping the `mergeTabsInto` call from
    // `collapseRightPane` leaves the closing pane's tabs discarded and
    // the assertion below fails (bugbash Split-3/Close-11).
    const m = createPaneManager();
    m.splitFromActive();
    flush();
    const [left, right] = m.panes();
    left!.tabs.openTab(fileEntry("notes.md"), "root");
    flush();
    right!.tabs.openTab(fileEntry("guide.adoc"), "root");
    flush();
    right!.tabs.openTab(fileEntry("notes.md"), "root"); // já aberto no painel 1 — skip
    flush();
    right!.tabs.openTab(fileEntry("extra.md"), "root", { background: true });

    flush();
    m.collapseRightPane();

    flush();
    expect(m.panes()).toHaveLength(1);
    expect(m.panes()[0]!.tabs.tabs().map((tab) => tab.filePath))
      .toEqual(["notes.md", "guide.adoc", "extra.md"]);
  });

  it("skips the empty placeholder tab and carries needsLoad tabs through", () => {
    const m = createPaneManager();
    m.splitFromActive();
    flush();
    const right = m.panes()[1]!;
    // O placeholder vazio do "New Tab" não é um arquivo.
    right.tabs.openTab({ name: "New Tab", kind: "file", path: "" }, "root");
    flush();
    right.tabs.openTab(fileEntry("later.md"), "root", { background: true });
    right.tabs.markTabNeedsLoad("root::later.md");

    flush();
    m.collapseRightPane();

    flush();
    const tabs = m.panes()[0]!.tabs.tabs();
    expect(tabs.map((tab) => tab.filePath)).toEqual(["later.md"]);
    expect(tabs[0]!.needsLoad).toBe(true);
  });

  it("keeps the survivor's active tab — merged tabs land in the background", () => {
    const m = createPaneManager();
    m.splitFromActive();
    flush();
    const [left, right] = m.panes();
    left!.tabs.openTab(fileEntry("left-a.md"), "root");
    flush();
    left!.tabs.openTab(fileEntry("left-b.md"), "root");
    flush();
    left!.tabs.activateTab("root::left-a.md");
    flush();
    right!.tabs.openTab(fileEntry("right.md"), "root");
    flush();
    const survivorActive = left!.tabs.activeTabId();

    m.collapseRightPane();

    flush();
    expect(m.panes()[0]!.tabs.activeTabId()).toBe(survivorActive);
    expect(m.panes()[0]!.tabs.tabs().map((tab) => tab.filePath))
      .toEqual(["left-a.md", "left-b.md", "right.md"]);
  });

  it("drops the closing pane's persisted session key", () => {
    localStorage.setItem("markdraw-tab-session-pane-1", "stale");
    const m = createPaneManager();
    m.splitFromActive();
    flush();
    m.collapseRightPane();
    flush();
    expect(localStorage.getItem("markdraw-tab-session-pane-1")).toBeNull();
  });

  it("carries the disk-change mark of a dirty closing tab into a survivor that already read the new version (MRK-195)", () => {
    const m = createPaneManager();
    m.splitFromActive();
    flush();
    const [left, right] = m.panes();
    left!.tabs.openTab(fileEntry("notes.md"), "root");
    left!.tabs.updateTabContent("root::notes.md", { editorContent: "new version", savedContent: "new version", needsLoad: false });
    flush();
    right!.tabs.openTab(fileEntry("notes.md"), "root", { background: true });
    const mark = Symbol();
    right!.tabs.updateTabContent("root::notes.md", { editorContent: "edit", savedContent: "old version", diskChange: mark, needsLoad: false });

    flush();
    m.collapseRightPane();

    flush();
    const tab = m.panes()[0]!.tabs.getTab("root::notes.md")!;
    expect(tab.editorContent).toBe("edit");
    expect(tab.savedContent).toBe("old version");
    expect(tab.diskChange).toBe(mark);
  });

  it("the text that moves into an unread survivor does not take the mark of that tab", () => {
    const m = createPaneManager();
    m.splitFromActive();
    flush();
    const [left, right] = m.panes();
    left!.tabs.openTab(fileEntry("notes.md"), "root");
    left!.tabs.updateTabContent("root::notes.md", { diskChange: Symbol(), needsLoad: true });
    flush();
    right!.tabs.openTab(fileEntry("notes.md"), "root", { background: true });
    right!.tabs.updateTabContent("root::notes.md", { editorContent: "edit", savedContent: "new version", needsLoad: false });

    flush();
    m.collapseRightPane();

    flush();
    expect(m.panes()[0]!.tabs.getTab("root::notes.md")).toMatchObject({ editorContent: "edit", savedContent: "new version", needsLoad: false, diskChange: undefined });
  });

  it("control: a clean closing tab gives the survivor that read the new version no mark (MRK-195)", () => {
    const m = createPaneManager();
    m.splitFromActive();
    flush();
    const [left, right] = m.panes();
    left!.tabs.openTab(fileEntry("notes.md"), "root");
    left!.tabs.updateTabContent("root::notes.md", { editorContent: "new version", savedContent: "new version", needsLoad: false });
    flush();
    right!.tabs.openTab(fileEntry("notes.md"), "root", { background: true });
    right!.tabs.updateTabContent("root::notes.md", { editorContent: "old version", savedContent: "old version", diskChange: Symbol(), needsLoad: false });

    flush();
    m.collapseRightPane();

    flush();
    const tab = m.panes()[0]!.tabs.getTab("root::notes.md")!;
    expect(tab.editorContent).toBe("new version");
    expect(tab.savedContent).toBe("new version");
    expect(tab.diskChange).toBeUndefined();
  });
});
