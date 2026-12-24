// Every way out of the app goes through here (MRK-160): the window's close
// button, "Quit" in the tray and in the native menu, and the restart of an
// update. Each one asks before it drops a draft and writes the last change.

import type { TabState } from "@markdraw/core/tabs.ts";
import type { PaneStore } from "@markdraw/ui/composables/create-pane-store.ts";
import { quitAfterSavingDrawings } from "../components/drawing-files.ts";
import {
  anyPaneHoldsDraft,
  fileKey,
  scanUnsavedTabs,
  writeUnsavedTabs,
  type UnsavedCloseGesture,
  type UnsavedTab,
} from "./close-unsaved-tabs.ts";

/** Same limit as the drawings, which are written at the same time. */
const TEXT_LIMIT_MS = 2_000;

export interface QuitDeps {
  panes: () => readonly PaneStore[];
  activePane: () => PaneStore;
  /** Whether a scratch tab of `pane` holds content worth keeping. */
  scratchHasContent: (pane: PaneStore, tab: TabState) => boolean;
  rootPathOf: (rootId: string) => string | undefined;
  /** Writes the document of the active pane, as the autosave does. */
  saveActive: () => Promise<void>;
  /** The question about the drafts; true when the person accepts losing them. */
  ask: () => Promise<boolean>;
  /** Another dialog is open: a new one would replace it unanswered. */
  isDialogOpen: () => boolean;
  showWindow: () => Promise<void>;
  /** The update is being installed: the app restarts by itself. */
  isInstalling: () => boolean;
  exit: (code: number) => Promise<void>;
}

/** Writes the text that is not on disk yet, of every tab of every pane. The
 *  autosave covers only the active pane, one second after the last key, and
 *  forgets a tab or pane left before that. */
async function saveText(deps: QuitDeps): Promise<void> {
  const active = deps.activePane();
  const activeTab = active.tabs.getActiveTab();
  const activeDirty = active.editorContent() !== active.savedContent();
  const gestureOf = (pane: PaneStore): UnsavedCloseGesture => ({
    panes: () => [pane],
    scanPanes: () => [pane],
    inSnapshot: (tab) => {
      if (!tab.filePath) return false;
      // The active document is written by `saveActive`, and wins over a copy
      // of the same file in another tab.
      if (activeDirty && tab.rootId === activeTab?.rootId && tab.filePath === activeTab.filePath) return false;
      // A pane in transition: its buffer may belong to another file.
      return tab.id !== pane.tabs.activeTabId() || pane.selectedFile()?.path === tab.filePath;
    },
    rootPathOf: (tab) => deps.rootPathOf(tab.rootId),
    rootNameOf: (rootId) => rootId,
    listDestinationless: false,
    confirm: async () => "cancel",
    reportSaveFailure: () => {},
    closeSnapshot: () => {},
  });
  const files = new Map<string, { pane: PaneStore; tab: UnsavedTab; conflict: boolean }>();
  for (const pane of deps.panes()) {
    for (const tab of scanUnsavedTabs(gestureOf(pane))) {
      const key = fileKey(tab.rootId, tab.filePath);
      const known = files.get(key);
      if (!known) files.set(key, { pane, tab, conflict: false });
      else if (known.tab.content !== tab.content) known.conflict = true;
    }
  }
  await Promise.all([
    deps.saveActive(),
    ...[...files.values()].map(async ({ pane, tab, conflict }) => {
      // Two texts for one file: neither is known to be the right one.
      const failures = conflict
        ? [{ error: "open tabs have different texts" }]
        : await writeUnsavedTabs(gestureOf(pane), [tab], new Map());
      for (const { error } of failures) console.error(`Failed to save ${tab.path} before leaving:`, error);
    }),
  ]);
}

export function createQuit(deps: QuitDeps) {
  let leaving = false;

  /** Runs `then` once the last changes are on disk, or after two seconds. */
  async function afterSaving(then: (code: number) => Promise<void>): Promise<void> {
    const text = Promise.race([
      saveText(deps).catch((error: unknown) => console.error("Failed to save before leaving:", error)),
      new Promise<void>((resolve) => setTimeout(resolve, TEXT_LIMIT_MS)),
    ]);
    await quitAfterSavingDrawings(async (code) => {
      await text;
      await then(code);
    });
  }

  /** True when no draft would be lost, or the person accepts it. The window is
   *  shown first, also when the question is already open: it must be seen. */
  async function mayDropDrafts(): Promise<boolean> {
    if (!anyPaneHoldsDraft(deps.panes(), deps.scratchHasContent)) return true;
    await deps.showWindow().catch((error: unknown) => console.warn("Failed to show the window:", error));
    if (deps.isDialogOpen()) return false;
    return deps.ask();
  }

  async function quit(): Promise<void> {
    if (leaving || deps.isInstalling()) return;
    if (!(await mayDropDrafts())) return;
    // The install may have started while the question was open.
    if (deps.isInstalling()) return;
    leaving = true;
    try {
      await afterSaving(deps.exit);
    } finally {
      leaving = false;
    }
  }

  /** Starts an update, which ends in a restart: the question comes before the
   *  download. `install` gets what to run between the download and the install;
   *  a false there stops the update with nothing installed. */
  async function update(install: (beforeInstall: () => Promise<boolean>) => Promise<void>): Promise<void> {
    if (!(await mayDropDrafts())) return;
    const accepted = new Set<string>();
    for (const pane of deps.panes()) {
      for (const tab of pane.tabs.tabs()) {
        if (deps.scratchHasContent(pane, tab)) accepted.add(tab.filePath);
      }
    }
    await install(async () => {
      await afterSaving(async () => {});
      // A draft made during the download was in no question.
      return !anyPaneHoldsDraft(deps.panes(), (pane, tab) =>
        !accepted.has(tab.filePath) && deps.scratchHasContent(pane, tab));
    });
  }

  return { quit, update };
}
