import { beforeEach, describe, expect, it } from "bun:test";
import { createRoot, flush } from "solid-js";
import { EditorView } from "@codemirror/view";
import type { FSEntry } from "@markdraw/core/types.ts";
import { installLocalStorageMock } from "@markdraw/core/test-utils.ts";
import { createTabStore, type TabScrollPositions, type TabState } from "./create-tab-store.ts";
import { createPaneStore } from "./create-pane-store.ts";

installLocalStorageMock();

function entry(name: string, path = name): FSEntry {
  return { name, path, kind: "file" };
}

function withStore<T>(fn: (store: ReturnType<typeof createTabStore>) => T): T {
  // The TabStore now binds to a PaneStore (the per-pane signal slice).
  // Tests that don't care about the pane just use a fresh one.
  return createRoot(() => fn(createTabStore({ pane: createPaneStore("test") })));
}

describe("createTabStore", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("drops a pending session save when its owner is disposed", async () => {
    // Mutation captured: without the owner cleanup, the 500 ms save still
    // fires after the store's root is gone (in tests, after the environment
    // is torn down: "localStorage is not defined").
    let saved = false;
    const store = createRoot((dispose) => {
      const s = createTabStore({ pane: createPaneStore("test") });
      s.openTab(entry("a.md"), "root");
      dispose();
      return s;
    });
    await new Promise((r) => setTimeout(r, 650));
    saved = store.getPersistedSession() !== null;
    flush();
    expect(saved).toBe(false);
  });

  it("starts with no tabs and no active id", () => {
    withStore((store) => {
      expect(store.tabs()).toEqual([]);
      expect(store.activeTabId()).toBeNull();
    });
  });

  it("loadInActiveTab creates the first tab and activates it", () => {
    withStore((store) => {
      const id = store.loadInActiveTab(entry("a.md"), "root1");
      flush();
      expect(store.tabs()).toHaveLength(1);
      expect(store.activeTabId()).toBe(id);
      expect(id).toBe("root1::a.md");
    });
  });

  it("loadInActiveTab replaces the active tab when switching files", () => {
    withStore((store) => {
      store.loadInActiveTab(entry("a.md"), "root1");
      flush();
      store.loadInActiveTab(entry("b.md"), "root1");
      flush();
      expect(store.tabs()).toHaveLength(1);
      expect(store.activeTabId()).toBe("root1::b.md");
    });
  });

  it("openTab opens a new tab next to the active one and activates it by default", () => {
    withStore((store) => {
      store.openTab(entry("a.md"), "root1");
      flush();
      const id = store.openTab(entry("b.md"), "root1");
      flush();
      expect(store.tabs().map((t) => t.id)).toEqual(["root1::a.md", id]);
      expect(store.activeTabId()).toBe(id);
    });
  });

  it("openTab in background mode keeps the previously active tab focused", () => {
    withStore((store) => {
      const a = store.openTab(entry("a.md"), "root1");
      flush();
      store.openTab(entry("b.md"), "root1", { background: true });
      flush();
      expect(store.activeTabId()).toBe(a);
    });
  });

  it("opening the same file twice generates a unique id for the duplicate", () => {
    withStore((store) => {
      const a = store.openTab(entry("a.md"), "root1");
      flush();
      const dup = store.openTab(entry("a.md"), "root1");
      flush();
      expect(dup).not.toBe(a);
      expect(store.tabs()).toHaveLength(2);
    });
  });

  it("closeTab removes the tab and activates an adjacent one", () => {
    withStore((store) => {
      store.openTab(entry("a.md"), "r");
      flush();
      const b = store.openTab(entry("b.md"), "r");
      flush();
      const c = store.openTab(entry("c.md"), "r");
      flush();
      store.closeTab(b);
      flush();
      const ids = store.tabs().map((t) => t.id);
      expect(ids).toEqual(["r::a.md", c]);
    });
  });

  it("closeTab on the active tab focuses the nearest remaining tab", () => {
    withStore((store) => {
      const a = store.openTab(entry("a.md"), "r");
      flush();
      const b = store.openTab(entry("b.md"), "r");
      flush();
      store.activateTab(b);
      flush();
      store.closeTab(b);
      flush();
      expect(store.activeTabId()).toBe(a);
    });
  });

  it("closeAllTabs clears the list and active id", () => {
    withStore((store) => {
      store.openTab(entry("a.md"), "r");
      flush();
      store.openTab(entry("b.md"), "r");
      flush();
      store.closeAllTabs();
      flush();
      expect(store.tabs()).toEqual([]);
      expect(store.activeTabId()).toBeNull();
    });
  });

  it("closeOtherTabs keeps only the target tab", () => {
    withStore((store) => {
      const a = store.openTab(entry("a.md"), "r");
      flush();
      store.openTab(entry("b.md"), "r");
      flush();
      store.openTab(entry("c.md"), "r");
      flush();
      store.closeOtherTabs(a);
      flush();
      expect(store.tabs().map((t) => t.id)).toEqual([a]);
    });
  });

  it("closeTabsToRight removes tabs to the right of the target", () => {
    withStore((store) => {
      const a = store.openTab(entry("a.md"), "r");
      flush();
      const b = store.openTab(entry("b.md"), "r");
      flush();
      store.openTab(entry("c.md"), "r");
      flush();
      store.openTab(entry("d.md"), "r");
      flush();
      store.closeTabsToRight(b);
      flush();
      expect(store.tabs().map((t) => t.id)).toEqual([a, b]);
    });
  });

  it("closeTabsByRoot removes only tabs from the matching root", () => {
    withStore((store) => {
      store.openTab(entry("a.md"), "r1");
      flush();
      store.openTab(entry("b.md"), "r2");
      flush();
      store.openTab(entry("c.md"), "r1");
      flush();
      store.closeTabsByRoot("r1");
      flush();
      expect(store.tabs().map((t) => t.rootId)).toEqual(["r2"]);
    });
  });

  it("activateTab is a no-op when the tab is already active", () => {
    withStore((store) => {
      const a = store.openTab(entry("a.md"), "r");
      flush();
      store.activateTab(a);
      flush();
      expect(store.activeTabId()).toBe(a);
    });
  });

  it("reorderTabs respects the new order and keeps tabs not in newOrder", () => {
    withStore((store) => {
      const a = store.openTab(entry("a.md"), "r");
      flush();
      const b = store.openTab(entry("b.md"), "r");
      flush();
      const c = store.openTab(entry("c.md"), "r");
      flush();
      store.reorderTabs([c, a]); // omit b — should still be present
      flush();
      const ids = store.tabs().map((t) => t.id);
      expect(ids[0]).toBe(c);
      expect(ids[1]).toBe(a);
      expect(ids).toContain(b);
    });
  });

  it("reopenClosedTab restores the most recently closed tab", () => {
    withStore((store) => {
      const a = store.openTab(entry("a.md"), "r");
      flush();
      store.closeTab(a);
      flush();
      const reopened = store.reopenClosedTab();
      flush();
      expect(reopened?.id).toBe(a);
      expect(store.tabs().some((t) => t.id === a)).toBe(true);
      expect(store.activeTabId()).toBe(a);
    });
  });

  it("reopenClosedTab returns undefined when stack is empty", () => {
    withStore((store) => {
      expect(store.reopenClosedTab()).toBeUndefined();
    });
  });

  it("findTabByFile uses (rootId, filePath) as the lookup key", () => {
    withStore((store) => {
      flush();
      const a = store.openTab(entry("a.md"), "r");
      flush();
      expect(store.findTabByFile("a.md", "r")?.id).toBe(a);
      expect(store.findTabByFile("a.md", "other")).toBeUndefined();
    });
  });

  it("updateTabFile renames the tab id and re-points active id", () => {
    withStore((store) => {
      const a = store.openTab(entry("a.md"), "r");
      flush();
      store.updateTabFile(a, "renamed.md", "renamed.md");
      flush();
      const tab = store.tabs()[0]!;
      expect(tab.id).toBe("r::renamed.md");
      expect(tab.filePath).toBe("renamed.md");
      expect(store.activeTabId()).toBe("r::renamed.md");
    });
  });

  it("getDirtyTabs returns tabs where editorContent != savedContent", () => {
    withStore((store) => {
      store.openTab(entry("a.md"), "r");
      flush();
      store.updateActiveTabContent({ editorContent: "edited", savedContent: "" });
      flush();
      expect(store.getDirtyTabs()).toHaveLength(1);

      store.updateActiveTabContent({ editorContent: "saved", savedContent: "saved" });
      flush();
      expect(store.getDirtyTabs()).toHaveLength(0);
    });
  });

  it("markTabNeedsLoad sets the needsLoad flag on the target tab", () => {
    withStore((store) => {
      const a = store.openTab(entry("a.md"), "r");
      store.markTabNeedsLoad(a);
      flush();
      expect(store.getTab(a)?.needsLoad).toBe(true);
    });
  });

  // ── VSCode-style preview tabs ────────────────────────────────────
  // Newly opened tabs land in the "preview" slot (`isPinned = false`).
  // Single-click on another file replaces the preview slot; pinning
  // (double-click, drag, or the first edit) makes the tab permanent
  // so subsequent file-tree clicks open a new preview alongside it.

  it("loadInActiveTab creates a tab in the preview slot (not pinned by default)", () => {
    // Mutation captured: flipping `isPinned: false` back to `true`
    // in createTabState breaks the entire preview-slot flow — the
    // first click would already pin the tab and the next click
    // would never reuse it.
    withStore((store) => {
      store.loadInActiveTab(entry("a.md"), "r");
      flush();
      const tab = store.getActiveTab();
      expect(tab?.isPinned).toBe(false);
    });
  });

  it("loadInActiveTab replaces the active tab only when it's still a preview", () => {
    // Mutation captured: dropping the `!currentActive.isPinned`
    // guard would clobber a pinned tab the user explicitly committed
    // to (the whole point of pinning).
    withStore((store) => {
      store.loadInActiveTab(entry("a.md"), "r");
      flush();
      store.loadInActiveTab(entry("b.md"), "r");
      // Two clicks on preview tabs leave a single tab — the second
      // file replaced the first because it was still preview.
      flush();
      expect(store.tabs()).toHaveLength(1);
      expect(store.activeTabId()).toBe("r::b.md");
    });
  });

  it("loadInActiveTab opens a new tab when the active tab is pinned", () => {
    // Mutation: removing the `openTab` fallback in the pinned branch
    // would leave the user unable to open a second file once their
    // first tab was pinned (regression caught in this exact shape).
    withStore((store) => {
      store.loadInActiveTab(entry("a.md"), "r");
      flush();
      const aId = store.activeTabId()!;
      store.pinTab(aId);
      flush();
      store.loadInActiveTab(entry("b.md"), "r");
      flush();
      expect(store.tabs()).toHaveLength(2);
      const ids = store.tabs().map((t) => t.id);
      expect(ids).toContain(aId);
      expect(store.activeTabId()).toBe("r::b.md");
    });
  });

  it("pinTab flips isPinned from false to true and is idempotent thereafter", () => {
    // Mutation: flipping the early-return condition would corrupt
    // already-pinned tabs (e.g. resetting them to false), and the
    // double-click handler would silently undo prior pins.
    withStore((store) => {
      const id = store.loadInActiveTab(entry("a.md"), "r");
      flush();
      expect(store.getTab(id)?.isPinned).toBe(false);
      store.pinTab(id);
      flush();
      expect(store.getTab(id)?.isPinned).toBe(true);
      store.pinTab(id);
      flush();
      expect(store.getTab(id)?.isPinned).toBe(true);
    });
  });

  it("pinTab on a non-existent id is a safe no-op", () => {
    withStore((store) => {
      store.pinTab("missing::file");
      flush();
      expect(store.tabs()).toHaveLength(0);
    });
  });

  it("openTab creates a pinned tab by default — never a second preview slot", () => {
    // Regression: bug where middle-click / file-tree dblclick alongside
    // a single-click left two italic preview tabs in the bar at once.
    // The invariant we hold now: at most one preview tab per pane.
    // Mutation captured: setting `isPinned: !preview` back to
    // `false` (or removing the `preview` opt entirely) reintroduces
    // the duplicate-preview bug.
    withStore((store) => {
      store.loadInActiveTab(entry("a.md"), "r");        // preview
      flush();
      const aId = store.activeTabId()!;
      store.openTab(entry("b.md"), "r");                // explicit open → pinned
      flush();
      const previews = store.tabs().filter((t) => !t.isPinned);
      expect(previews).toHaveLength(1);
      expect(previews[0]!.id).toBe(aId);
    });
  });

  it("loadInActiveTab recycles a dormant preview slot even when a different tab is active", () => {
    // Reproduces the user-reported bug:
    //   1) single-click A  → preview A (active)
    //   2) middle-click B  → pinned B (active, A is dormant preview)
    //   3) single-click C  → preview C SHOULD replace A
    //                        (NOT stack alongside, leaving 2 previews).
    // Mutation captured: removing the `findIndex(!isPinned)` recycle
    // step and falling back to "active tab only" (the previous fix)
    // brings the two-preview bug back.
    withStore((store) => {
      store.loadInActiveTab(entry("a.md"), "r");          // preview A active
      flush();
      const aId = store.activeTabId()!;
      store.openTab(entry("b.md"), "r");                  // pinned B active
      flush();
      const bId = store.activeTabId()!;
      expect(store.getTab(aId)?.isPinned).toBe(false);
      expect(store.getTab(bId)?.isPinned).toBe(true);

      store.loadInActiveTab(entry("c.md"), "r");          // single-click C
      flush();
      const previews = store.tabs().filter((t) => !t.isPinned);
      // Invariant: at most one preview tab in the bar.
      expect(previews).toHaveLength(1);
      // The recycled slot now hosts C, A is gone.
      expect(previews[0]!.filePath).toBe("c.md");
      expect(store.getTab(aId)).toBeUndefined();
      // B remains pinned and untouched.
      expect(store.getTab(bId)?.isPinned).toBe(true);
    });
  });

  it("open-file-from-tree: a foreground openTab of a file open as preview promotes that tab instead of duplicating it", () => {
    // The tree's double-click: the first click opened the file as a
    // preview; the dblclick's pinned open must promote that tab.
    // Mutation captured: removing the same-file promotion in openTab
    // reopens a second, suffixed tab for the same path.
    withStore((store) => {
      store.loadInActiveTab(entry("a.md"), "r");        // preview (first click)
      flush();
      const aId = store.activeTabId()!;
      const id = store.openTab(entry("a.md"), "r");     // dblclick (pinned open)
      flush();
      expect(id).toBe(aId);
      expect(store.tabs()).toHaveLength(1);
      expect(store.getTab(aId)?.isPinned).toBe(true);
      expect(store.activeTabId()).toBe(aId);
    });
  });

  it("open-file-from-tree: a preview openTab recycles a dormant preview queued in the same turn", () => {
    withStore((store) => {
      store.loadInActiveTab(entry("a.md"), "r");        // preview A
      flush();
      const id = store.openTab(entry("b.md"), "r", { preview: true });
      flush();
      expect(store.tabs()).toHaveLength(1);
      expect(store.getTab(id)?.filePath).toBe("b.md");
      expect(store.tabs().filter((t) => !t.isPinned)).toHaveLength(1);
    });
  });

  it("openTab honours preview:true when a caller explicitly opts in (used by loadInActiveTab fallback)", () => {
    withStore((store) => {
      const id = store.openTab(entry("a.md"), "r", { preview: true });
      flush();
      expect(store.getTab(id)?.isPinned).toBe(false);
    });
  });

  it("loadInActiveTab on a file that's already open just activates it (regardless of pin state)", () => {
    // Existing behaviour — pinning shouldn't alter the
    // already-open-just-activate fast path.
    withStore((store) => {
      store.loadInActiveTab(entry("a.md"), "r");
      flush();
      const aId = store.activeTabId()!;
      store.pinTab(aId);
      flush();
      const bId = store.openTab(entry("b.md"), "r");
      flush();
      expect(store.activeTabId()).toBe(bId);
      // Click a.md again in the tree — should reactivate, not replace.
      store.loadInActiveTab(entry("a.md"), "r");
      flush();
      expect(store.activeTabId()).toBe(aId);
      expect(store.tabs()).toHaveLength(2);
    });
  });

  it("loadInActiveTab replaces the active empty (\"+\") tab regardless of its pin state", () => {
    // Mutation captured: removing the empty-tab branch makes the file
    // land in a new preview alongside, orphaning the "+" tab.
    withStore((store) => {
      const emptyEntry: FSEntry = { name: "New Tab", path: "", kind: "file" };
      store.openTab(emptyEntry, "r"); // pinned by default, like handleNewTab
      flush();
      const emptyId = store.activeTabId()!;
      expect(store.getTab(emptyId)?.isPinned).toBe(true);

      store.loadInActiveTab(entry("a.md"), "r");

      flush();
      expect(store.tabs()).toHaveLength(1);
      expect(store.activeTabId()).not.toBe(emptyId);
      expect(store.getTab(store.activeTabId()!)?.filePath).toBe("a.md");
      expect(store.getTab(emptyId)).toBeUndefined();
    });
  });

  it("loadInActiveTab drops the active empty tab when the file is already open elsewhere", () => {
    // Reproduces the screenshot bug: guide.adoc was the preview, user
    // clicked "+", then single-clicked guide.adoc in the tree. The
    // existing tab was activated but the empty placeholder lingered.
    // Mutation captured: skipping the placeholder-drop here brings the
    // orphaned "New Tab" back next to the activated existing file.
    withStore((store) => {
      store.loadInActiveTab(entry("guide.adoc"), "r"); // preview guide.adoc
      flush();
      const guideId = store.activeTabId()!;
      const emptyEntry: FSEntry = { name: "New Tab", path: "", kind: "file" };
      store.openTab(emptyEntry, "r"); // pinned empty tab, now active
      flush();
      const emptyId = store.activeTabId()!;
      expect(store.tabs()).toHaveLength(2);

      // User single-clicks guide.adoc in the file tree.
      store.loadInActiveTab(entry("guide.adoc"), "r");

      // Existing guide.adoc tab is reactivated, empty placeholder is gone.
      flush();
      expect(store.activeTabId()).toBe(guideId);
      expect(store.getTab(emptyId)).toBeUndefined();
      expect(store.tabs()).toHaveLength(1);
    });
  });

  it("loadInActiveTab prefers the active empty tab over a dormant preview slot", () => {
    // Mutation captured: putting the empty-tab branch *after* the
    // preview-recycle branch would route the file into the dormant
    // preview and leave the active "+" tab orphaned.
    withStore((store) => {
      store.loadInActiveTab(entry("a.md"), "r"); // preview A
      flush();
      const aId = store.activeTabId()!;
      const emptyEntry: FSEntry = { name: "New Tab", path: "", kind: "file" };
      store.openTab(emptyEntry, "r"); // pinned empty tab, now active
      flush();
      const emptyId = store.activeTabId()!;

      store.loadInActiveTab(entry("b.md"), "r");

      // The empty slot got recycled, not the dormant preview A.
      flush();
      expect(store.getTab(emptyId)).toBeUndefined();
      expect(store.getTab(aId)?.filePath).toBe("a.md");
      expect(store.getTab(aId)?.isPinned).toBe(false);
      expect(store.getTab(store.activeTabId()!)?.filePath).toBe("b.md");
      expect(store.tabs()).toHaveLength(2);
    });
  });

  it("stores preview scrollTop and anchor in the tab snapshot", () => {
    withStore((store) => {
      const id = store.openTab(entry("a.md"), "r");
      flush();
      store.snapshotActiveTab({
        previewScrollTop: 420,
        previewScrollAnchor: { blockIndex: 3, offset: -18 },
      });
      flush();
      expect(store.getTab(id)?.previewScrollTop).toBe(420);
      expect(store.getTab(id)?.previewScrollAnchor).toEqual({ blockIndex: 3, offset: -18 });

      store.snapshotActiveTab({ previewScrollTop: 0 });
      flush();
      expect(store.getTab(id)?.previewScrollTop).toBe(0);
      expect(store.getTab(id)?.previewScrollAnchor).toEqual({ blockIndex: 3, offset: -18 });
    });
  });

  it("uses the pane's scroll capture when snapshotActiveTab has no arguments", () => {
    withStore((store) => {
      store.setScrollCapture(() => ({
        previewScrollTop: 275,
        previewScrollAnchor: { blockIndex: 1, offset: 12 },
      }));
      flush();
      const id = store.openTab(entry("a.md"), "r");
      flush();
      store.snapshotActiveTab();
      flush();
      expect(store.getTab(id)?.previewScrollTop).toBe(275);
      expect(store.getTab(id)?.previewScrollAnchor).toEqual({ blockIndex: 1, offset: 12 });
    });
  });
  it("restoreTabState gives the restored tab its mode and pin, and the pane one temporary tab", () => {
    // MRK-395. Mutation captured: pinning every tab would lose the temporary
    // one; pinning none would leave two; always pinning the others would take
    // the place of the person's temporary tab on a restore that is itself fixed.
    withStore((store) => {
      store.loadInActiveTab(entry("user.md"), "r"); // the person's temporary tab
      flush();
      store.openTab(entry("a.md"), "r", { background: true });
      store.restoreTabState("r::a.md", { editorMode: "edit", isPinned: true });
      flush();
      expect(store.getTab("r::a.md")).toMatchObject({ editorMode: "edit", isPinned: true });
      expect(store.getTab("r::user.md")?.isPinned).toBe(false);
      store.openTab(entry("b.md"), "r", { background: true });
      store.restoreTabState("r::b.md", { editorMode: "split", isPinned: false });
      flush();
      expect(store.getTab("r::b.md")).toMatchObject({ editorMode: "split", isPinned: false });
      expect(store.getTab("r::user.md")?.isPinned).toBe(true); // the older temporary is fixed
    });
  });
});

describe("closeTabsWithoutReopen (MRK-131 F3)", () => {
  it("closes and activates like closeTabs but leaves the reopen stack empty", () => {
    // For the tabs that the person did not close: the same activation and
    // selection as closeTabs, without the stack.
    withStore((store) => {
      store.openTab(entry("a.md"), "root");
      flush();
      const b = store.openTab(entry("b.md"), "root");
      flush();
      store.openTab(entry("c.md"), "root");
      flush();
      store.closeTabsWithoutReopen([b]);
      flush();
      expect(store.tabs().map((tab) => tab.id)).toEqual(["root::a.md", "root::c.md"]);
      expect(store.activeTabId()).toBe("root::c.md");
      expect(store.reopenClosedTab()).toBeUndefined();
    });
  });

  it("control: closeTabs keeps the baseline reopen history", () => {
    withStore((store) => {
      flush();
      store.openTab(entry("a.md"), "root");
      flush();
      const b = store.openTab(entry("b.md"), "root");
      flush();
      store.closeTabs([b]);
      flush();
      const reopened = store.reopenClosedTab();
      flush();
      expect(reopened?.id).toBe(b);
      expect(reopened?.needsLoad).toBe(true);
    });
  });

  it("control: closeAllTabs still bypasses the stack (baseline unchanged)", () => {
    withStore((store) => {
      store.openTab(entry("a.md"), "root");
      flush();
      store.openTab(entry("b.md"), "root");
      flush();
      store.closeAllTabs();
      flush();
      expect(store.tabs()).toHaveLength(0);
      expect(store.reopenClosedTab()).toBeUndefined();
    });
  });

  it("a held tab stays held under a new name, and what is kept of it after it is gone is not held", () => {
    withStore((store) => {
      flush();
      const a = store.openTab(entry("a.md"), "r");
      store.updateTabContent(a, { held: true });
      flush();
      const renamed = store.updateTabFile(a, "b.md", "b.md")!;
      flush();
      expect(store.getTab(renamed.id)?.held).toBe(true);
      // Another document takes its name.
      const c = store.openTab(entry("c.md"), "r");
      const displaced: unknown[] = [];
      flush();
      store.updateTabFile(c, "b.md", "b.md", "r", {}, (tab) => { displaced.push(tab.held); return null; });
      flush();
      expect(displaced).toEqual([undefined]);
      store.updateTabContent("r::b.md", { held: true });
      flush();
      store.closeTab("r::b.md");
      flush();
      expect(store.reopenClosedTab()?.held).toBeUndefined();
    });
  });
});

const EMPTY_TAB: FSEntry = { name: "New Tab", path: "", kind: "file" };

function withPane<T>(fn: (store: ReturnType<typeof createTabStore>, pane: ReturnType<typeof createPaneStore>) => T): T {
  return createRoot(() => {
    const pane = createPaneStore("test");
    return fn(createTabStore({ pane }), pane);
  });
}

describe("a tab the person opened stays (MRK-260)", () => {
  const shown = (store: ReturnType<typeof createTabStore>) =>
    store.tabs().map((tab) => `${tab.filePath}${tab.isPinned ? "" : " (temporary)"}`);

  it("files opened in tabs of \"+\" survive the next clicks, which share one temporary tab", () => {
    withStore((store) => {
      for (const name of ["notes.md", "README.md", "sample.png"]) {
        flush();
        store.openTab(EMPTY_TAB, "r");
        flush();
        store.loadInActiveTab(entry(name), "r");
      }
      flush();
      expect(shown(store)).toEqual(["notes.md", "README.md", "sample.png"]);

      store.loadInActiveTab(entry("sample.pdf"), "r");
      flush();
      expect(shown(store)).toEqual(["notes.md", "README.md", "sample.png", "sample.pdf (temporary)"]);

      store.loadInActiveTab(entry("guide.adoc"), "r");
      flush();
      expect(shown(store)).toEqual(["notes.md", "README.md", "sample.png", "guide.adoc (temporary)"]);
    });
  });

  it("a file already in the temporary tab stays once it is opened in a tab of \"+\"", () => {
    withStore((store) => {
      store.loadInActiveTab(entry("notes.md"), "r");
      flush();
      store.openTab(EMPTY_TAB, "r");
      flush();
      store.loadInActiveTab(entry("notes.md"), "r");
      flush();
      expect(shown(store)).toEqual(["notes.md"]);
      store.loadInActiveTab(entry("other.md"), "r");
      flush();
      expect(shown(store)).toEqual(["notes.md", "other.md (temporary)"]);
    });
  });

  it("a reopened tab does not become a second temporary tab", () => {
    withStore((store) => {
      const notes = store.loadInActiveTab(entry("notes.md"), "r");
      flush();
      store.closeTab(notes);
      flush();
      store.loadInActiveTab(entry("other.md"), "r");
      flush();
      store.reopenClosedTab();
      flush();
      expect(shown(store)).toEqual(["other.md (temporary)", "notes.md"]);
    });
  });

  it("the temporary tab on the screen is not taken while it has unsaved text", () => {
    withPane((store, pane) => {
      const notes = store.loadInActiveTab(entry("notes.md"), "r");
      flush();
      pane.setSavedContent("disk");
      flush();
      pane.setEditorContent("typed");
      flush();
      store.loadInActiveTab(entry("other.md"), "r");
      flush();
      expect(shown(store)).toEqual(["notes.md", "other.md (temporary)"]);
      expect(store.getTab(notes)?.editorContent).toBe("typed");
    });
  });

  it("nor is one in the background; a clean one is", () => {
    withPane((store) => {
      const notes = store.loadInActiveTab(entry("notes.md"), "r");
      flush();
      store.openTab(entry("front.md"), "r");
      store.updateTabContent(notes, { editorContent: "typed", savedContent: "disk" });
      flush();
      store.loadInActiveTab(entry("other.md"), "r");
      flush();
      expect(shown(store)).toEqual(["notes.md", "front.md", "other.md (temporary)"]);
      expect(store.getTab(notes)?.editorContent).toBe("typed");
      store.activateTab("r::front.md");
      flush();
      store.loadInActiveTab(entry("third.md"), "r");
      flush();
      expect(shown(store)).toEqual(["notes.md", "front.md", "third.md (temporary)"]);
    });
  });
});

describe("a tab keeps its place (MRK-261, MRK-267)", () => {
  const at = (top: number): TabScrollPositions => ({
    previewScrollTop: top,
    previewScrollAnchor: { blockIndex: top / 100, offset: -5 },
    editorPlace: EditorView.scrollIntoView(top),
    mediaView: { kind: "image", fit: false, scale: top / 100, tx: top, ty: -top },
  });
  const placeIn = (tab: TabScrollPositions | undefined) => ({
    previewScrollTop: tab?.previewScrollTop,
    previewScrollAnchor: tab?.previewScrollAnchor,
    editorPlace: tab?.editorPlace,
    mediaView: tab?.mediaView,
  });

  it("closed and reopened: the place it had on the screen at that moment", () => {
    withStore((store) => {
      const a = store.openTab(entry("a.md"), "r");
      const [old, last] = [at(100), at(700)];
      flush();
      store.snapshotActiveTab(old);
      flush();
      store.setScrollCapture((id) => (id === a ? last : {}));
      flush();
      store.closeTab(a);
      flush();
      expect(placeIn(store.reopenClosedTab())).toEqual(last);
    });
  });

  it("a background tab closes with the place it was left at, not with the one on the screen", () => {
    withStore((store) => {
      const left = at(300);
      flush();
      const a = store.openTab(entry("a.md"), "r");
      flush();
      store.setScrollCapture((id) => (id === a ? left : at(900)));
      flush();
      store.openTab(entry("b.md"), "r");
      flush();
      store.closeTab(a);
      flush();
      expect(placeIn(store.reopenClosedTab())).toEqual(left);
    });
  });

  it("several closed tabs come back in a row, each at its own place, while none has loaded", () => {
    withStore((store) => {
      const places: Record<string, TabScrollPositions> = {};
      for (const [index, name] of ["a.md", "b.md", "c.md"].entries()) {
        flush();
        places[store.openTab(entry(name), "r")] = at(100 * (index + 1));
      }
      flush();
      store.setScrollCapture((id) => places[id] ?? {});
      for (const id of Object.keys(places)) {
        flush();
        store.activateTab(id);
        flush();
        store.closeTab(id);
      }
      // From here on the screen has nothing drawn, and reads as the top.
      flush();
      store.setScrollCapture(() => at(0));
      flush();
      for (const id of Object.keys(places).reverse()) expect(store.reopenClosedTab()?.id).toBe(id);
      flush();
      for (const [id, place] of Object.entries(places)) expect(placeIn(store.getTab(id))).toEqual(place);
    });
  });

  it("the same file closed twice comes back at the last place, and asking again leaves it there", () => {
    withStore((store) => {
      for (const place of [at(100), at(500)]) {
        flush();
        const id = store.openTab(entry("a.md"), "r");
        flush();
        store.setScrollCapture(() => place);
        flush();
        store.closeTab(id);
      }
      flush();
      expect(store.reopenClosedTab()?.previewScrollTop).toBe(500);
      flush();
      expect(store.reopenClosedTab()?.previewScrollTop).toBe(500);
      flush();
      expect(store.tabs()).toHaveLength(1);
    });
  });

  it("renamed on the screen: the place goes with the new name", () => {
    withStore((store) => {
      const place = at(400);
      const id = store.openTab(entry("a.png"), "r");
      flush();
      store.setScrollCapture(() => place);
      flush();
      store.updateTabFile(id, "b.png", "b.png");
      flush();
      expect(placeIn(store.getTab("r::b.png"))).toEqual(place);
    });
  });

  it("a file that takes the temporary tab starts without the place of the one before", () => {
    withStore((store) => {
      store.setScrollCapture(() => at(400));
      flush();
      store.loadInActiveTab(entry("a.png"), "r");
      flush();
      const nextId = store.loadInActiveTab(entry("b.png"), "r");
      flush();
      const next = store.getTab(nextId);
      expect(placeIn(next)).toEqual({
        previewScrollTop: 0, previewScrollAnchor: null, editorPlace: undefined, mediaView: undefined,
      });
    });
  });
});

describe("a tab closed by Discard comes back from the disk (MRK-165)", () => {
  it("reopening a discarded file tab shows the saved text, not the discarded one", () => {
    withPane((store, pane) => {
      const a = store.openTab(entry("a.md"), "r");
      flush();
      pane.setEditorContent("discarded");
      flush();
      pane.setSavedContent("on disk");
      flush();
      store.closeTabs([a], { discard: true });
      flush();
      const reopened = store.reopenClosedTab();
      flush();
      expect(reopened?.id).toBe(a);
      expect(reopened?.needsLoad).toBe(true);
      expect(reopened?.editorContent).toBe("on disk");
      expect(reopened?.savedContent).toBe("on disk");
    });
  });

  it("the page of the discarded text goes with it, and the one of a tab with nothing to discard stays", () => {
    withPane((store, pane) => {
      const page = { html: "<p>of the text</p>", frontmatter: { title: "of the text" }, includePaths: ["part.md"] };
      const clean = store.openTab(entry("clean.md"), "r", { background: true });
      store.updateTabContent(clean, { editorContent: "same", savedContent: "same", ...page });
      flush();
      const edited = store.openTab(entry("a.md"), "r");
      store.updateTabContent(edited, { includePaths: page.includePaths });
      flush();
      pane.setEditorContent("discarded");
      flush();
      pane.setSavedContent("on disk");
      flush();
      pane.setHtml(page.html);
      flush();
      pane.setFrontmatter(page.frontmatter);
      flush();
      store.closeTabs([clean, edited], { discard: true });
      flush();
      expect(store.reopenClosedTab()).toMatchObject({ id: edited, html: "", frontmatter: null, includePaths: [] });
      flush();
      expect([pane.html(), pane.frontmatter()]).toEqual(["", null]);
      expect(store.reopenClosedTab()).toMatchObject({ id: clean, ...page });
    });
  });

  it("a discarded file whose id is taken again activates the live tab, never a draft of the discarded text", () => {
    withPane((store, pane) => {
      flush();
      const a = store.openTab(entry("a.md"), "r");
      flush();
      pane.setEditorContent("discarded");
      flush();
      pane.setSavedContent("on disk");
      flush();
      store.closeTabs([a], { discard: true });
      flush();
      const live = store.openTab(entry("a.md"), "r", { background: true });
      store.updateTabContent(live, { editorContent: "on disk", savedContent: "on disk" });
      const asked: string[] = [];
      flush();
      store.setReopenResolver((closed) => { asked.push(closed.editorContent); return { ...closed, id: "__scratch__::scratch://recovered.md", rootId: "__scratch__", filePath: "scratch://recovered.md", savedContent: "", needsLoad: false }; });
      flush();
      const reopened = store.reopenClosedTab();
      flush();
      expect(asked).toEqual([]);
      expect(reopened?.id).toBe(live);
      expect(store.tabs().filter((tab) => tab.id === live)).toHaveLength(1);
    });
  });

  it("control: a file tab closed without Discard keeps its unsaved text for a draft when its id is taken", () => {
    withPane((store, pane) => {
      const a = store.openTab(entry("a.md"), "r");
      flush();
      pane.setEditorContent("kept");
      flush();
      pane.setSavedContent("on disk");
      flush();
      store.closeTabs([a]);
      flush();
      const live = store.openTab(entry("a.md"), "r", { background: true });
      const asked: string[] = [];
      flush();
      store.setReopenResolver((closed) => { asked.push(closed.editorContent); return null; });
      flush();
      expect(store.reopenClosedTab()?.id).toBe(live);
      flush();
      expect(asked).toEqual(["kept"]);
    });
  });

  it("a draft with no file keeps all its text when closed by Discard, as today", () => {
    withPane((store, pane) => {
      const draft = store.openTab({ name: "Untitled-1.md", path: "scratch://Untitled-1.md", kind: "file" }, "__scratch__");
      flush();
      pane.setEditorContent("draft text");
      flush();
      pane.setSavedContent("");
      flush();
      store.closeTabs([draft], { discard: true });
      flush();
      const reopened = store.reopenClosedTab();
      flush();
      expect(reopened?.id).toBe(draft);
      expect(reopened?.editorContent).toBe("draft text");
    });
  });

  it("the tab displaced by a rename keeps what it keeps today (MRK-165)", () => {
    withStore((store) => {
      const a = store.openTab(entry("a.md"), "r", { background: true });
      store.updateTabContent(a, { editorContent: "displaced text", savedContent: "displaced saved" });
      flush();
      const b = store.openTab(entry("b.md"), "r");
      const kept: TabState[] = [];
      flush();
      store.updateTabFile(b, "a.md", "a.md", "r", {}, (displaced) => { kept.push(displaced); return displaced; });
      flush();
      const reopened = store.reopenClosedTab();
      flush();
      expect(kept).toHaveLength(1);
      expect(reopened?.editorContent).toBe("displaced text");
      expect(reopened?.savedContent).toBe("displaced saved");
    });
  });
});

describe("what the list of closed tabs holds (MRK-208)", () => {
  it("50 tabs, the last closed first, and not the one before them", () => {
    withStore((store) => {
      const ids = Array.from({ length: 51 }, (_, i) => store.openTab(entry(`f${i}.md`), "r"));
      flush();
      store.closeTabs(ids);
      flush();
      for (const id of ids.slice(1).reverse()) expect(store.reopenClosedTab()?.id).toBe(id);
      expect(store.reopenClosedTab()).toBeUndefined();
    });
  });

  it("a drawing with no file, whose text is elsewhere, and not the empty tab", () => {
    withStore((store) => {
      const drawing = store.openTab(entry("scratch://Untitled-1.excalidraw"), "__scratch__");
      const empty = store.openTab({ name: "New Tab", kind: "file", path: "" }, "r");
      flush();
      store.closeTabs([drawing, empty]);
      flush();
      expect(store.reopenClosedTab()?.id).toBe(drawing);
      expect(store.reopenClosedTab()).toBeUndefined();
    });
  });
});
