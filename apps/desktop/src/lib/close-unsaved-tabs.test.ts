// MRK-131 — the shared unsaved-close gesture (close-unsaved-tabs.ts): the
// save rules the tab bar's bulk close (Close Others / Close to the Right /
// Close All) and the workspace close (MRK-108, folder.test.ts) run through
// the same code. These tests drive the REAL gesture with a controlled write
// (the ./fs.ts mock, like folder.test.ts) and real pane/tab stores — no
// copies of the dirty notion, the write map or the final-scan loop.
//
// The snapshot scoping is the parametrisation under test: the tab-bar shape
// hands it a set of tab ids in ONE pane (scanPanes = that pane, inSnapshot
// by id); the workspace shape hands it the snapshot roots in EVERY pane.

import { beforeEach, describe, expect, it, mock } from "bun:test";
import { installLocalStorageMock } from "@markdraw/core/test-utils.ts";
import { createPaneManager } from "@markdraw/ui/composables/create-pane-manager.ts";
import type { PaneStore } from "@markdraw/ui/composables/create-pane-store.ts";
import type { FSEntry } from "@markdraw/core/types.ts";
import type { TabState } from "@markdraw/core/tabs.ts";

installLocalStorageMock();

// The gesture's only disk dependency: one controlled `writeFile` per file.
// `writeHook` parks or fails individual writes; without it every write
// resolves at once.
let writeFileCalls: Array<{ path: string; content: string }> = [];
let writeHook: ((path: string, content: string) => Promise<void>) | undefined;
let failWrite = false;

mock.module("./fs.ts", () => ({
  writeFile: (path: string, content: string) => {
    writeFileCalls.push({ path, content });
    if (writeHook) return writeHook(path, content);
    if (failWrite) return Promise.reject(new Error("disk full"));
    return Promise.resolve();
  },
}));

import {
  closeableSnapshotTabIds,
  runUnsavedCloseGesture,
  type UnsavedCloseGesture,
  type UnsavedTab,
} from "./close-unsaved-tabs.ts";
import { SCRATCH_ROOT_ID } from "./scratch.ts";

const alpha: FSEntry = { kind: "file", name: "alpha.md", path: "alpha.md" };
const beta: FSEntry = { kind: "file", name: "beta.md", path: "beta.md" };
const roadmap: FSEntry = { kind: "file", name: "roadmap.md", path: "roadmap.md" };
const scratchEntry: FSEntry = { kind: "file", name: "Untitled-1.md", path: "scratch://Untitled-1.md" };

beforeEach(() => {
  writeFileCalls = [];
  writeHook = undefined;
  failWrite = false;
  localStorage.clear();
});

/** The prompt side of the harness: every call's tab list, and the choice
 *  queue the confirm answers from (the last choice repeats while the gesture
 *  keeps re-prompting). */
interface PromptHarness {
  promptCalls: Array<readonly UnsavedTab[]>;
  failures: Array<{ error: unknown; tab: UnsavedTab }>;
  closeCalls: Array<{ discard: boolean }>;
}

/** A tab-bar-shaped gesture: the snapshot is a set of tab ids, the dirty
 *  scan reads ONE pane, and closeSnapshot closes the snapshot through the
 *  real store (the host's job in app.tsx — minus the scratch filter, which
 *  closeableSnapshotTabIds covers on its own). */
function tabGestureHarness(
  paneManager: ReturnType<typeof createPaneManager>,
  snapshot: readonly string[],
  choices: Array<"confirm" | "deny" | "cancel">,
  opts: { listDestinationless?: boolean; scanAllPanes?: boolean; paneIndex?: number; closeThroughStore?: boolean } = {},
): PromptHarness & { gesture: UnsavedCloseGesture } {
  const snapshotIds = new Set(snapshot);
  const promptCalls: Array<readonly UnsavedTab[]> = [];
  const failures: Array<{ error: unknown; tab: UnsavedTab }> = [];
  const closeCalls: Array<{ discard: boolean }> = [];
  let choiceIndex = 0;
  const pane = paneManager.panes()[opts.paneIndex ?? 0]!;
  const gesture: UnsavedCloseGesture = {
    panes: () => paneManager.panes(),
    scanPanes: () => (opts.scanAllPanes ? paneManager.panes() : [pane]),
    inSnapshot: (tab) => snapshotIds.has(tab.id),
    // Root ids are their own absolute destination ("/notes" → "/notes");
    // the scratch sentinel has none.
    rootPathOf: (tab) =>
      tab.rootId === SCRATCH_ROOT_ID || tab.filePath.startsWith("scratch://")
        ? undefined
        : tab.rootId,
    rootNameOf: (rootId) => rootId.split("/").filter(Boolean).pop() ?? rootId,
    listDestinationless: opts.listDestinationless ?? false,
    confirm: async (tabs) => {
      promptCalls.push(tabs);
      const choice = choices[Math.min(choiceIndex, choices.length - 1)]!;
      choiceIndex += 1;
      return choice;
    },
    reportSaveFailure: (error, tab) => {
      failures.push({ error, tab });
    },
    closeSnapshot: ({ discard }) => {
      closeCalls.push({ discard });
      // The real host closes the snapshot ids through the store (minus the
      // scratch filter closeableSnapshotTabIds covers on its own); tests
      // that only care about the gesture's contract opt out.
      if (opts.closeThroughStore === false) return;
      pane.tabs.closeTabs(snapshot.filter((id) => pane.tabs.getTab(id)));
    },
  };
  return { gesture, promptCalls, failures, closeCalls };
}

function setupPaneManager(paneCount = 1) {
  const paneManager = createPaneManager();
  for (let i = 1; i < paneCount; i++) paneManager.splitFromActive();
  paneManager.setActivePane(0);
  return paneManager;
}

/** A dirty tab in the pane's active slot: the live buffer differs from the
 *  last content written to it — the notion autosave answers and the Close
 *  Tab prompt checks. The selection points at the tab's file, as the
 *  production select path leaves it. */
function dirtyActiveTab(pane: PaneStore, entry: FSEntry, rootId = "/notes") {
  const id = pane.tabs.openTab(entry, rootId);
  pane.setSelectedFile(entry);
  pane.setSelectedRootId(rootId);
  pane.setEditorContent(`edited ${entry.name}`);
  pane.setSavedContent(`on disk ${entry.name}`);
  return id;
}

/** A dormant dirty tab (not the active one): the record itself is dirty. */
function dirtyDormantTab(pane: PaneStore, entry: FSEntry, rootId = "/notes") {
  const id = pane.tabs.openTab(entry, rootId, { background: true });
  pane.tabs.updateTabContent(id, {
    editorContent: `edited ${entry.name}`,
    savedContent: `on disk ${entry.name}`,
  });
  return id;
}

function cleanTab(pane: PaneStore, entry: FSEntry, rootId = "/notes") {
  const id = pane.tabs.openTab(entry, rootId, { background: true });
  pane.tabs.updateTabContent(id, {
    editorContent: `on disk ${entry.name}`,
    savedContent: `on disk ${entry.name}`,
  });
  return id;
}

describe("MRK-131 — the shared unsaved-close gesture", () => {
  it("closes with no prompt when no tab of the snapshot is unsaved", async () => {
    const paneManager = setupPaneManager();
    const pane = paneManager.activePane();
    const a = cleanTab(pane, alpha);
    const b = cleanTab(pane, beta);
    const h = tabGestureHarness(paneManager, [a, b], ["cancel"]);

    expect(await runUnsavedCloseGesture(h.gesture)).toBe("proceed");

    expect(h.promptCalls).toEqual([]);
    expect(h.failures).toEqual([]);
    expect(h.closeCalls).toEqual([{ discard: false }]);
    expect(writeFileCalls).toEqual([]);
    expect(pane.tabs.getTab(a)).toBeUndefined();
    expect(pane.tabs.getTab(b)).toBeUndefined();
  });

  it("asks once listing the dirty tab with its identity, destination and buffer", async () => {
    const paneManager = setupPaneManager();
    const pane = paneManager.activePane();
    const kept = cleanTab(pane, beta); // the Close Others anchor: outside the snapshot
    const dirty = dirtyActiveTab(pane, alpha);
    const h = tabGestureHarness(paneManager, [dirty, kept], ["cancel"]);

    expect(await runUnsavedCloseGesture(h.gesture)).toBe("abort");

    // Exactly one prompt, carrying exactly the dirty snapshot tab.
    expect(h.promptCalls).toHaveLength(1);
    expect(h.promptCalls[0]).toEqual([{
      rootId: "/notes",
      rootName: "notes",
      filePath: "alpha.md",
      fileName: "alpha.md",
      path: "/notes/alpha.md",
      content: "edited alpha.md",
    }]);
    expect(h.closeCalls).toEqual([]);
    expect(pane.tabs.getTab(dirty)).toBeDefined();
  });

  it("Cancel keeps every tab of the snapshot", async () => {
    const paneManager = setupPaneManager();
    const pane = paneManager.activePane();
    const dirty = dirtyActiveTab(pane, alpha);
    const clean = cleanTab(pane, beta);
    const h = tabGestureHarness(paneManager, [dirty, clean], ["cancel"]);

    expect(await runUnsavedCloseGesture(h.gesture)).toBe("abort");

    expect(h.promptCalls).toHaveLength(1);
    expect(writeFileCalls).toEqual([]);
    expect(h.closeCalls).toEqual([]);
    expect(pane.tabs.getTab(dirty)).toBeDefined();
    expect(pane.tabs.getTab(clean)).toBeDefined();
  });

  it("Discard closes the whole snapshot without writing — and nothing outside it", async () => {
    const paneManager = setupPaneManager();
    const pane = paneManager.activePane();
    const dirtyAlpha = dirtyActiveTab(pane, alpha);
    const cleanRoadmap = cleanTab(pane, roadmap);
    // The anchor Close Others keeps: OUTSIDE the snapshot — and dirty, so a
    // close that leaked past the snapshot would take it visibly.
    const keptBeta = dirtyDormantTab(pane, beta);
    const h = tabGestureHarness(paneManager, [dirtyAlpha, cleanRoadmap], ["deny"]);

    expect(await runUnsavedCloseGesture(h.gesture)).toBe("proceed");

    expect(h.promptCalls).toHaveLength(1);
    expect(h.promptCalls[0].map((tab) => tab.fileName)).toEqual(["alpha.md"]);
    expect(writeFileCalls).toEqual([]);
    expect(h.closeCalls).toEqual([{ discard: true }]);
    // The snapshot went; the tab outside it (dirty even) stayed.
    expect(pane.tabs.getTab(dirtyAlpha)).toBeUndefined();
    expect(pane.tabs.getTab(cleanRoadmap)).toBeUndefined();
    expect(pane.tabs.getTab(keptBeta)).toBeDefined();
    // The survivor became the active tab and kept its dirty buffer.
    expect(pane.editorContent()).toBe(`edited ${beta.name}`);
    expect(pane.savedContent()).toBe(`on disk ${beta.name}`);
  });

  it("Save and close writes each file once BEFORE anything closes, then closes", async () => {
    const paneManager = setupPaneManager();
    const pane = paneManager.activePane();
    const dirty = dirtyActiveTab(pane, alpha);
    const h = tabGestureHarness(paneManager, [dirty], ["confirm"]);
    const write = Promise.withResolvers<void>();
    writeHook = () => write.promise;

    const running = runUnsavedCloseGesture(h.gesture);
    await Promise.resolve();
    await Promise.resolve();

    // The write is pending: nothing closed yet (order, not final state).
    expect(writeFileCalls).toEqual([{ path: "/notes/alpha.md", content: "edited alpha.md" }]);
    expect(h.closeCalls).toEqual([]);
    expect(pane.tabs.getTab(dirty)).toBeDefined();

    write.resolve();
    expect(await running).toBe("proceed");

    // One write, then the close — and the saved mark caught up.
    expect(writeFileCalls).toHaveLength(1);
    expect(h.closeCalls).toEqual([{ discard: false }]);
    expect(pane.tabs.getTab(dirty)).toBeUndefined();
  });

  it("a failed write keeps the tab open, reports the file and closes nothing", async () => {
    const paneManager = setupPaneManager();
    const pane = paneManager.activePane();
    const dirty = dirtyActiveTab(pane, alpha);
    const h = tabGestureHarness(paneManager, [dirty], ["confirm"]);
    failWrite = true;

    expect(await runUnsavedCloseGesture(h.gesture)).toBe("abort");

    expect(h.failures).toHaveLength(1);
    expect(h.failures[0].tab.fileName).toBe("alpha.md");
    expect(h.failures[0].error).toBeInstanceOf(Error);
    expect(h.closeCalls).toEqual([]);
    // The tab is still there, still dirty: the active tab's buffer lives in
    // the pane's live signals (typing edits those), and they were untouched.
    expect(pane.tabs.getTab(dirty)).toBeDefined();
    expect(pane.editorContent()).toBe(`edited ${alpha.name}`);
    expect(pane.savedContent()).toBe(`on disk ${alpha.name}`);
  });

  it("never scans, prompts or closes a tab outside the snapshot — even one opened while the prompt is up", async () => {
    const paneManager = setupPaneManager();
    const pane = paneManager.activePane();
    const dirty = dirtyActiveTab(pane, alpha);
    const gate = Promise.withResolvers<"confirm" | "deny" | "cancel">();
    const promptCalls: Array<readonly UnsavedTab[]> = [];
    const closeCalls: Array<{ discard: boolean }> = [];
    const gesture: UnsavedCloseGesture = {
      panes: () => paneManager.panes(),
      scanPanes: () => [pane],
      inSnapshot: (tab) => tab.id === dirty,
      rootPathOf: (tab) => (tab.rootId === SCRATCH_ROOT_ID ? undefined : tab.rootId),
      rootNameOf: (rootId) => rootId,
      listDestinationless: false,
      confirm: async (tabs) => {
        promptCalls.push(tabs);
        return gate.promise;
      },
      reportSaveFailure: () => {},
      closeSnapshot: () => {
        closeCalls.push({ discard: false });
        pane.tabs.closeTabs([dirty]);
      },
    };

    const running = runUnsavedCloseGesture(gesture);
    await Promise.resolve();
    // While the prompt is up, a new dirty tab appears — outside the snapshot.
    const opened = dirtyDormantTab(pane, beta);
    gate.resolve("confirm");
    expect(await running).toBe("proceed");

    // The prompt listed only the snapshot tab; the late tab was never asked
    // about and never closed.
    expect(promptCalls).toHaveLength(1);
    expect(promptCalls[0].map((tab) => tab.fileName)).toEqual(["alpha.md"]);
    expect(closeCalls).toEqual([{ discard: false }]);
    expect(pane.tabs.getTab(opened)).toBeDefined();
    expect(pane.tabs.getTab(dirty)).toBeUndefined();
  });

  it("a tab edited during the write comes back to the prompt with its new content", async () => {
    const paneManager = setupPaneManager();
    const pane = paneManager.activePane();
    const dirty = dirtyActiveTab(pane, alpha);
    const h = tabGestureHarness(paneManager, [dirty], ["confirm", "deny"]);
    const write = Promise.withResolvers<void>();
    writeHook = () => write.promise;

    const running = runUnsavedCloseGesture(h.gesture);
    await Promise.resolve();
    await Promise.resolve();
    // The user keeps typing while the write is pending: the live buffer moves
    // past what is being written.
    pane.setEditorContent("newer edit");
    write.resolve();
    expect(await running).toBe("proceed");

    // The stale first list did NOT close: the final scan found the edit and
    // re-prompted with the new content; the second choice (Discard) closed.
    expect(h.promptCalls).toHaveLength(2);
    expect(h.promptCalls[1]).toHaveLength(1);
    expect(h.promptCalls[1][0].content).toBe("newer edit");
    expect(writeFileCalls).toEqual([{ path: "/notes/alpha.md", content: "edited alpha.md" }]);
    expect(h.closeCalls).toEqual([{ discard: true }]);
    expect(pane.tabs.getTab(dirty)).toBeUndefined();
  });

  it("twins with different buffers are a conflict: nothing writes, nothing closes, the file is reported", async () => {
    const paneManager = setupPaneManager();
    const pane = paneManager.activePane();
    const first = dirtyActiveTab(pane, alpha);
    // A second tab of the SAME file with a different buffer (the active tab
    // reads the pane signal, the dormant one its record).
    const second = pane.tabs.openTab(alpha, "/notes", { background: true });
    pane.tabs.updateTabContent(second, {
      editorContent: "other version",
      savedContent: "on disk alpha.md",
    });
    const h = tabGestureHarness(paneManager, [first, second], ["confirm"]);

    expect(await runUnsavedCloseGesture(h.gesture)).toBe("abort");

    expect(h.promptCalls).toHaveLength(1);
    expect(h.promptCalls[0].map((tab) => tab.fileName)).toEqual(["alpha.md", "alpha.md"]);
    expect(writeFileCalls).toEqual([]);
    expect(h.failures).toHaveLength(1);
    expect(String(h.failures[0].error)).toContain("/notes/alpha.md");
    expect(h.closeCalls).toEqual([]);
    expect(pane.tabs.getTab(first)).toBeDefined();
    expect(pane.tabs.getTab(second)).toBeDefined();
  });

  it("equal duplicates of one file write once and close together", async () => {
    const paneManager = setupPaneManager();
    const pane = paneManager.activePane();
    const first = dirtyActiveTab(pane, alpha);
    const second = pane.tabs.openTab(alpha, "/notes", { background: true });
    pane.tabs.updateTabContent(second, {
      editorContent: "edited alpha.md",
      savedContent: "on disk alpha.md",
    });
    const h = tabGestureHarness(paneManager, [first, second], ["confirm"]);

    expect(await runUnsavedCloseGesture(h.gesture)).toBe("proceed");

    expect(writeFileCalls).toEqual([{ path: "/notes/alpha.md", content: "edited alpha.md" }]);
    expect(h.failures).toEqual([]);
    expect(pane.tabs.getTab(first)).toBeUndefined();
    expect(pane.tabs.getTab(second)).toBeUndefined();
  });

  it("treats a tab still needing its load as clean — no prompt", async () => {
    const paneManager = setupPaneManager();
    const pane = paneManager.activePane();
    const stale = pane.tabs.openTab(alpha, "/notes", { background: true });
    pane.tabs.updateTabContent(stale, {
      editorContent: "stale",
      savedContent: "on disk alpha.md",
      needsLoad: true,
    });
    const h = tabGestureHarness(paneManager, [stale], ["cancel"]);

    expect(await runUnsavedCloseGesture(h.gesture)).toBe("proceed");

    expect(h.promptCalls).toEqual([]);
    expect(h.closeCalls).toEqual([{ discard: false }]);
    expect(pane.tabs.getTab(stale)).toBeUndefined();
  });

  it("reads the active tab's dirty state from the pane's live signals, not its record", async () => {
    const paneManager = setupPaneManager();
    const pane = paneManager.activePane();
    // The record is clean (as right after a load); the typing lives only in
    // the pane's working buffer — the dirty scan must see it.
    const id = pane.tabs.openTab(alpha, "/notes");
    pane.setSelectedFile(alpha);
    pane.setSelectedRootId("/notes");
    pane.tabs.updateTabContent(id, { editorContent: "", savedContent: "" });
    pane.setEditorContent("typed, not yet saved");
    const h = tabGestureHarness(paneManager, [id], ["cancel"]);

    expect(await runUnsavedCloseGesture(h.gesture)).toBe("abort");

    expect(h.promptCalls).toHaveLength(1);
    expect(h.promptCalls[0][0].content).toBe("typed, not yet saved");
  });

  it("scans EVERY pane when the gesture owns roots in all of them (the workspace shape)", async () => {
    const paneManager = setupPaneManager(2);
    const other = paneManager.panes()[1];
    const dormant = dirtyDormantTab(other, alpha);
    // Workspace shape: the snapshot is the ROOT, the scan reads every pane.
    const promptCalls: Array<readonly UnsavedTab[]> = [];
    const gesture: UnsavedCloseGesture = {
      panes: () => paneManager.panes(),
      scanPanes: () => paneManager.panes(),
      inSnapshot: (tab) => tab.rootId === "/notes",
      rootPathOf: (tab) => (tab.rootId === SCRATCH_ROOT_ID ? undefined : tab.rootId),
      rootNameOf: (rootId) => rootId,
      listDestinationless: false,
      confirm: async (tabs) => {
        promptCalls.push(tabs);
        return "confirm";
      },
      reportSaveFailure: () => {},
      closeSnapshot: () => {},
    };

    expect(await runUnsavedCloseGesture(gesture)).toBe("proceed");

    expect(promptCalls).toHaveLength(1);
    expect(promptCalls[0].map((tab) => tab.fileName)).toEqual(["alpha.md"]);
    expect(writeFileCalls).toEqual([{ path: "/notes/alpha.md", content: "edited alpha.md" }]);
    expect(other.tabs.getTab(dormant)).toBeDefined(); // closeSnapshot is the host's step here
  });

  describe("destinationless (scratch) tabs of the tab-bar shape", () => {
    function scratchHarness(choices: Array<"confirm" | "deny" | "cancel">, content = "a draft") {
      const paneManager = setupPaneManager();
      const pane = paneManager.activePane();
      const id = pane.tabs.openTab(scratchEntry, SCRATCH_ROOT_ID);
      pane.setSelectedFile(scratchEntry);
      pane.setSelectedRootId(SCRATCH_ROOT_ID);
      pane.setEditorContent(content);
      pane.setSavedContent("");
      // Record-only close: whether the scratch really stays open is the host
      // filter's job (closeableSnapshotTabIds, tested below); here the gesture
      // contract is what matters — listed once, never written, never
      // re-prompted, and the right discard flag.
      const h = tabGestureHarness(paneManager, [id], choices, {
        listDestinationless: true,
        closeThroughStore: false,
      });
      return { paneManager, pane, id, h };
    }

    it("are listed in the prompt; Save and close neither writes nor re-prompts them and closes with discard:false", async () => {
      const { pane, id, h } = scratchHarness(["confirm"]);

      expect(await runUnsavedCloseGesture(h.gesture)).toBe("proceed");

      expect(h.promptCalls).toHaveLength(1);
      expect(h.promptCalls[0]).toEqual([{
        rootId: SCRATCH_ROOT_ID,
        rootName: SCRATCH_ROOT_ID,
        filePath: "scratch://Untitled-1.md",
        fileName: "Untitled-1.md",
        path: "",
        content: "a draft",
      }]);
      // No destination → no write, and the final scan does NOT re-list it
      // (re-prompting could never save it — it would loop).
      expect(writeFileCalls).toEqual([]);
      expect(h.promptCalls).toHaveLength(1);
      expect(h.closeCalls).toEqual([{ discard: false }]);
      // The gesture left the buffer alone: the tab is still there, still
      // dirty (its content lives in the pane's live signals — the active
      // slot) — the host filter (below) is what keeps it open.
      expect(pane.tabs.getTab(id)).toBeDefined();
      expect(pane.editorContent()).toBe("a draft");
      expect(pane.tabs.getTab(id)!.savedContent).toBe("");
    });

    it("close on Discard without saving", async () => {
      const { h } = scratchHarness(["deny"]);

      expect(await runUnsavedCloseGesture(h.gesture)).toBe("proceed");

      expect(writeFileCalls).toEqual([]);
      expect(h.closeCalls).toEqual([{ discard: true }]);
    });

    it("an empty scratch is not unsaved: it closes as today, unlisted", async () => {
      const { h } = scratchHarness(["cancel"], "");

      expect(await runUnsavedCloseGesture(h.gesture)).toBe("proceed");

      expect(h.promptCalls).toEqual([]);
      expect(h.closeCalls).toEqual([{ discard: false }]);
    });
  });
});

describe("MRK-131 — closeableSnapshotTabIds (the host's close decision)", () => {
  const isScratch = (tab: TabState) =>
    tab.rootId === SCRATCH_ROOT_ID || tab.filePath.startsWith("scratch://");

  function tabOf(id: string, overrides: Partial<TabState> = {}): TabState {
    return {
      id,
      filePath: overrides.filePath ?? `${id}.md`,
      rootId: overrides.rootId ?? "/notes",
      fileName: overrides.fileName ?? `${id}.md`,
      editorContent: overrides.editorContent ?? "",
      savedContent: overrides.savedContent ?? "",
      html: "",
      frontmatter: null,
      editorMode: "preview",
      editorScrollTop: 0,
      previewScrollTop: 0,
      previewScrollAnchor: null,
      isPinned: true,
      includePaths: [],
      needsLoad: false,
      ...overrides,
    };
  }

  it("closes every tab with a destination, written or discarded", () => {
    const tabs = new Map([["a", tabOf("a")], ["b", tabOf("b")]]);
    const ids = closeableSnapshotTabIds({
      ids: ["a", "b"],
      getTab: (id) => tabs.get(id),
      isDestinationless: isScratch,
      listedDestinationless: new Set(),
      hasContent: () => false,
      discard: false,
    });
    expect(ids).toEqual(["a", "b"]);
  });

  it("keeps a listed scratch open on Save and close, closes it on Discard", () => {
    const scratch = tabOf("s", { rootId: SCRATCH_ROOT_ID, filePath: "scratch://Untitled-1.md" });
    const tabs = new Map([["s", scratch]]);
    const listed = new Set(["scratch://Untitled-1.md"]);
    const base = {
      ids: ["s"],
      getTab: (id: string) => tabs.get(id),
      isDestinationless: isScratch,
      listedDestinationless: listed,
      hasContent: () => true,
    };
    expect(closeableSnapshotTabIds({ ...base, discard: false })).toEqual([]);
    expect(closeableSnapshotTabIds({ ...base, discard: true })).toEqual(["s"]);
  });

  it("keeps an unlisted scratch with content open, closes an empty one", () => {
    const scratch = tabOf("s", { rootId: SCRATCH_ROOT_ID, filePath: "scratch://Untitled-2.md" });
    const tabs = new Map([["s", scratch]]);
    const base = {
      ids: ["s"],
      getTab: (id: string) => tabs.get(id),
      isDestinationless: isScratch,
      listedDestinationless: new Set<string>(),
    };
    // Content worth keeping (a buffer or an Excalidraw scene): stays open.
    expect(closeableSnapshotTabIds({ ...base, hasContent: () => true, discard: false })).toEqual([]);
    // Nothing to lose: closes as today.
    expect(closeableSnapshotTabIds({ ...base, hasContent: () => false, discard: false })).toEqual(["s"]);
  });

  it("drops an id whose tab closed meanwhile", () => {
    const ids = closeableSnapshotTabIds({
      ids: ["gone", "here"],
      getTab: (id) => (id === "gone" ? undefined : tabOf(id)),
      isDestinationless: isScratch,
      listedDestinationless: new Set(),
      hasContent: () => false,
      discard: false,
    });
    expect(ids).toEqual(["here"]);
  });
});
