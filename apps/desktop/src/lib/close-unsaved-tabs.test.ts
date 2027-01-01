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
import { flush } from "solid-js";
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
// What the disk has by path. A file that is not here has the last saved text of
// its tab, which the harness knows; no test before MRK-198 changed it outside.
let onDisk: (path: string) => string;
let heldBack: string[] = [];
const disk = {
  // Imported late: it must get the fs of this file.
  read: async (path: string) => (await import("./file-on-disk.ts")).readFileOnDisk(path),
  isOurs: () => false,
  wrote: () => {},
  holdBack: (path: string) => { heldBack.push(path); },
  settled: async () => {},
  asking: () => () => {},
};

mock.module("./fs.ts", () => ({
  readFileContent: async (path: string) => onDisk(path),
  writeFile: (path: string, content: string) => {
    writeFileCalls.push({ path, content });
    if (writeHook) return writeHook(path, content);
    if (failWrite) return Promise.reject(new Error("disk full"));
    return Promise.resolve();
  },
}));

import {
  anyPaneHoldsDraft,
  capturedPaneStillHoldsTab,
  closeableSnapshotTabIds,
  formatUnsavedTabList,
  runPaneTabsCloseGesture,
  runUnsavedCloseGesture,
  scanUnsavedTabs,
  scratchHasContent,
  type PaneTabsCloseOptions,
  type UnsavedCloseGesture,
  type UnsavedCloseScanDeps,
  type UnsavedTab,
} from "./close-unsaved-tabs.ts";
import { drawingFiles } from "../components/drawing-files.ts";
import { SCRATCH_ROOT_ID } from "./scratch.ts";
import { createTabActions } from "./tab-actions.ts";

const alpha: FSEntry = { kind: "file", name: "alpha.md", path: "alpha.md" };
const beta: FSEntry = { kind: "file", name: "beta.md", path: "beta.md" };
const roadmap: FSEntry = { kind: "file", name: "roadmap.md", path: "roadmap.md" };
const scratchEntry: FSEntry = { kind: "file", name: "Untitled-1.md", path: "scratch://Untitled-1.md" };

beforeEach(() => {
  writeFileCalls = [];
  writeHook = undefined;
  failWrite = false;
  heldBack = [];
  onDisk = () => { throw new Error("No such file or directory (os error 2)"); };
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
    disk,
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
  flush();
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
  flush();
  return id;
}

/** A dormant dirty tab (not the active one): the record itself is dirty. */
function dirtyDormantTab(pane: PaneStore, entry: FSEntry, rootId = "/notes") {
  const id = pane.tabs.openTab(entry, rootId, { background: true });
  pane.tabs.updateTabContent(id, {
    editorContent: `edited ${entry.name}`,
    savedContent: `on disk ${entry.name}`,
  });
  flush();
  return id;
}

function cleanTab(pane: PaneStore, entry: FSEntry, rootId = "/notes") {
  const id = pane.tabs.openTab(entry, rootId, { background: true });
  pane.tabs.updateTabContent(id, {
    editorContent: `on disk ${entry.name}`,
    savedContent: `on disk ${entry.name}`,
  });
  flush();
  return id;
}

describe("MRK-131 — the shared unsaved-close gesture", () => {
  it("closes with no prompt when no tab of the snapshot is unsaved", async () => {
    const paneManager = setupPaneManager();
    const pane = paneManager.activePane();
    const a = cleanTab(pane, alpha);
    const b = cleanTab(pane, beta);
    const h = tabGestureHarness(paneManager, [a, b], ["cancel"]);

    flush();
    expect(await runUnsavedCloseGesture(h.gesture)).toBe("proceed");

    expect(h.promptCalls).toEqual([]);
    expect(h.failures).toEqual([]);
    expect(h.closeCalls).toEqual([{ discard: false }]);
    expect(writeFileCalls).toEqual([]);
    flush();
    expect(pane.tabs.getTab(a)).toBeUndefined();
    flush();
    expect(pane.tabs.getTab(b)).toBeUndefined();
  });

  it("asks once listing the dirty tab with its identity, destination and buffer", async () => {
    const paneManager = setupPaneManager();
    const pane = paneManager.activePane();
    const kept = cleanTab(pane, beta); // the Close Others anchor: outside the snapshot
    const dirty = dirtyActiveTab(pane, alpha);
    const h = tabGestureHarness(paneManager, [dirty, kept], ["cancel"]);

    flush();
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
    flush();
    expect(pane.tabs.getTab(dirty)).toBeDefined();
  });

  it("Cancel keeps every tab of the snapshot", async () => {
    const paneManager = setupPaneManager();
    const pane = paneManager.activePane();
    const dirty = dirtyActiveTab(pane, alpha);
    const clean = cleanTab(pane, beta);
    const h = tabGestureHarness(paneManager, [dirty, clean], ["cancel"]);

    flush();
    expect(await runUnsavedCloseGesture(h.gesture)).toBe("abort");

    expect(h.promptCalls).toHaveLength(1);
    expect(writeFileCalls).toEqual([]);
    expect(h.closeCalls).toEqual([]);
    flush();
    expect(pane.tabs.getTab(dirty)).toBeDefined();
    flush();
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

    flush();
    expect(await runUnsavedCloseGesture(h.gesture)).toBe("proceed");

    expect(h.promptCalls).toHaveLength(1);
    expect(h.promptCalls[0].map((tab) => tab.fileName)).toEqual(["alpha.md"]);
    expect(writeFileCalls).toEqual([]);
    expect(h.closeCalls).toEqual([{ discard: true }]);
    // The snapshot went; the tab outside it (dirty even) stayed.
    flush();
    expect(pane.tabs.getTab(dirtyAlpha)).toBeUndefined();
    flush();
    expect(pane.tabs.getTab(cleanRoadmap)).toBeUndefined();
    flush();
    expect(pane.tabs.getTab(keptBeta)).toBeDefined();
    // The survivor became the active tab and kept its dirty buffer.
    flush();
    expect(pane.editorContent()).toBe(`edited ${beta.name}`);
    expect(pane.savedContent()).toBe(`on disk ${beta.name}`);
  });

  it("Save and close writes each file once BEFORE anything closes, then closes", async () => {
    const paneManager = setupPaneManager();
    const pane = paneManager.activePane();
    const dirty = dirtyActiveTab(pane, alpha);
    const h = tabGestureHarness(paneManager, [dirty], ["confirm"]);
    const write = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    writeHook = () => {
      started.resolve();
      return write.promise;
    };

    flush();
    const running = runUnsavedCloseGesture(h.gesture);
    // The disk is read before the write (MRK-198), and that takes as long as it takes.
    await Promise.race([started.promise, running]);
    // A close that does not wait for the write has the time to happen.
    for (let i = 0; i < 20; i += 1) await Promise.resolve();

    // The write is pending: nothing closed yet (order, not final state).
    expect(writeFileCalls).toEqual([{ path: "/notes/alpha.md", content: "edited alpha.md" }]);
    expect(h.closeCalls).toEqual([]);
    flush();
    expect(pane.tabs.getTab(dirty)).toBeDefined();

    write.resolve();
    expect(await running).toBe("proceed");

    // One write, then the close — and the saved mark caught up.
    expect(writeFileCalls).toHaveLength(1);
    expect(h.closeCalls).toEqual([{ discard: false }]);
    flush();
    expect(pane.tabs.getTab(dirty)).toBeUndefined();
  });

  it("a file somebody else changed is not written: it is held, reported, and nothing closes (MRK-198)", async () => {
    const paneManager = setupPaneManager();
    const pane = paneManager.activePane();
    const dirty = dirtyActiveTab(pane, alpha);
    const h = tabGestureHarness(paneManager, [dirty], ["confirm"]);
    onDisk = () => "the text of somebody else";

    flush();
    expect(await runUnsavedCloseGesture(h.gesture)).toBe("abort");

    expect(writeFileCalls).toEqual([]);
    expect(heldBack).toEqual(["/notes/alpha.md"]);
    expect(h.failures.map(({ error }) => (error as Error).message)).toEqual(["The file was changed by someone else after the last save"]);
    expect(h.closeCalls).toEqual([]);
    flush();
    expect(pane.editorContent()).toBe("edited alpha.md");
  });

  it("a file with the last saved text is written with its own line ends (MRK-239)", async () => {
    const paneManager = setupPaneManager();
    const pane = paneManager.activePane();
    const dirty = dirtyActiveTab(pane, alpha);
    pane.setSavedContent("one\ntwo\n");
    pane.setEditorContent("one\n2\n");
    const h = tabGestureHarness(paneManager, [dirty], ["confirm"]);
    onDisk = () => "one\r\ntwo\r\n";

    flush();
    expect(await runUnsavedCloseGesture(h.gesture)).toBe("proceed");

    expect(writeFileCalls).toEqual([{ path: "/notes/alpha.md", content: "one\r\n2\r\n" }]);
    expect(heldBack).toEqual([]);
  });

  it("a failed write keeps the tab open, reports the file and closes nothing", async () => {
    const paneManager = setupPaneManager();
    const pane = paneManager.activePane();
    const dirty = dirtyActiveTab(pane, alpha);
    const h = tabGestureHarness(paneManager, [dirty], ["confirm"]);
    failWrite = true;

    flush();
    expect(await runUnsavedCloseGesture(h.gesture)).toBe("abort");

    expect(h.failures).toHaveLength(1);
    expect(h.failures[0].tab.fileName).toBe("alpha.md");
    expect(h.failures[0].error).toBeInstanceOf(Error);
    expect(h.closeCalls).toEqual([]);
    // The tab is still there, still dirty: the active tab's buffer lives in
    // the pane's live signals (typing edits those), and they were untouched.
    flush();
    expect(pane.tabs.getTab(dirty)).toBeDefined();
    flush();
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
      disk,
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

    flush();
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
    flush();
    expect(pane.tabs.getTab(opened)).toBeDefined();
    flush();
    expect(pane.tabs.getTab(dirty)).toBeUndefined();
  });

  it("a tab edited during the write comes back to the prompt with its new content", async () => {
    const paneManager = setupPaneManager();
    const pane = paneManager.activePane();
    const dirty = dirtyActiveTab(pane, alpha);
    const h = tabGestureHarness(paneManager, [dirty], ["confirm", "deny"]);
    const write = Promise.withResolvers<void>();
    writeHook = () => write.promise;

    flush();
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
    flush();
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

    flush();
    expect(await runUnsavedCloseGesture(h.gesture)).toBe("abort");

    expect(h.promptCalls).toHaveLength(1);
    expect(h.promptCalls[0].map((tab) => tab.fileName)).toEqual(["alpha.md", "alpha.md"]);
    expect(writeFileCalls).toEqual([]);
    expect(h.failures).toHaveLength(1);
    expect(String(h.failures[0].error)).toContain("/notes/alpha.md");
    expect(h.closeCalls).toEqual([]);
    flush();
    expect(pane.tabs.getTab(first)).toBeDefined();
    flush();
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

    flush();
    expect(await runUnsavedCloseGesture(h.gesture)).toBe("proceed");

    expect(writeFileCalls).toEqual([{ path: "/notes/alpha.md", content: "edited alpha.md" }]);
    expect(h.failures).toEqual([]);
    flush();
    expect(pane.tabs.getTab(first)).toBeUndefined();
    flush();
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

    flush();
    expect(await runUnsavedCloseGesture(h.gesture)).toBe("proceed");

    expect(h.promptCalls).toEqual([]);
    expect(h.closeCalls).toEqual([{ discard: false }]);
    flush();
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

    flush();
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
      disk,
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

    flush();
    expect(await runUnsavedCloseGesture(gesture)).toBe("proceed");

    expect(promptCalls).toHaveLength(1);
    expect(promptCalls[0].map((tab) => tab.fileName)).toEqual(["alpha.md"]);
    expect(writeFileCalls).toEqual([{ path: "/notes/alpha.md", content: "edited alpha.md" }]);
    flush();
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
      flush();
      return { paneManager, pane, id, h };
    }

    it("are listed in the prompt; Save and close neither writes nor re-prompts them and closes with discard:false", async () => {
      const { pane, id, h } = scratchHarness(["confirm"]);

      flush();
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
      flush();
      expect(pane.tabs.getTab(id)).toBeDefined();
      flush();
      expect(pane.editorContent()).toBe("a draft");
      flush();
      expect(pane.tabs.getTab(id)!.savedContent).toBe("");
    });

    it("close on Discard without saving", async () => {
      const { h } = scratchHarness(["deny"]);

      flush();
      expect(await runUnsavedCloseGesture(h.gesture)).toBe("proceed");

      expect(writeFileCalls).toEqual([]);
      expect(h.closeCalls).toEqual([{ discard: true }]);
    });

    it("an empty scratch is not unsaved: it closes as today, unlisted", async () => {
      const { h } = scratchHarness(["cancel"], "");

      flush();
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

// ── MRK-131 fix round 1 (review mrk131-rev-20261219T202415) ─────────────
// One suite per finding, each through the REAL host gesture
// (runPaneTabsCloseGesture) with the real pane manager and tab store — the
// same wiring app.tsx uses, with the host seams (confirm, scene map, toast)
// injected.

/** The host-gesture harness: live panes from the manager, a deferred
 *  confirm (the test drives WHEN the answer arrives — e.g. after a pane
 *  collapse), and the scene map standing in for app.tsx's scratchScenes. */
function paneGestureHarness(
  paneManager: ReturnType<typeof createPaneManager>,
  originPane: PaneStore,
  tabIds: readonly string[],
  opts2: {
    scenes?: Map<string, number>;
    extraUnsaved?: (tab: TabState) => boolean;
  } = {},
) {
  const promptCalls: Array<readonly UnsavedTab[]> = [];
  const failures: Array<{ error: unknown; tab: UnsavedTab }> = [];
  const scratchClosed: TabState[] = [];
  const gate = Promise.withResolvers<"confirm" | "deny" | "cancel">();
  const opts: PaneTabsCloseOptions = {
    disk,
    panes: () => paneManager.panes(),
    originPane,
    tabIds,
    rootPathOf: (tab) =>
      tab.rootId === SCRATCH_ROOT_ID || tab.filePath.startsWith("scratch://")
        ? undefined
        : tab.rootId,
    rootNameOf: (rootId) => rootId.split("/").filter(Boolean).pop() ?? rootId,
    isDestinationless: (tab) => tab.rootId === SCRATCH_ROOT_ID || tab.filePath.startsWith("scratch://"),
    scratchHasContent: (pane, tab) => {
      if (opts2.scenes?.has(tab.filePath)) return (opts2.scenes.get(tab.filePath) ?? 0) > 0;
      const content = tab.id === pane.tabs.activeTabId() ? pane.editorContent() : tab.editorContent;
      return content.trim() !== "";
    },
    extraUnsaved: opts2.extraUnsaved,
    onScratchClosed: (tab) => { scratchClosed.push(tab); },
    confirm: async (tabs) => {
      promptCalls.push(tabs);
      return gate.promise;
    },
    reportSaveFailure: (error, tab) => { failures.push({ error, tab }); },
  };
  return { opts, gate, promptCalls, failures, scratchClosed };
}

/** The production move path (tab-actions.ts moveTab) over a stub AppState:
 *  only findEntryByPath and the pane manager carry real behaviour here; the
 *  reader/history hooks are no-ops the move does not exercise. */
function moveTabActions(
  paneManager: ReturnType<typeof createPaneManager>,
  entries: ReadonlyMap<string, FSEntry>,
) {
  const state = {
    paneManager,
    findEntryByPath: (path: string, rootId: string) => entries.get(`${rootId}:${path}`) ?? null,
    roots: () => new Map(),
    transferReader: () => {},
    rekeyReader: () => {},
    carryEdit: () => {},
    pushNavHistory: () => {},
    moveNavHistory: () => {},
    withoutNavHistory: (run: () => unknown) => run(),
    rebindReader: () => {},
    autoRefresh: () => {},
    // MRK-126 per-tab undo history hooks: no-ops, the move here has no editor.
    flushEditorHistory: () => {},
    rekeyEditorHistory: () => {},
    transferEditorHistory: () => {},
  } as unknown as Parameters<typeof createTabActions>[0]["state"];
  return createTabActions({
    state,
    rootPaths: () => new Map(),
    syncWatcher: (() => {}) as never,
    loadTabContent: (async () => undefined) as never,
    loadFileContent: (async () => undefined) as never,
  });
}

describe("MRK-131 round 2 F1 — the snapshot is the origin pane + its ids", () => {
  it("the same file in both panes: Close All in the left lists and closes ONLY the left tab", async () => {
    const paneManager = setupPaneManager(2);
    const left = paneManager.panes()[0]!;
    const right = paneManager.panes()[1]!;
    // The SAME file in both panes — one id, two buffers (the reviewer's
    // pre-existing-duplicate variant). Close All runs in the LEFT pane.
    const notesEntry: FSEntry = { kind: "file", name: "notes.md", path: "notes.md" };
    const leftNotes = dirtyActiveTab(left, notesEntry);
    const leftGuide = cleanTab(left, roadmap);
    dirtyDormantTab(right, notesEntry);
    const rightNotesId = right.tabs.findTabByFile("notes.md", "/notes")!.id;
    expect(rightNotesId).toBe(leftNotes); // ids collide across panes by design
    const h = paneGestureHarness(paneManager, left, [leftNotes, leftGuide]);

    flush();
    const running = runPaneTabsCloseGesture(h.opts);
    await Promise.resolve();
    h.gate.resolve("deny"); // Discard
    await running;

    // The prompt listed ONLY the left tab — the right twin never entered it.
    expect(h.promptCalls).toHaveLength(1);
    expect(h.promptCalls[0]).toHaveLength(1);
    expect(h.promptCalls[0][0].content).toBe("edited notes.md");
    // Discard closed the left snapshot; the right twin stays, buffer intact.
    flush();
    expect(left.tabs.getTab(leftNotes)).toBeUndefined();
    flush();
    expect(left.tabs.getTab(leftGuide)).toBeUndefined();
    const twin = right.tabs.getTab(rightNotesId);
    expect(twin).toBeDefined();
    expect(twin!.editorContent).toBe("edited notes.md");
    expect(twin!.savedContent).toBe("on disk notes.md");
    expect(writeFileCalls).toEqual([]);
  });

  it("the same file opened in the other pane DURING the prompt stays open on Discard", async () => {
    const paneManager = setupPaneManager(2);
    const left = paneManager.panes()[0]!;
    const right = paneManager.panes()[1]!;
    const notesEntry: FSEntry = { kind: "file", name: "notes.md", path: "notes.md" };
    const leftNotes = dirtyActiveTab(left, notesEntry);
    const h = paneGestureHarness(paneManager, left, [leftNotes]);

    flush();
    const running = runPaneTabsCloseGesture(h.opts);
    await Promise.resolve();
    // The reviewer's dynamic variant: the user opens the same file in the
    // right pane while the prompt is up — same id, different buffer.
    const rightNotes = dirtyDormantTab(right, notesEntry);
    h.gate.resolve("deny");
    await running;

    expect(h.promptCalls).toHaveLength(1);
    expect(h.promptCalls[0]).toHaveLength(1);
    flush();
    expect(left.tabs.getTab(leftNotes)).toBeUndefined();
    const twin = right.tabs.getTab(rightNotes);
    expect(twin).toBeDefined();
    expect(twin!.editorContent).toBe("edited notes.md");
    expect(writeFileCalls).toEqual([]);
  });

  it("an id gone from the origin pane during the prompt is skipped — no crash, no re-prompt", async () => {
    const paneManager = setupPaneManager();
    const pane = paneManager.activePane();
    const dirty = dirtyActiveTab(pane, alpha);
    const clean = cleanTab(pane, beta);
    const h = paneGestureHarness(paneManager, pane, [dirty, clean]);

    flush();
    const running = runPaneTabsCloseGesture(h.opts);
    await Promise.resolve();
    // While the prompt is up, the clean snapshot tab closes by other means.
    pane.tabs.closeTabs([clean]);
    h.gate.resolve("deny");
    await running;

    expect(h.promptCalls).toHaveLength(1);
    flush();
    expect(pane.tabs.getTab(dirty)).toBeUndefined();
    flush();
    expect(pane.tabs.getTab(clean)).toBeUndefined();
    expect(h.failures).toEqual([]);
  });
});

describe("MRK-131 round 2 rule 2 — a layout change during the gesture closes nothing", () => {
  it("a split during the prompt plus moving the snapshot tab to the new pane closes nothing", async () => {
    const paneManager = setupPaneManager();
    const pane = paneManager.activePane();
    const dirty = dirtyActiveTab(pane, alpha);
    const outside = cleanTab(pane, beta);
    const entries = new Map([["/notes:alpha.md", alpha], ["/notes:beta.md", beta]]);
    const h = paneGestureHarness(paneManager, pane, [dirty, outside]);

    flush();
    const running = runPaneTabsCloseGesture(h.opts);
    await Promise.resolve();
    // The reviewer's F2 caminho normal: split, then move the snapshot tab
    // into the new pane through the production moveTab path.
    paneManager.splitFromActive();
    moveTabActions(paneManager, entries).moveTab(dirty, 0);
    h.gate.resolve("deny");
    await running;

    // Rule 2: the layout changed while the prompt was up — NOTHING closes.
    expect(paneManager.panes()).toHaveLength(2);
    const moved = paneManager.panes()[1]!.tabs.getTab(dirty);
    expect(moved).toBeDefined();
    // The move carried the live buffer; it is intact and still open.
    expect(moved!.editorContent).toBe("edited alpha.md");
    expect(paneManager.panes()[0]!.tabs.getTab(outside)).toBeDefined();
    expect(h.promptCalls).toHaveLength(1);
    expect(writeFileCalls).toEqual([]);
  });

  it("the source (right) pane collapses during the prompt: nothing closes, the merged buffers survive", async () => {
    const paneManager = setupPaneManager(2);
    const left = paneManager.panes()[0]!;
    const right = paneManager.panes()[1]!;
    const keptLeft = cleanTab(left, roadmap);
    const dirty = dirtyActiveTab(right, alpha);
    const keptRight = cleanTab(right, beta);
    const h = paneGestureHarness(paneManager, right, [dirty, keptRight]);

    flush();
    const running = runPaneTabsCloseGesture(h.opts);
    await Promise.resolve();
    // The collapse merges the right pane's tabs into the survivor and
    // discards the source — the layout changed mid-gesture (rule 2).
    paneManager.collapseRightPane();
    h.gate.resolve("deny");
    await running;

    expect(paneManager.panes()).toHaveLength(1);
    const survivor = paneManager.panes()[0]!;
    // Nothing closes; no buffer is lost — the merged dirty tab kept its
    // live content (mergeTabsInto carries it), still dirty.
    const mergedDirty = survivor.tabs.getTab(dirty);
    expect(mergedDirty).toBeDefined();
    expect(mergedDirty!.editorContent).toBe("edited alpha.md");
    expect(mergedDirty!.editorContent).not.toBe(mergedDirty!.savedContent);
    expect(survivor.tabs.getTab(keptRight)).toBeDefined();
    expect(survivor.tabs.getTab(keptLeft)).toBeDefined();
    expect(h.promptCalls).toHaveLength(1);
    expect(h.promptCalls[0].map((tab) => tab.fileName)).toEqual(["alpha.md"]);
  });

  it("the survivor (left) keeps the origin: the pane merged in changes the layout too — nothing closes", async () => {
    const paneManager = setupPaneManager(2);
    const left = paneManager.panes()[0]!;
    const right = paneManager.panes()[1]!;
    const dirty = dirtyActiveTab(left, alpha);
    const otherDirty = dirtyDormantTab(right, beta);
    const h = paneGestureHarness(paneManager, left, [dirty]);

    flush();
    const running = runPaneTabsCloseGesture(h.opts);
    await Promise.resolve();
    paneManager.collapseRightPane();
    h.gate.resolve("deny");
    await running;

    expect(paneManager.panes()).toHaveLength(1);
    const survivor = paneManager.panes()[0]!;
    // The origin's dirty tab stays (the layout changed): the active tab's
    // buffer lives in the pane's live signals — intact and still dirty.
    expect(survivor.tabs.activeTabId()).toBe(dirty);
    expect(survivor.editorContent()).toBe("edited alpha.md");
    expect(survivor.editorContent()).not.toBe(survivor.savedContent());
    const merged = survivor.tabs.getTab(otherDirty);
    expect(merged).toBeDefined();
    expect(merged!.editorContent).not.toBe(merged!.savedContent);
    expect(h.promptCalls).toHaveLength(1);
    expect(h.promptCalls[0].map((tab) => tab.fileName)).toEqual(["alpha.md"]);
  });

  it("a layout change during the Save and close write: the file is written, no tab closes", async () => {
    const paneManager = setupPaneManager();
    const pane = paneManager.activePane();
    const dirty = dirtyActiveTab(pane, alpha);
    const outside = cleanTab(pane, beta);
    const h = paneGestureHarness(paneManager, pane, [dirty, outside]);
    const write = Promise.withResolvers<void>();
    writeHook = () => write.promise;

    flush();
    const running = runPaneTabsCloseGesture(h.opts);
    await Promise.resolve();
    // The prompt is answered; the write starts and parks…
    h.gate.resolve("confirm");
    await Promise.resolve();
    await Promise.resolve();
    // …and while it is pending, the user splits the window.
    paneManager.splitFromActive();
    write.resolve();
    await running;

    // Rule 2 after the write: the files already written stay written…
    expect(writeFileCalls).toEqual([{ path: "/notes/alpha.md", content: "edited alpha.md" }]);
    // …and nothing more closes — not the written tab, not the outside one.
    flush();
    expect(pane.tabs.getTab(dirty)).toBeDefined();
    flush();
    expect(pane.tabs.getTab(outside)).toBeDefined();
    expect(paneManager.panes()).toHaveLength(2);
  });
});

describe("MRK-131 slice 2 F2 — twin detection spans every pane", () => {
  it("twins in two panes with different edits: Save and close writes NOTHING for the file, reports the conflict, both tabs stay open", async () => {
    const paneManager = setupPaneManager(2);
    const left = paneManager.panes()[0]!;
    const right = paneManager.panes()[1]!;
    // The reviewer's F2 probe: the SAME file in both panes, different unsaved
    // text. Save and close in the origin (left) must not write the origin
    // text over the other pane's buffer.
    const leftId = dirtyActiveTab(left, alpha); // "edited alpha.md"
    const rightId = right.tabs.openTab(alpha, "/notes", { background: true });
    right.tabs.updateTabContent(rightId, {
      editorContent: "other edit",
      savedContent: "on disk alpha.md",
    });
    const h = paneGestureHarness(paneManager, left, [leftId]);

    flush();
    const running = runPaneTabsCloseGesture(h.opts);
    await Promise.resolve();
    h.gate.resolve("confirm"); // Save and close
    await running;

    // The conflict: the file is not written at all…
    expect(writeFileCalls).toEqual([]);
    // …the conflict is reported through the failure path…
    expect(h.failures).toHaveLength(1);
    expect(h.failures[0].tab.fileName).toBe("alpha.md");
    expect(String(h.failures[0].error)).toContain("/notes/alpha.md");
    // …and both tabs stay open, buffers intact.
    flush();
    expect(left.tabs.getTab(leftId)).toBeDefined();
    flush();
    expect(left.editorContent()).toBe("edited alpha.md");
    flush();
    expect(right.tabs.getTab(rightId)).toBeDefined();
    flush();
    expect(right.tabs.getTab(rightId)!.editorContent).toBe("other edit");
    expect(h.promptCalls).toHaveLength(1);
  });

  it("equal twins in two panes still write once and close the origin tab", async () => {
    // The control: when both buffers agree, the all-pane twin check finds no
    // conflict — the origin gesture behaves as before (one write, origin
    // closes, the other pane's mark catches up).
    const paneManager = setupPaneManager(2);
    const left = paneManager.panes()[0]!;
    const right = paneManager.panes()[1]!;
    const leftId = dirtyActiveTab(left, alpha);
    const rightId = right.tabs.openTab(alpha, "/notes", { background: true });
    right.tabs.updateTabContent(rightId, {
      editorContent: "edited alpha.md",
      savedContent: "on disk alpha.md",
    });
    const h = paneGestureHarness(paneManager, left, [leftId]);

    flush();
    const running = runPaneTabsCloseGesture(h.opts);
    await Promise.resolve();
    h.gate.resolve("confirm");
    await running;

    expect(writeFileCalls).toEqual([{ path: "/notes/alpha.md", content: "edited alpha.md" }]);
    expect(h.failures).toEqual([]);
    flush();
    expect(left.tabs.getTab(leftId)).toBeUndefined();
    // The other pane's twin got its saved mark from the same write.
    flush();
    expect(right.tabs.getTab(rightId)!.savedContent).toBe("edited alpha.md");
  });
});

describe("MRK-131 round 1 F2 — Excalidraw scene content counts as unsaved", () => {
  const sceneEntry: FSEntry = {
    kind: "file",
    name: "Untitled-1.excalidraw",
    path: "scratch://Untitled-1.excalidraw",
  };

  /** A scene-only scratch: the record stays clean (the buffer is empty) and
   *  the drawn content lives only in the host's scene map. */
  function openSceneScratch(pane: PaneStore, scenes: Map<string, number>) {
    const id = pane.tabs.openTab(sceneEntry, SCRATCH_ROOT_ID);
    pane.setSelectedFile(sceneEntry);
    pane.setSelectedRootId(SCRATCH_ROOT_ID);
    pane.setEditorContent("");
    pane.setSavedContent("");
    scenes.set(sceneEntry.path, 5);
    return id;
  }

  const sceneOpts = (scenes: Map<string, number>) => ({
    scenes,
    extraUnsaved: (tab: TabState) => (scenes.get(tab.filePath) ?? 0) > 0,
  });

  it("a scene-only scratch alone triggers the prompt, is listed, and Discard drops its scene", async () => {
    const paneManager = setupPaneManager();
    const pane = paneManager.activePane();
    const scenes = new Map<string, number>();
    const id = openSceneScratch(pane, scenes);
    const h = paneGestureHarness(paneManager, pane, [id], sceneOpts(scenes));

    flush();
    const running = runPaneTabsCloseGesture(h.opts);
    await Promise.resolve();
    h.gate.resolve("deny");
    await running;

    // The prompt fired for a tab whose record looks clean.
    expect(h.promptCalls).toHaveLength(1);
    expect(h.promptCalls[0]).toEqual([{
      rootId: SCRATCH_ROOT_ID,
      rootName: SCRATCH_ROOT_ID,
      filePath: "scratch://Untitled-1.excalidraw",
      fileName: "Untitled-1.excalidraw",
      path: "",
      content: "",
    }]);
    flush();
    expect(pane.tabs.getTab(id)).toBeUndefined();
    // The host got told to drop the scene (as the single Close does).
    expect(h.scratchClosed.map((tab) => tab.id)).toEqual([id]);
    expect(writeFileCalls).toEqual([]);
  });

  it("Discard with a scene and a dirty note closes both — both were listed", async () => {
    const paneManager = setupPaneManager();
    const pane = paneManager.activePane();
    const scenes = new Map<string, number>();
    const dirty = dirtyActiveTab(pane, alpha);
    const scratch = openSceneScratch(pane, scenes);
    const h = paneGestureHarness(paneManager, pane, [dirty, scratch], sceneOpts(scenes));

    flush();
    const running = runPaneTabsCloseGesture(h.opts);
    await Promise.resolve();
    h.gate.resolve("deny");
    await running;

    // The unlisted-scene defect: the note was listed and the scene was not.
    expect(h.promptCalls).toHaveLength(1);
    expect(h.promptCalls[0].map((tab) => tab.fileName)).toEqual(["alpha.md", "Untitled-1.excalidraw"]);
    flush();
    expect(pane.tabs.getTab(dirty)).toBeUndefined();
    flush();
    expect(pane.tabs.getTab(scratch)).toBeUndefined();
    expect(h.scratchClosed.map((tab) => tab.id)).toEqual([scratch]);
    expect(writeFileCalls).toEqual([]);
  });

  it("Save and close writes the note, closes it, and leaves the scene scratch open", async () => {
    const paneManager = setupPaneManager();
    const pane = paneManager.activePane();
    const scenes = new Map<string, number>();
    const dirty = dirtyActiveTab(pane, alpha);
    const scratch = openSceneScratch(pane, scenes);
    const h = paneGestureHarness(paneManager, pane, [dirty, scratch], sceneOpts(scenes));

    flush();
    const running = runPaneTabsCloseGesture(h.opts);
    await Promise.resolve();
    h.gate.resolve("confirm");
    await running;

    // The note reached the disk and closed; the scratch has no destination:
    // it stays open with its scene, and nothing was written for it.
    expect(writeFileCalls).toEqual([{ path: "/notes/alpha.md", content: "edited alpha.md" }]);
    flush();
    expect(pane.tabs.getTab(dirty)).toBeUndefined();
    flush();
    expect(pane.tabs.getTab(scratch)).toBeDefined();
    expect(h.scratchClosed).toEqual([]);
    expect(scenes.get(sceneEntry.path)).toBe(5);
  });
});

describe("MRK-131 round 1 F3 / MRK-208 — Close All feeds the reopen list", () => {
  it("after a clean Close All, reopen-closed-tab brings the tabs back one per press, last first", async () => {
    const paneManager = setupPaneManager();
    const pane = paneManager.activePane();
    const a = cleanTab(pane, alpha);
    const b = cleanTab(pane, beta);
    const h = paneGestureHarness(paneManager, pane, [a, b]);

    flush();
    await runPaneTabsCloseGesture(h.opts);

    expect(h.promptCalls).toEqual([]);
    expect(pane.tabs.tabs()).toHaveLength(0);
    expect(pane.tabs.reopenClosedTab()?.id).toBe(b);
    expect(pane.tabs.reopenClosedTab()?.id).toBe(a);
    expect(pane.tabs.reopenClosedTab()).toBeUndefined();
  });

  it.each([["deny", "on disk"], ["confirm", "edited"]] as const)("after %s, the closed tab opens again with the text %s of its file (MRK-165)", async (answer, text) => {
    const paneManager = setupPaneManager();
    const pane = paneManager.activePane();
    const edited = dirtyActiveTab(pane, alpha);
    const h = paneGestureHarness(paneManager, pane, [edited]);

    flush();
    const running = runPaneTabsCloseGesture(h.opts);
    await Promise.resolve();
    h.gate.resolve(answer);
    await running;

    flush();
    expect(pane.tabs.getTab(edited)).toBeUndefined();
    expect(pane.tabs.reopenClosedTab()?.editorContent).toBe(`${text} ${alpha.name}`);
  });

  it("Close Others matches the baseline: the closed tab reopens", async () => {
    // The baseline: the store's own closeOtherTabs pushes the closed tab.
    const baselineManager = setupPaneManager();
    const baselinePane = baselineManager.activePane();
    const baselineAnchor = cleanTab(baselinePane, alpha);
    const baselineClosed = cleanTab(baselinePane, beta);
    baselinePane.tabs.closeOtherTabs(baselineAnchor);
    const baselineReopened = baselinePane.tabs.reopenClosedTab();
    expect(baselineReopened?.id).toBe(baselineClosed);

    // The gesture (Close Others / Close to the Right): the same store call.
    const paneManager = setupPaneManager();
    const pane = paneManager.activePane();
    const anchor = cleanTab(pane, alpha);
    const closed = cleanTab(pane, beta);
    const h = paneGestureHarness(paneManager, pane, [closed]);

    flush();
    await runPaneTabsCloseGesture(h.opts);

    expect(pane.tabs.tabs().map((tab) => tab.id)).toEqual([anchor]);
    const reopened = pane.tabs.reopenClosedTab();
    expect(reopened?.id).toBe(closed);
    expect(reopened?.fileName).toBe(baselineReopened?.fileName);
    expect(reopened?.needsLoad).toBe(baselineReopened?.needsLoad);
  });

  it("Close All of 25 tabs: all come back, pressed once for each, from the last to the first", async () => {
    const paneManager = setupPaneManager();
    const pane = paneManager.activePane();
    const ids: string[] = [];
    for (let i = 0; i < 25; i++) {
      ids.push(cleanTab(pane, { kind: "file", name: `f${i}.md`, path: `f${i}.md` }));
    }
    const h = paneGestureHarness(paneManager, pane, ids);

    flush();
    await runPaneTabsCloseGesture(h.opts);

    expect(pane.tabs.tabs()).toHaveLength(0);
    for (const expected of [...ids].reverse()) {
      expect(pane.tabs.reopenClosedTab()?.id).toBe(expected);
    }
    expect(pane.tabs.reopenClosedTab()).toBeUndefined();
  });

  it("drafts come back with their text, also the one that was discarded, as after Close Others", async () => {
    const paneManager = setupPaneManager();
    const pane = paneManager.activePane();
    const file = cleanTab(pane, alpha);
    const draft = pane.tabs.openTab(scratchEntry, SCRATCH_ROOT_ID, { background: true });
    pane.tabs.updateTabContent(draft, { editorContent: "a draft", savedContent: "" });
    const empty = pane.tabs.openTab({ name: "New Tab", kind: "file", path: "" }, "", { background: true });
    flush();
    const h = paneGestureHarness(paneManager, pane, [file, draft, empty]);

    const running = runPaneTabsCloseGesture(h.opts);
    await Promise.resolve();
    h.gate.resolve("deny");
    await running;
    flush();

    expect(pane.tabs.reopenClosedTab()).toMatchObject({ id: draft, editorContent: "a draft" });
    expect(pane.tabs.reopenClosedTab()?.id).toBe(file);
    expect(pane.tabs.reopenClosedTab()).toBeUndefined();
  });
});

describe("MRK-131 round 1 F4 — the prompt lists every tab, duplicates labelled", () => {
  const unsaved = (over: Partial<UnsavedTab> = {}): UnsavedTab => ({
    rootId: "/work/notes",
    rootName: "notes",
    filePath: "notes.md",
    fileName: "notes.md",
    path: "/work/notes/notes.md",
    content: "",
    ...over,
  });

  it("lists two same-named files in different folders with different labels", () => {
    const tabs = [
      unsaved({ rootId: "/work/notes", rootName: "notes", filePath: "docs/notes.md", path: "/work/notes/docs/notes.md" }),
      unsaved({ rootId: "/work/other", rootName: "other", filePath: "docs/notes.md", path: "/work/other/docs/notes.md" }),
    ];
    // Same parent under different roots: the destination separates them.
    expect(formatUnsavedTabList(tabs)).toBe(
      "notes.md — /work/notes/docs/notes.md, notes.md — /work/other/docs/notes.md",
    );
  });

  it("separates same-named files by parent folder", () => {
    const tabs = [
      unsaved({ filePath: "docs/notes.md", path: "/work/notes/docs/notes.md" }),
      unsaved({ filePath: "archive/notes.md", path: "/work/notes/archive/notes.md" }),
    ];
    expect(formatUnsavedTabList(tabs)).toBe("notes.md — docs, notes.md — archive");
  });

  it("falls back to the root name for a root-level file", () => {
    const tabs = [
      unsaved(),
      unsaved({ filePath: "docs/notes.md", path: "/work/notes/docs/notes.md" }),
    ];
    expect(formatUnsavedTabList(tabs)).toBe("notes.md — notes, notes.md — docs");
  });

  it("lists twins of one file once and keeps a unique name bare", () => {
    const tabs = [
      unsaved({ filePath: "guide.adoc", fileName: "guide.adoc", path: "/work/notes/guide.adoc" }),
      unsaved(),
      unsaved(), // the twin: same root+path, the same write — one entry
    ];
    expect(formatUnsavedTabList(tabs)).toBe("guide.adoc, notes.md");
  });

  it("the real gesture prompts for BOTH same-named dirty files", async () => {
    const paneManager = setupPaneManager();
    const pane = paneManager.activePane();
    const notesEntry: FSEntry = { kind: "file", name: "notes.md", path: "docs/notes.md" };
    const first = dirtyActiveTab(pane, notesEntry, "/work/notes");
    const second = dirtyDormantTab(pane, notesEntry, "/work/other");
    const h = paneGestureHarness(paneManager, pane, [first, second]);

    flush();
    const running = runPaneTabsCloseGesture(h.opts);
    await Promise.resolve();
    h.gate.resolve("cancel");
    await running;

    // One entry per tab id — the dedupe-by-name defect collapsed these two.
    expect(h.promptCalls).toHaveLength(1);
    expect(h.promptCalls[0]).toHaveLength(2);
    const list = formatUnsavedTabList(h.promptCalls[0]);
    expect(list).toContain("/work/notes/docs/notes.md");
    expect(list).toContain("/work/other/docs/notes.md");
    flush();
    expect(pane.tabs.getTab(first)).toBeDefined();
    flush();
    expect(pane.tabs.getTab(second)).toBeDefined();
  });
});

// ── MRK-134 — the single "Close Tab" of one tab ───────────────────────────
// handleCloseTab (app.tsx ~3421, reached by the tab's X, Ctrl+W and the
// native menu) routes a FILE tab through runUnsavedTabsClose(pane, [tabId],
// true) — the bulk close's wiring with the ONE-tab snapshot. These tests
// drive that shape through the REAL host gesture (runPaneTabsCloseGesture,
// the same wiring the round-2 suites above use, host seams injected): a
// clean tab closes at once with no prompt, a dirty one gets the MRK-131
// three-option prompt (the dialog itself is shared and proven in the e2e),
// and a layout change during the prompt closes nothing. A SCRATCH tab keeps
// its own save-as prompt and gains the post-prompt liveness check
// capturedPaneStillHoldsTab (below).

describe("MRK-134 — the single Close Tab of one file tab (one-id gesture)", () => {
  it("a dirty tab is prompted once with its identity and buffer; Save and close writes the file then closes the tab", async () => {
    const paneManager = setupPaneManager();
    const pane = paneManager.activePane();
    const dirty = dirtyActiveTab(pane, alpha);
    const h = paneGestureHarness(paneManager, pane, [dirty]);

    flush();
    const running = runPaneTabsCloseGesture(h.opts);
    await Promise.resolve();
    h.gate.resolve("confirm"); // Save and close
    await running;

    expect(h.promptCalls).toHaveLength(1);
    expect(h.promptCalls[0]).toEqual([{
      rootId: "/notes",
      rootName: "notes",
      filePath: "alpha.md",
      fileName: "alpha.md",
      path: "/notes/alpha.md",
      content: "edited alpha.md",
    }]);
    // The write precedes the close, and the closed tab's file holds the buffer.
    expect(writeFileCalls).toEqual([{ path: "/notes/alpha.md", content: "edited alpha.md" }]);
    flush();
    expect(pane.tabs.getTab(dirty)).toBeUndefined();
  });

  it("Discard closes the tab without writing", async () => {
    const paneManager = setupPaneManager();
    const pane = paneManager.activePane();
    const dirty = dirtyActiveTab(pane, alpha);
    const h = paneGestureHarness(paneManager, pane, [dirty]);

    flush();
    const running = runPaneTabsCloseGesture(h.opts);
    await Promise.resolve();
    h.gate.resolve("deny"); // Discard
    await running;

    expect(h.promptCalls).toHaveLength(1);
    expect(writeFileCalls).toEqual([]);
    flush();
    expect(pane.tabs.getTab(dirty)).toBeUndefined();
  });

  it("Cancel keeps the tab — nothing written, nothing closed", async () => {
    const paneManager = setupPaneManager();
    const pane = paneManager.activePane();
    const dirty = dirtyActiveTab(pane, alpha);
    const h = paneGestureHarness(paneManager, pane, [dirty]);

    flush();
    const running = runPaneTabsCloseGesture(h.opts);
    await Promise.resolve();
    h.gate.resolve("cancel");
    await running;

    expect(h.promptCalls).toHaveLength(1);
    expect(writeFileCalls).toEqual([]);
    flush();
    expect(pane.tabs.getTab(dirty)).toBeDefined();
    flush();
    expect(pane.editorContent()).toBe("edited alpha.md");
  });

  it("a clean tab closes at once with no prompt — as today", async () => {
    const paneManager = setupPaneManager();
    const pane = paneManager.activePane();
    const clean = cleanTab(pane, alpha);
    const h = paneGestureHarness(paneManager, pane, [clean]);

    flush();
    await runPaneTabsCloseGesture(h.opts);

    expect(h.promptCalls).toEqual([]);
    expect(writeFileCalls).toEqual([]);
    flush();
    expect(pane.tabs.getTab(clean)).toBeUndefined();
  });

  it("a layout change during the prompt (a split, the origin still holding the tab) closes nothing", async () => {
    const paneManager = setupPaneManager();
    const pane = paneManager.activePane();
    const dirty = dirtyActiveTab(pane, alpha);
    const h = paneGestureHarness(paneManager, pane, [dirty]);

    flush();
    const running = runPaneTabsCloseGesture(h.opts);
    await Promise.resolve();
    // A split changes the pane list while the prompt is up — the gesture's
    // layout baseline no longer matches (rule 2): nothing may close, EVEN
    // THOUGH the origin pane still holds the tab (this is the layout-check
    // discriminator: without the check the discard below would close it).
    paneManager.splitFromActive();
    h.gate.resolve("deny"); // Discard — would close the tab in the origin
    await running;

    expect(paneManager.panes()).toHaveLength(2);
    flush();
    expect(pane.tabs.getTab(dirty)).toBeDefined(); // nothing closed
    flush();
    expect(pane.editorContent()).toBe("edited alpha.md");
    flush();
    expect(pane.editorContent()).not.toBe(pane.savedContent());
    expect(h.promptCalls).toHaveLength(1);
    expect(writeFileCalls).toEqual([]);
  });

  it("a layout change during the prompt (the pane collapsed into the survivor) closes nothing", async () => {
    const paneManager = setupPaneManager(2);
    const left = paneManager.panes()[0]!;
    const right = paneManager.panes()[1]!;
    const dirty = dirtyActiveTab(right, alpha);
    const h = paneGestureHarness(paneManager, right, [dirty]);

    flush();
    const running = runPaneTabsCloseGesture(h.opts);
    await Promise.resolve();
    // The origin pane merges into the survivor while the prompt is up —
    // the stale-pane class MRK-134 point 2 (MRK-131 F1's class, single tab).
    paneManager.collapseRightPane();
    h.gate.resolve("deny"); // Discard — would close the stale pane's tab
    await running;

    // Nothing closes: the merged tab survives in the survivor, still dirty.
    expect(paneManager.panes()).toHaveLength(1);
    const survivor = paneManager.panes()[0]!;
    const merged = survivor.tabs.getTab(dirty);
    expect(merged).toBeDefined();
    expect(merged!.editorContent).toBe("edited alpha.md");
    expect(merged!.editorContent).not.toBe(merged!.savedContent);
    expect(h.promptCalls).toHaveLength(1);
    expect(writeFileCalls).toEqual([]);
  });
});

describe("MRK-134 — capturedPaneStillHoldsTab (the scratch post-prompt guard)", () => {
  it("the captured pane in the live list holding the tab for the same file → true", () => {
    const paneManager = setupPaneManager();
    const pane = paneManager.activePane();
    const id = pane.tabs.openTab(alpha, "/notes");
    flush();

    expect(capturedPaneStillHoldsTab(paneManager.panes(), pane, id, "alpha.md")).toBe(true);
  });

  it("the captured pane gone from the live list → false, even when the survivor holds the merged tab", () => {
    const paneManager = setupPaneManager(2);
    const right = paneManager.panes()[1]!;
    const id = dirtyActiveTab(right, alpha);
    paneManager.collapseRightPane(); // merges right's tabs into the survivor
    flush();
    expect(paneManager.panes()).toHaveLength(1);
    expect(paneManager.panes()[0]!.tabs.getTab(id)).toBeDefined(); // the survivor holds it…
    // …but the CAPTURED pane is gone: the single-close host must not close.
    expect(capturedPaneStillHoldsTab(paneManager.panes(), right, id, "alpha.md")).toBe(false);
  });

  it("the pane in the list but the tab closed meanwhile → false", () => {
    const paneManager = setupPaneManager();
    const pane = paneManager.activePane();
    const id = pane.tabs.openTab(alpha, "/notes");
    pane.tabs.closeTabs([id]);
    flush();

    expect(capturedPaneStillHoldsTab(paneManager.panes(), pane, id, "alpha.md")).toBe(false);
  });

  it("the tab id now another file → false (ids are unique only within a pane)", () => {
    const tabAt = (filePath: string) =>
      ({ filePath } as unknown as TabState);
    const stubPane = (tab: TabState | undefined) =>
      ({ tabs: { getTab: () => tab } } as unknown as PaneStore);
    const pane = stubPane(tabAt("beta.md"));

    expect(capturedPaneStillHoldsTab([pane], pane, "t", "alpha.md")).toBe(false);
    // The control: the same pane and id holding alpha.md → true.
    const alphaPane = stubPane(tabAt("alpha.md"));
    expect(capturedPaneStillHoldsTab([alphaPane], alphaPane, "t", "alpha.md")).toBe(true);
    // And a pane outside the live list never passes, tab and path matching.
    expect(capturedPaneStillHoldsTab([], alphaPane, "t", "alpha.md")).toBe(false);
  });
});

describe("MRK-150 — quitting asks about a draft in any pane", () => {
  const draftEntry = (name: string): FSEntry => ({ kind: "file", name, path: `scratch://${name}` });

  /** Opens a draft as the pane's active tab, as app.tsx handleNewScratch
   *  does: the text lives in the pane's live buffer, the record stays empty. */
  function openDraft(pane: PaneStore, name: string, liveText: string) {
    const entry = draftEntry(name);
    pane.tabs.snapshotActiveTab();
    const id = pane.tabs.openTab(entry, SCRATCH_ROOT_ID);
    pane.setSelectedFile(entry);
    pane.setSelectedRootId(SCRATCH_ROOT_ID);
    pane.setEditorContent(liveText);
    pane.setSavedContent("");
    flush();
    return id;
  }

  /** Opens a saved file as the pane's active tab, leaving the previous tab's
   *  text in its record. */
  function openSaved(pane: PaneStore, entry: FSEntry) {
    pane.tabs.snapshotActiveTab();
    const id = pane.tabs.openTab(entry, "/notes");
    pane.setSelectedFile(entry);
    pane.setSelectedRootId("/notes");
    pane.setEditorContent(`on disk ${entry.name}`);
    pane.setSavedContent(`on disk ${entry.name}`);
    flush();
    return id;
  }

  /** What the close request asks. `drawn` holds the paths of the Excalidraw
   *  drafts with a drawing. */
  const quitAsks = (
    paneManager: ReturnType<typeof createPaneManager>,
    drawn: ReadonlySet<string> = new Set(),
  ) =>
    anyPaneHoldsDraft(paneManager.panes(), (pane, tab) =>
      scratchHasContent(pane, tab, (scene) => drawn.has(scene.filePath)),
    );

  it("asks for a draft in the inactive pane while a saved file is active in the other", () => {
    const paneManager = setupPaneManager(2);
    const [left, right] = paneManager.panes();
    openSaved(left!, alpha);
    openDraft(right!, "Untitled-1.md", "only in pane 2");
    expect(paneManager.activePaneIndex()).toBe(0);

    expect(quitAsks(paneManager)).toBe(true);
    // Asking reads only: the draft is intact.
    expect(right!.editorContent()).toBe("only in pane 2");
  });

  it("asks for a draft in the active pane, in either position", () => {
    for (const index of [0, 1]) {
      localStorage.clear();
      const paneManager = setupPaneManager(2);
      openSaved(paneManager.panes()[1 - index]!, alpha);
      openDraft(paneManager.panes()[index]!, "Untitled-1.md", "a draft");
      paneManager.setActivePane(index);

      expect(quitAsks(paneManager)).toBe(true);
    }
  });

  it("asks for a draft behind another tab of the inactive pane (its text is in the record)", () => {
    const paneManager = setupPaneManager(2);
    const [left, right] = paneManager.panes();
    openSaved(left!, alpha);
    const draft = openDraft(right!, "Untitled-1.md", "left behind");
    openSaved(right!, beta);
    expect(right!.tabs.activeTabId()).not.toBe(draft);
    expect(right!.tabs.getTab(draft)!.editorContent).toBe("left behind");

    expect(quitAsks(paneManager)).toBe(true);
  });

  it("two panes hold a draft with the same tab id: each content is read in its own pane", () => {
    const paneManager = setupPaneManager(2);
    const [left, right] = paneManager.panes();
    const leftId = openDraft(left!, "Untitled-1.md", "");
    const rightId = openDraft(right!, "Untitled-1.md", "only in pane 2");
    expect(rightId).toBe(leftId);
    expect(paneManager.activePaneIndex()).toBe(0);

    expect(quitAsks(paneManager)).toBe(true);
    // The reader tells the twins apart, whichever pane is active.
    const reads = () =>
      [left!, right!].map((pane) => scratchHasContent(pane, pane.tabs.getTab(leftId)!, () => false));
    expect(reads()).toEqual([false, true]);
    paneManager.setActivePane(1);
    expect(reads()).toEqual([false, true]);
  });

  it("asks for an Excalidraw draft with a drawing in the inactive pane", () => {
    const paneManager = setupPaneManager(2);
    const [left, right] = paneManager.panes();
    openSaved(left!, alpha);
    openDraft(right!, "Untitled-1.excalidraw", "");

    expect(quitAsks(paneManager, new Set(["scratch://Untitled-1.excalidraw"]))).toBe(true);
    // Another draft's drawing is not this one's: an empty scene does not ask.
    expect(quitAsks(paneManager, new Set(["scratch://Untitled-2.excalidraw"]))).toBe(false);
  });

  it("does not ask for empty drafts, drafts with only spaces, or saved files", () => {
    const paneManager = setupPaneManager(2);
    const [left, right] = paneManager.panes();
    expect(quitAsks(paneManager)).toBe(false); // no tab at all
    openSaved(left!, alpha);
    openSaved(right!, beta);
    expect(quitAsks(paneManager)).toBe(false);
    openDraft(left!, "Untitled-1.md", "");
    openDraft(right!, "Untitled-2.md", " \n\t ");
    expect(quitAsks(paneManager)).toBe(false);
    openSaved(right!, beta); // the spaces are now in the record
    expect(quitAsks(paneManager)).toBe(false);
  });
});

// MRK-172: a tab whose folder already closed keeps its text; "Save and
// close" writes it through the closed root's place, and a failed write
// keeps the tab open and reports the failure.
describe("Save and close of a tab whose folder is closed (MRK-172)", () => {
  function closedRootGesture(paneManager: ReturnType<typeof createPaneManager>, choices: Array<"confirm" | "deny" | "cancel">) {
    const pane = paneManager.panes()[0]!;
    const tabId = dirtyActiveTab(pane, alpha, "/closed");
    const harness = tabGestureHarness(paneManager, [tabId], choices);
    // The folder is closed, but its place is still known (folder.ts
    // rootPathOf answers from closedRoots): the scan and the write use it.
    harness.gesture.rootPathOf = (tab) => (tab.rootId === "/closed" ? "/closed" : undefined);
    return { ...harness, pane, tabId };
  }

  it("Save and close writes the text and closes the tab", async () => {
    const paneManager = setupPaneManager();
    const { gesture, pane, tabId } = closedRootGesture(paneManager, ["confirm"]);
    onDisk = () => "on disk alpha.md";
    flush();
    await runUnsavedCloseGesture(gesture);
    expect(writeFileCalls).toEqual([{ path: "/closed/alpha.md", content: "edited alpha.md" }]);
    flush();
    expect(pane.tabs.getTab(tabId)).toBeUndefined();
  });

  it("a failed write keeps the tab open and reports the failure", async () => {
    const paneManager = setupPaneManager();
    const { gesture, pane, tabId, failures } = closedRootGesture(paneManager, ["confirm"]);
    onDisk = () => "on disk alpha.md";
    failWrite = true;
    flush();
    await runUnsavedCloseGesture(gesture);
    flush();
    expect(pane.tabs.getTab(tabId)).toBeDefined();
    expect(failures).toHaveLength(1);
    expect(failures[0]!.tab.fileName).toBe("alpha.md");
  });

  it("when somebody else wrote meanwhile, nothing is written over their text and the failure is reported", async () => {
    const paneManager = setupPaneManager();
    const { gesture, pane, tabId, failures } = closedRootGesture(paneManager, ["confirm"]);
    onDisk = () => "of somebody else";
    flush();
    await runUnsavedCloseGesture(gesture);
    expect(writeFileCalls).toEqual([]);
    flush();
    expect(pane.tabs.getTab(tabId)).toBeDefined();
    expect(failures).toHaveLength(1);
    expect(failures[0]!.tab.fileName).toBe("alpha.md");
  });
});

// MRK-314 part 1: a drawing with no tab belongs to the nearest open folder
// of its file. Closing a folder above it does not ask when the nearer
// folder stays open; closing the nearer one (or both) does.
describe("a drawing with no tab in nested open folders (MRK-314)", () => {
  const SCENE = '{"type":"excalidraw","elements":[{"id":"box"}]}';

  function workspaceGesture(closing: readonly string[]) {
    const open = new Map([["/workspace", "/workspace"], ["/workspace/sub", "/workspace/sub"]]);
    const wanted = new Set(closing);
    const gesture: UnsavedCloseScanDeps = {
      panes: () => [],
      scanPanes: () => [],
      inSnapshot: (tab) => wanted.has(tab.rootId),
      rootPathOf: (tab) => open.get(tab.rootId),
      rootNameOf: (rootId) => rootId.split("/").filter(Boolean).pop() ?? rootId,
      listDestinationless: false,
      reportSaveFailure: () => {},
      closeSnapshot: () => {},
      disk,
    };
    return gesture;
  }

  function draw(path: string) {
    const file = drawingFiles.open(path, () => {});
    file.change(SCENE);
    return () => drawingFiles.replaced(path);
  }

  it("does not ask when only the folder above the nearest open folder closes", () => {
    const cleanup = draw("/workspace/sub/drawing.excalidraw");
    try {
      expect(scanUnsavedTabs(workspaceGesture(["/workspace"]))).toEqual([]);
    } finally {
      cleanup();
    }
  });

  it("asks under the nearest folder when that folder closes", () => {
    const cleanup = draw("/workspace/sub/drawing.excalidraw");
    try {
      expect(scanUnsavedTabs(workspaceGesture(["/workspace/sub"]))).toEqual([{
        rootId: "/workspace/sub", rootName: "sub", filePath: "drawing.excalidraw",
        fileName: "drawing.excalidraw", path: "/workspace/sub/drawing.excalidraw", content: "",
      }]);
    } finally {
      cleanup();
    }
  });

  it("asks under the nearest folder when both close", () => {
    const cleanup = draw("/workspace/sub/drawing.excalidraw");
    try {
      expect(scanUnsavedTabs(workspaceGesture(["/workspace", "/workspace/sub"]))).toEqual([{
        rootId: "/workspace/sub", rootName: "sub", filePath: "drawing.excalidraw",
        fileName: "drawing.excalidraw", path: "/workspace/sub/drawing.excalidraw", content: "",
      }]);
    } finally {
      cleanup();
    }
  });

  it("does not ask for a drawing of the outer folder when only the inner one closes (control)", () => {
    const cleanup = draw("/workspace/drawing.excalidraw");
    try {
      expect(scanUnsavedTabs(workspaceGesture(["/workspace/sub"]))).toEqual([]);
    } finally {
      cleanup();
    }
  });
});
