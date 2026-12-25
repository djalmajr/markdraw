import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { flush } from "solid-js";
import type { FSEntry } from "@markdraw/core/types.ts";
import { createPaneManager } from "./create-pane-manager.ts";

// Browser build of Solid (vitest resolves `solid-js` with the browser
// conditions): signal writes are staged until flush, so every step that
// writes a buffer flushes before the next step reads the store — the way
// the app runs (the reviewer's probe decpanes-rev-20261216T143053 does the
// same). These cases guard MRK-72's edit-preservation promise against the
// staged-write read-after-write class (F1) and the owner's F3 decision
// (2026-12-16): nothing is lost when the same file sits in both panes.
const fe = (name: string): FSEntry => ({ name, path: name, kind: "file" });

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  localStorage.clear();
});

describe("createPaneManager collapse merge — browser build (F1/F3)", () => {
  it("keeps the closing pane's active tab live working copy and background buffers (F1)", () => {
    const m = createPaneManager();
    m.splitFromActive();
    flush();
    const [, right] = m.panes();
    right!.tabs.openTab(fe("background.md"), "root");
    right!.tabs.openTab(fe("active.md"), "root");
    // Background tab: the edits live in the tab list.
    right!.tabs.updateTabContent("root::background.md", { editorContent: "bg edit", savedContent: "bg disk" });
    // Active tab: the working copy lives in the pane signals until the
    // merge reads them (it must not snapshot-then-read in the same turn).
    right!.setEditorContent("live edit");
    right!.setSavedContent("active disk");
    right!.setEditorMode("edit");
    flush();

    m.collapseRightPane();
    flush();

    const tabs = m.panes()[0]!.tabs.tabs();
    const background = tabs.find((tab) => tab.filePath === "background.md")!;
    expect([background.editorContent, background.savedContent]).toEqual(["bg edit", "bg disk"]);
    const active = tabs.find((tab) => tab.filePath === "active.md")!;
    expect(active.editorContent).toBe("live edit");
    expect(active.savedContent).toBe("active disk");
    expect(active.editorMode).toBe("edit");
  });

  it("F3: a clean closing tab is skipped even when the survivor's copy is dirty", () => {
    const m = createPaneManager();
    m.splitFromActive();
    flush();
    const [left, right] = m.panes();
    // Survivor: a.md active with unsaved edits.
    left!.tabs.openTab(fe("a.md"), "root");
    left!.setEditorContent("keep me");
    left!.setSavedContent("disk 0");
    // Closing: a.md clean (no buffer).
    right!.tabs.openTab(fe("a.md"), "root");
    flush();

    m.collapseRightPane();
    flush();

    const tabs = m.panes()[0]!.tabs.tabs().filter((tab) => tab.filePath === "a.md");
    expect(tabs).toHaveLength(1);
    expect([left!.editorContent(), left!.editorMode()]).toEqual(["keep me", "preview"]);
    expect(left!.tabs.getActiveTab()?.editorContent).toBe("");
  });

  it("F3: equal dirty buffers skip — no duplicate tab for the same content", () => {
    const m = createPaneManager();
    m.splitFromActive();
    flush();
    const [left, right] = m.panes();
    // Survivor: a.md active, dirty with "same edit".
    left!.tabs.openTab(fe("a.md"), "root");
    left!.setEditorContent("same edit");
    left!.setSavedContent("disk");
    // Closing: a.md in the background with the same dirty buffer.
    right!.tabs.openTab(fe("b.md"), "root");
    right!.tabs.openTab(fe("a.md"), "root", { background: true });
    right!.tabs.updateTabContent("root::a.md", { editorContent: "same edit", savedContent: "disk" });
    flush();

    m.collapseRightPane();
    flush();

    const tabs = m.panes()[0]!.tabs.tabs().filter((tab) => tab.filePath === "a.md");
    expect(tabs).toHaveLength(1);
    // No duplicate and no eviction: the survivor keeps its own dirty
    // buffer (its live copy lives in the pane signals, as in the app).
    expect(left!.editorContent()).toBe("same edit");
    expect(left!.savedContent()).toBe("disk");
  });

  it("F3: a dirty closing tab moves its buffer into the survivor's clean tab", () => {
    const m = createPaneManager();
    m.splitFromActive();
    flush();
    const [left, right] = m.panes();
    // Survivor: a.md clean and in the background (buffer in the list).
    left!.tabs.openTab(fe("a.md"), "root", { background: true });
    left!.tabs.openTab(fe("other.md"), "root");
    // Closing: a.md active with unsaved edits (buffer in the signals).
    right!.tabs.openTab(fe("a.md"), "root");
    right!.setEditorContent("dirty edit");
    right!.setSavedContent("disk");
    flush();

    m.collapseRightPane();
    flush();

    const tabs = m.panes()[0]!.tabs.tabs().filter((tab) => tab.filePath === "a.md");
    expect(tabs).toHaveLength(1);
    expect([tabs[0]!.editorContent, tabs[0]!.savedContent]).toEqual(["dirty edit", "disk"]);
    // The survivor keeps its own active tab.
    expect(m.panes()[0]!.tabs.activeTabId()).toBe("root::other.md");
  });

  it("F3: moving into the survivor's ACTIVE tab also writes the pane signals (snapshot keeps the buffer)", () => {
    const m = createPaneManager();
    m.splitFromActive();
    flush();
    const [left, right] = m.panes();
    // Survivor: a.md active, clean working copy in the signals.
    left!.tabs.openTab(fe("a.md"), "root");
    left!.setEditorContent("disk version");
    left!.setSavedContent("disk version");
    // Closing: a.md active, dirty.
    right!.tabs.openTab(fe("a.md"), "root");
    right!.setEditorContent("dirty edit");
    right!.setSavedContent("disk");
    flush();

    m.collapseRightPane();
    flush();

    const survivor = m.panes()[0]!;
    const tab = survivor.tabs.tabs().find((t) => t.filePath === "a.md")!;
    expect([tab.editorContent, tab.savedContent]).toEqual(["dirty edit", "disk"]);
    // The signals carry the moved buffer too: a later snapshot (any tab
    // switch) must not overwrite it with the stale working copy.
    expect(survivor.editorContent()).toBe("dirty edit");
    expect(survivor.savedContent()).toBe("disk");
    survivor.tabs.snapshotActiveTab();
    flush();
    expect(survivor.tabs.getActiveTab()?.editorContent).toBe("dirty edit");
  });

  for (const variant of ["active", "background"] as const) {
    it(`F3: a dirty buffer moved into the survivor's ${variant} PREVIEW tab pins it, so a tree click keeps it`, () => {
      const m = createPaneManager();
      m.splitFromActive();
      flush();
      const [left, right] = m.panes();
      // Survivor: a.md opened by single click (preview slot), clean.
      left!.tabs.loadInActiveTab(fe("a.md"), "root");
      left!.setEditorContent("disk");
      left!.setSavedContent("disk");
      if (variant === "background") {
        left!.tabs.openTab(fe("other.md"), "root");
      }
      // Closing pane: a.md with unsaved edits.
      right!.tabs.openTab(fe("a.md"), "root");
      right!.setEditorContent("my unsaved edit");
      right!.setSavedContent("disk");
      flush();

      m.collapseRightPane();
      flush();

      const moved = left!.tabs.tabs().find((tab) => tab.filePath === "a.md")!;
      expect(moved.isPinned).toBe(true);
      // A following single-click must not recycle the tab holding the edit.
      left!.tabs.loadInActiveTab(fe("b.md"), "root");
      flush();
      const after = left!.tabs.tabs().find((tab) => tab.filePath === "a.md");
      expect(after).toBeDefined();
      expect(after!.editorContent).toBe("my unsaved edit");
    });
  }

  it("F3: two different dirty buffers stay visible as separate tabs", () => {
    const m = createPaneManager();
    m.splitFromActive();
    flush();
    const [left, right] = m.panes();
    // Survivor: a.md active, dirty.
    left!.tabs.openTab(fe("a.md"), "root");
    left!.setEditorContent("pane0 edit");
    left!.setSavedContent("disk 0");
    // Closing: a.md active, dirty with different content.
    right!.tabs.openTab(fe("a.md"), "root");
    right!.setEditorContent("pane1 edit");
    right!.setSavedContent("disk 1");
    flush();

    m.collapseRightPane();
    flush();

    const tabs = m.panes()[0]!.tabs.tabs().filter((tab) => tab.filePath === "a.md");
    expect(tabs).toHaveLength(2);
    const survivorTab = tabs.find((tab) => tab.id === "root::a.md")!;
    const appended = tabs.find((tab) => tab.id !== "root::a.md")!;
    // The survivor's own dirty copy is untouched: its live buffer stays
    // in the pane signals (an active tab's edits never live in the list
    // fields until a snapshot), and the canonical tab was not rewritten.
    expect(left!.editorContent()).toBe("pane0 edit");
    expect(survivorTab.editorContent).toBe("");
    expect(appended.id).toMatch(/#1$/);
    expect([appended.editorContent, appended.savedContent]).toEqual(["pane1 edit", "disk 1"]);
  });

  it("F3: two dirty duplicates of a file the survivor holds keep both versions (placed record wins the stale list)", () => {
    const m = createPaneManager();
    m.splitFromActive();
    flush();
    const [left, right] = m.panes();
    // Survivor: a.md clean and active.
    left!.tabs.openTab(fe("a.md"), "root");
    // Closing: a.md active with one dirty buffer, plus a background
    // duplicate with a second, different dirty buffer.
    right!.tabs.openTab(fe("a.md"), "root");
    right!.tabs.openTab(fe("a.md"), "root", { background: true });
    right!.setEditorContent("edit 1");
    right!.setSavedContent("disk 1");
    right!.tabs.updateTabContent("root::a.md#1", { editorContent: "edit 2", savedContent: "disk 2" });
    flush();

    m.collapseRightPane();
    flush();

    const tabs = m.panes()[0]!.tabs.tabs().filter((tab) => tab.filePath === "a.md");
    expect(tabs).toHaveLength(2);
    const canonical = tabs.find((tab) => tab.id === "root::a.md")!;
    const duplicate = tabs.find((tab) => tab.id === "root::a.md#1")!;
    expect([canonical.editorContent, canonical.savedContent]).toEqual(["edit 1", "disk 1"]);
    expect([duplicate.editorContent, duplicate.savedContent]).toEqual(["edit 2", "disk 2"]);
    // The survivor's active tab carries the moved buffer in its signals.
    expect(left!.editorContent()).toBe("edit 1");
  });

  it("sweep [staged-write-read-after-write]: two closing duplicates of one file merge through the local record", () => {
    const m = createPaneManager();
    m.splitFromActive();
    flush();
    const [, right] = m.panes();
    // The survivor holds neither copy: the merge appends the first, then
    // must see it through the local record (the list read is stale within
    // the synchronous merge) instead of appending a second tab.
    right!.tabs.openTab(fe("a.md"), "root");
    right!.tabs.openTab(fe("a.md"), "root", { background: true });
    right!.tabs.updateTabContent("root::a.md#1", { editorContent: "dirty edit", savedContent: "disk" });
    flush();

    m.collapseRightPane();
    flush();

    const tabs = m.panes()[0]!.tabs.tabs().filter((tab) => tab.filePath === "a.md");
    expect(tabs).toHaveLength(1);
    expect(tabs[0]!.editorContent).toBe("dirty edit");
  });

  it("MRK-164: an unread closing tab does not hide the equal edit of its duplicate", () => {
    const m = createPaneManager();
    m.splitFromActive();
    flush();
    const [, right] = m.panes();
    // The first tab was reopened: its old text is still there, but the file
    // will be read over it. The duplicate holds that same text as a live edit.
    right!.tabs.openTab(fe("a.md"), "root", { background: true });
    right!.tabs.openTab(fe("a.md"), "root", { background: true });
    right!.tabs.updateTabContent("root::a.md", { editorContent: "edit", savedContent: "disk", needsLoad: true });
    right!.tabs.updateTabContent("root::a.md#1", { editorContent: "edit", savedContent: "disk" });
    flush();

    m.collapseRightPane();
    flush();

    expect(m.panes()[0]!.tabs.tabs()).toMatchObject([
      { id: "root::a.md", editorContent: "edit", savedContent: "disk", needsLoad: false },
    ]);
  });
});

describe("closing the split keeps the place of its tabs (MRK-261, MRK-267)", () => {
  it("the tab on the screen brings the place it has now, a background one the place it was left at", () => {
    const m = createPaneManager();
    m.splitFromActive();
    flush();
    const right = m.panes()[1]!;
    const back = right.tabs.openTab(fe("back.png"), "root");
    const mediaView = { kind: "image", fit: false, scale: 2, tx: 30, ty: -40 } as const;
    right.tabs.setScrollCapture((id) => (id === back
      ? { mediaView }
      : { previewScrollTop: 640, previewScrollAnchor: { blockIndex: 3, offset: -8 } }));
    flush();
    right.tabs.openTab(fe("front.md"), "root");
    flush();

    m.collapseRightPane();
    flush();

    const left = m.panes()[0]!.tabs;
    expect(left.findTabByFile("back.png", "root")).toMatchObject({ mediaView, previewScrollTop: 0 });
    expect(left.findTabByFile("front.md", "root")).toMatchObject({
      previewScrollTop: 640, previewScrollAnchor: { blockIndex: 3, offset: -8 },
    });
  });
});
