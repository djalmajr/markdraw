import type { Accessor, Setter } from "solid-js";
import { writeText as clipboardWriteText } from "@tauri-apps/plugin-clipboard-manager";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import type { FSEntry } from "@markdraw/core/types.ts";
import {
  getPendingTabRoots,
  loadOpenRoots,
  setOpenRoots,
  setPendingTabRoots,
  type OpenRoot,
  type TabState,
} from "@markdraw/core/tabs.ts";
import { findEntryInTree, type AppState } from "@markdraw/ui/composables/create-app-state.ts";
import type { PaneStore } from "@markdraw/ui/composables/create-pane-store.ts";
import { copyPath, createDir, createFile, movePath, openDirectory, readFileContent, readTree, renameFile, trashPath, writeFile } from "./fs.ts";
import { joinRelative, nextAvailableName, withDefaultExtension } from "./fs-paths.ts";
import type { FileWatcher } from "./watcher.ts";
import { invoke } from "./chaos-invoke.ts";

interface FolderDeps {
  rootPaths: Accessor<Map<string, string>>;
  setRootPaths: Setter<Map<string, string>>;
  state: AppState;
  watcher: FileWatcher;
  /** MRK-108: a root close publishes with the closed root's id and, when the
   *  caller had a pane in mind (a direct close that never ran the unsaved
   *  gesture), the pane hint handed here. The request flow's gesture closes
   *  the snapshot roots' tabs in every current pane itself, synchronously
   *  with its final scan (folder.ts closeSnapshotRootTabs) — this hook is
   *  the direct-close path's tab sweep, and `undefined` falls back to the
   *  pane active when the close publishes. */
  onRootClosed?: (rootId: string, pane?: PaneStore) => void;
  onFileRenamed?: (pane: PaneStore, rootId: string, oldPath: string, entry: FSEntry, newRootId?: string, tabId?: string) => void;
  /** MRK-108: when the roots about to close hold tabs with unsaved changes,
   *  asks the user once for the whole gesture (the close-all count dialog is
   *  a separate, earlier gate). Resolves "confirm" (save every listed tab,
   *  then close), "deny" (close without saving) or "cancel" (close nothing).
   *  Only called when at least one tab is unsaved; the list holds exactly the
   *  tabs the close takes with it — every unsaved tab of the snapshot roots in
   *  EVERY current pane (see `unsavedTabsEverywhere`) — and it comes back
   *  again after the writes settle for as long as any of them is still or
   *  newly dirty (the final scan of `runUnsavedCloseGesture`). */
  confirmUnsavedRootClose?: (tabs: UnsavedRootTab[]) => Promise<"confirm" | "deny" | "cancel">;
  /** MRK-108: a "Save and close" write failed — the root whose tab could not
   *  be saved stays open. The host shows the error (app.tsx toasts it);
   *  without one, folder.ts logs it. */
  onRootCloseSaveFailed?: (error: unknown, tab: UnsavedRootTab) => void;
}

/** MRK-108: a tab of a root about to close that holds edits not written to
 *  disk yet — the app's existing dirty notion (editor buffer vs. the last
 *  content written to it, as the Close Tab prompt and autosave read it).
 *  `content` is exactly what "Save and close" writes; `path` the absolute
 *  destination; `rootName`/`rootId` group the confirmation list by workspace
 *  identity (see groupUnsavedRootTabs). */
export interface UnsavedRootTab {
  rootId: string;
  rootName: string;
  filePath: string;
  fileName: string;
  path: string;
  content: string;
}

/** MRK-108 F6: one confirmation group per root IDENTITY (id/path), never per
 *  name — two roots both named `notes` are two groups. A group's label is
 *  its root name; when names collide, the distinguishing root path takes its
 *  place (`rootPathOf` answers it; without one the name stands, and the
 *  groups stay separate either way). `fileNames` keeps the listed order. */
export interface UnsavedRootGroup {
  label: string;
  fileNames: string[];
}

export function groupUnsavedRootTabs(
  tabs: readonly UnsavedRootTab[],
  rootPathOf?: (rootId: string) => string | undefined,
): UnsavedRootGroup[] {
  const byRoot = new Map<string, UnsavedRootTab[]>();
  for (const tab of tabs) {
    const group = byRoot.get(tab.rootId);
    if (group) group.push(tab);
    else byRoot.set(tab.rootId, [tab]);
  }
  const nameCount = new Map<string, number>();
  for (const group of byRoot.values()) {
    nameCount.set(group[0].rootName, (nameCount.get(group[0].rootName) ?? 0) + 1);
  }
  return Array.from(byRoot, ([rootId, group]) => {
    const name = group[0].rootName;
    const path = rootPathOf?.(rootId);
    return {
      label: (nameCount.get(name) ?? 0) > 1 && path ? path : name,
      fileNames: group.map((tab) => tab.fileName),
    };
  });
}

interface ColdStartDeps {
  /** Reopen the saved folders (resolves once every one has an outcome). */
  restoreOpenRoots: () => Promise<unknown>;
  /** The saved folders are final: settle the tab session and activate. */
  settleSession: () => void;
  /** The file passed on the command line, if any. */
  getStartupFile: () => Promise<string | null>;
  openStartupFile: (path: string) => Promise<void>;
}

/**
 * What the app does once when it starts or its webview reloads: reopen the
 * saved folders, settle the tab session (so the saved active tab wins even when
 * its folder opens last), then honor a command-line file, which therefore opens
 * after every restored folder and tab.
 */
export async function runColdStart(deps: ColdStartDeps): Promise<void> {
  try {
    await deps.restoreOpenRoots();
  } catch (e) {
    console.warn("Could not restore the saved folders:", e);
  }
  try {
    deps.settleSession();
  } catch (e) {
    console.warn("Could not settle the saved tabs:", e);
  }
  try {
    const file = await deps.getStartupFile();
    if (file) await deps.openStartupFile(file);
  } catch {
    // No args or command not available
  }
}

export function createFolder(deps: FolderDeps) {
  const { rootPaths, setRootPaths, state, watcher, onRootClosed, onFileRenamed, confirmUnsavedRootClose, onRootCloseSaveFailed } = deps;

  // Serialize authorization changes together with their UI publication. In
  // particular a close is acknowledged by Rust before it disappears locally;
  // a later open cannot replay an older snapshot over the closed roots.
  const rootUpdateRejected = Symbol("MCP workspace update rejected");
  let rootUpdates = invoke<void>("mcp_set_roots", { roots: [] }).catch(() => {
    console.warn("Could not initialize MCP workspaces");
  });

  // The roots the user wants open across reloads, in order. It is the single
  // source of the persisted list and it is only ever changed inside the queue
  // above, so opens, closes and prunes line up in one order: a root still
  // pending (or refused by the registry) stays in it, a root the user closed
  // is never written back by an open that finishes later.
  //
  // `inventoryKnown` is whether storage held a usable list when this page first
  // read it. A start without one (an update from a version that predates the
  // key, or unreadable storage) cannot say which roots the saved tabs belong
  // to: `adoptSessionRoots` parks those roots in `pending`, so the first list
  // written afterwards (only the folders opened since) never reads as complete.
  let desired: Map<string, string> | null = null;
  let inventoryKnown = true;
  function desiredRoots(): Map<string, string> {
    if (!desired) {
      const stored = loadOpenRoots();
      inventoryKnown = stored !== null;
      desired = new Map((stored ?? []).map((root) => [root.path, root.path]));
    }
    return desired;
  }

  // Roots whose saved tabs predate the list: kept until the folder opens (the
  // list holds it from then on) or the directory is confirmed gone. Persisted,
  // so a second start still knows them.
  let pending: Set<string> | null = null;
  function pendingRoots(): Set<string> {
    pending ??= new Set(getPendingTabRoots());
    return pending;
  }

  function persistPending(): void {
    try {
      setPendingTabRoots(pendingRoots());
    } catch (e) {
      console.warn("Could not persist the pending tab roots:", e);
    }
  }

  /** Drops the pending roots the list now holds (they restore as any saved
   *  folder). Returns whether anything changed. */
  function releaseListed(wanted: ReadonlyMap<string, string>): boolean {
    let changed = false;
    for (const id of pendingRoots()) {
      if (wanted.has(id)) {
        pendingRoots().delete(id);
        changed = true;
      }
    }
    return changed;
  }

  function serial<T>(task: () => Promise<T>): Promise<T> {
    const run = rootUpdates.then(task);
    rootUpdates = run.then(() => undefined, () => undefined);
    return run;
  }

  /** Runs `change` on copies of the roots when its turn in the queue comes;
   *  it may return `false` to apply nothing (the facts it checked changed while
   *  the update waited). Resolves to whether the update was applied. */
  function updateRoots(
    change: (next: Map<string, string>, wanted: Map<string, string>) => void | false,
    publish: (next: ReadonlyMap<string, string>) => void,
  ): Promise<boolean> {
    // A failed update leaves the registry, the local roots and the persisted
    // list unchanged; later user actions may retry without a poisoned queue.
    return serial(async () => {
      const next = new Map(rootPaths());
      const wanted = new Map(desiredRoots());
      if (change(next, wanted) === false) return false;
      await invoke("mcp_set_roots", {
        roots: Array.from(next.values(), (path) => ({ path, name: getPathName(path) })),
      }).catch(() => {
        console.warn("Could not update MCP workspaces");
        throw rootUpdateRejected;
      });
      setRootPaths(next);
      desired = wanted;
      persistOpenRoots(wanted);
      if (releaseListed(wanted)) persistPending();
      publish(next);
      return true;
    });
  }

  // The token that ties a persisted root to the tab session: tabs are filed
  // under the root's absolute path, which is also the id `openFolderPath`
  // uses, so `{ id, path }` stays stable if roots ever get an opaque id.
  function openRootList(roots: ReadonlyMap<string, string>): OpenRoot[] {
    return Array.from(roots, ([id, path]) => ({ id, path }));
  }

  function persistOpenRoots(roots: ReadonlyMap<string, string>): void {
    try {
      setOpenRoots(openRootList(roots));
    } catch (e) {
      // Storage can be full or disabled; losing the reload snapshot must never
      // fail the root change that just succeeded in Rust and in the UI.
      console.warn("Could not persist the open roots:", e);
    }
  }

  function getPathName(path: string) {
    const normalizedPath = path.replace(/\\/g, "/");
    const parts = normalizedPath.split("/").filter(Boolean);
    const name = parts[parts.length - 1];
    return !name || name.includes("\0") ? "Root" : name;
  }

  // A tree read that began before a successful rename or move (or before its
  // root closed) describes a layout that no longer exists. Each root counts the
  // operations that supersede its reads; a read keeps its starting count and
  // publishes only while the count is unchanged.
  const treeGenerations = new Map<string, number>();
  const treeGeneration = (rootId: string) => treeGenerations.get(rootId) ?? 0;
  function supersedeTreeReads(...rootIds: string[]) {
    for (const rootId of rootIds) treeGenerations.set(rootId, treeGeneration(rootId) + 1);
  }

  async function openFolderPath(path: string): Promise<boolean> {
    return (await openRootPath(path)) === "opened";
  }

  /** Why a root did not open. `missing` is the directory confirmed gone from
   *  disk (drop it from the persisted list); `rejected` is the MCP registry
   *  refusing the snapshot and `failed` any other error (permission denied, a
   *  transient I/O error): both keep the entry for the next attempt. `closed`
   *  is a restore the user overtook by closing the folder: nothing to do. */
  type OpenRootOutcome = "opened" | "missing" | "rejected" | "failed" | "closed";

  /** Paths the user closed in this page's lifetime. A restore that reaches one
   *  later must not bring it back. */
  const closedByUser = new Set<string>();

  // Rust reports the OS error text without the path, so absence is read from
  // the "no such file or directory" family (POSIX ENOENT, Windows 2 and 3).
  function isNotFound(error: unknown): boolean {
    const text = error instanceof Error ? error.message : String(error);
    return /os error (?:2|3)\b|no such (?:file or )?directory|cannot find the (?:path|file)|ENOENT/i.test(text);
  }

  // Whether the root path itself is gone. A recursive read cannot tell: it
  // reports the same unqualified error for the root and for any descendant that
  // vanishes while it walks. Reading the root path directly fails with
  // "is a directory" when it exists (and with not-found only when it is gone),
  // so only that answer counts; any other outcome leaves the absence unproven.
  async function rootIsGone(path: string): Promise<boolean> {
    try {
      await readFileContent(path);
      return false;
    } catch (e) {
      return isNotFound(e);
    }
  }

  async function openRootPath(
    path: string,
    { restore = false }: { restore?: boolean } = {},
  ): Promise<OpenRootOutcome> {
    // Normalize to forward slashes so Windows paths match the events emitted
    // by the Rust watcher (which also normalizes slashes).
    path = path.replace(/\\/g, "/");
    if (!restore) closedByUser.delete(path);

    // A restore runs in the background: it must not move the selection away
    // from the document the user is looking at, only fill an empty one.
    const select = () => {
      if (!restore || state.selectedRootId() === null) state.setSelectedRootId(path);
    };

    // If this root is already open, just select it
    if (rootPaths().has(path)) {
      select();
      return "opened";
    }

    try {
      state.setLoading(true);
      const read = () => readTree(path, state.showHiddenEntries(), state.respectGitignore());
      let entries: FSEntry[];
      try {
        entries = await read();
      } catch (e) {
        // A subfolder vanishing mid-walk reads the same as the root vanishing:
        // ask the root itself before calling it gone, and walk once more while
        // it still answers (a second failure keeps the entry for the next start).
        if (!restore || !isNotFound(e)) throw e;
        if (await rootIsGone(path)) throw Object.assign(new Error("missing root"), { missingRoot: true });
        try {
          entries = await read();
        } catch (again) {
          if (isNotFound(again) && await rootIsGone(path)) {
            throw Object.assign(new Error("missing root"), { missingRoot: true });
          }
          throw again;
        }
      }

      // Everything above waited on the disk: what the user did meanwhile is
      // decided here, in the queue, when this update's turn comes. A folder
      // closed since the restore started stays closed, and one a manual open
      // already published is not published again.
      let overtaken = null as OpenRootOutcome | null;
      const applied = await updateRoots((next, wanted) => {
        if (restore && closedByUser.has(path)) {
          overtaken = "closed";
          return false;
        }
        if (next.has(path)) {
          overtaken = "opened";
          return false;
        }
        next.set(path, path);
        wanted.set(path, path);
      }, () => {
        state.addRoot({
          collapsed: false,
          entries,
          id: path,
          name: getPathName(path),
        });
      });
      if (!applied) {
        if (overtaken === "opened") select();
        return overtaken ?? "failed";
      }

      select();
      state.setSidebarVisible(true);
      state.pushRecentFolder(path);
      return "opened";
    } catch (e) {
      if (e === rootUpdateRejected) return "rejected";
      const missing = restore
        ? (e as { missingRoot?: boolean }).missingRoot === true
        : isNotFound(e);
      // A root that vanished between sessions is expected during a restore:
      // drop it from the list without surfacing an error the user cannot act on.
      if (!restore) console.error("Failed to open directory:", e);
      else if (!missing) console.warn("Could not reopen a saved folder:", e);
      return missing ? "missing" : "failed";
    } finally {
      state.setLoading(false);
    }
  }

  /**
   * Reopen the roots the last session had open, in their original order. This
   * is what makes a webview reload (Vite HMR in dev) land back on the folder
   * and tabs the user had: `rootPaths` is in-memory only, and the tab restore
   * effect skips tabs whose root is not open. Only a directory confirmed gone
   * is dropped from storage; a root the MCP registry refused, or one that
   * failed with a read error, stays for the next start. Pruning, opens and
   * closes share one queue, so none of them can write back a stale list.
   */
  async function restoreOpenRoots(): Promise<string[]> {
    const stored = Array.from(desiredRoots().keys());
    const reopened: string[] = [];
    for (const path of stored) {
      if (closedByUser.has(path)) continue;
      const outcome = await openRootPath(path, { restore: true });
      if (outcome === "opened") reopened.push(path);
      else if (outcome === "closed") continue;
      else if (outcome === "missing") {
        await serial(async () => {
          if (rootPaths().has(path) || !desiredRoots().has(path)) return;
          const wanted = new Map(desiredRoots());
          wanted.delete(path);
          desired = wanted;
          persistOpenRoots(wanted);
        });
      }
    }
    // Saved tabs filed under roots the list does not hold (an update from a
    // version without it): only a directory confirmed gone releases them.
    for (const id of Array.from(pendingRoots())) {
      if (closedByUser.has(id) || desiredRoots().has(id) || rootPaths().has(id)) continue;
      if (!(await rootIsGone(id))) continue;
      await serial(async () => {
        if (rootPaths().has(id) || desiredRoots().has(id) || !pendingRoots().delete(id)) return;
        persistPending();
      });
    }
    return reopened;
  }

  /**
   * Tell the folders which roots the saved tab sessions (every pane) have tabs
   * under, read before any write. Without a usable list of open folders those
   * roots are parked as pending, so a list that only holds the folders opened
   * since the update is never mistaken for the whole inventory.
   */
  function adoptSessionRoots(rootIds: Iterable<string>): void {
    desiredRoots();
    if (inventoryKnown) return;
    let changed = false;
    for (const id of rootIds) {
      if (id.length === 0 || pendingRoots().has(id)) continue;
      pendingRoots().add(id);
      changed = true;
    }
    if (changed) persistPending();
  }

  async function handleOpenFolder() {
    try {
      const path = await openDirectory();
      if (!path) return;

      await openFolderPath(path);
    } catch (e) {
      console.error("Failed to open directory:", e);
    }
  }

  async function refreshRoot(rootId: string) {
    const rootPath = rootPaths().get(rootId);
    if (!rootPath) return;
    // Pin the per-doc target BEFORE the await so the cleanup below
    // writes to the same pane that observed the stale selectedFile.
    // The AppState proxy resolves `paneManager.activePane()` on each
    // call — if the user flips panes mid-read, naive `state.setHtml`
    // would clear the wrong pane's preview. See wiki Round 4 Lesson 6.
    const targetPane = state.paneManager.activePane();
    const generation = treeGeneration(rootId);
    try {
      const entries = await readTree(
        rootPath,
        state.showHiddenEntries(),
        state.respectGitignore(),
      );
      // Superseded by a rename or move that finished while this read was in
      // flight (or by closing the root): publish nothing, clear nothing. The
      // operation's own refresh publishes the tree that follows it.
      if (generation !== treeGeneration(rootId)) return;
      const currentPath = targetPane.selectedFile()?.path;
      state.updateRootEntries(rootId, entries);

      // If selected file was in this root and was deleted, clear the selection
      if (currentPath && targetPane.selectedRootId() === rootId && !findEntryInTree(entries, currentPath)) {
        targetPane.setSelectedFile(null);
        targetPane.setHtml("");
      }
    } catch (e) {
      console.error("Failed to refresh root:", e);
    }
  }

  /**
   * Re-read every workspace root from disk. Reads the current values
   * of `showHiddenEntries` and `respectGitignore` from state at call
   * time — callers used to pass `includeHiddenEntries` as a
   * parameter, but that diverged from `refreshRoot`'s state-driven
   * path. Reading the toggles inline keeps the two refresh entry
   * points consistent and is required for the new `respectGitignore`
   * toggle to take effect when re-reading.
   */
  async function refreshAllRoots({
    includeHiddenEntries = state.showHiddenEntries(),
    respectGitignore = state.respectGitignore(),
  } = {}) {
    const ids = Array.from(rootPaths().keys());
    // Same race rule as refreshRoot: pin at call time so a pane flip
    // during the parallel reads doesn't redirect the cleanup to the
    // wrong pane.
    const targetPane = state.paneManager.activePane();
    await Promise.allSettled(ids.map(async (rootId) => {
      const rootPath = rootPaths().get(rootId);
      if (!rootPath) return;

      const generation = treeGeneration(rootId);
      const entries = await readTree(rootPath, includeHiddenEntries, respectGitignore);
      if (generation !== treeGeneration(rootId)) return;
      const currentPath = targetPane.selectedFile()?.path;
      state.updateRootEntries(rootId, entries);

      if (currentPath && targetPane.selectedRootId() === rootId && !findEntryInTree(entries, currentPath)) {
        targetPane.setSelectedFile(null);
        targetPane.setHtml("");
      }
    }));
  }

  /** Closes one root. `pane` is the host hint for the root's tab sweep when
   *  the close publishes without a gesture (the request flow's gesture has
   *  already closed the snapshot roots' tabs in every current pane).
   *  Resolves to whether the close was applied: `false` when the MCP registry
   *  refused the snapshot (the root stays open). */
  async function handleCloseRoot(
    rootId: string,
    pane?: PaneStore,
    cleanOnly = false,
    writtenContents?: ReadonlyMap<string, string>,
  ): Promise<boolean> {
    try {
      closedByUser.add(rootId);
      return await updateRoots((next, wanted) => { next.delete(rootId); wanted.delete(rootId); }, (next) => {
        supersedeTreeReads(rootId);
        state.removeRoot(rootId);
        if (next.size === 0) void watcher.destroy();
        if (!next.has(rootId)) {
          if (cleanOnly) closeCleanRootTabs(rootId, writtenContents);
          else onRootClosed?.(rootId, pane);
        }
      });
    } catch (e) {
      if (e !== rootUpdateRejected) console.error("Could not close workspace: MCP authorization update failed");
      return false;
    }
  }

  /**
   * MRK-106: closes every open root in order, awaiting each close, so the
   * persisted open-roots inventory ends empty. Stops at the first root whose
   * close was not applied (the registry refused the snapshot), leaving the
   * remaining roots open and the rest of the inventory untouched.
   *
   * MRK-106 review F1: when every close applied, the rest of the inventory is
   * cleared too. Roots that never showed in the tree — refused by the registry,
   * failed with a read or permission error, or still pending while
   * `restoreOpenRoots` runs — are saved inventory as well, and a restart must
   * not reopen them after the user closed everything they saw. They are added
   * to `closedByUser` so a restore still in flight skips them, and the clear
   * runs inside the same serial queue as the closes.
   *
   * MRK-108 round 2 (F3): the caller's gesture hands the snapshot of root
   * ids it promised to close — read once at the gesture's start, never
   * re-read here. Without one (a direct close) every root open at the call
   * closes. A root opened while the gesture's writes were pending is not in
   * the snapshot and stays open, its tabs and buffers untouched.
   */
  async function handleCloseAllRoots(
    rootIds?: readonly string[],
    cleanOnly = false,
    inventorySnapshot?: ReadonlySet<string>,
    writtenContents?: ReadonlyMap<string, string>,
  ): Promise<void> {
    // Keep the inventory snapshot as well as the root snapshot: roots that
    // were already saved at the start still close, but a root opened during
    // the gesture is not in either snapshot and must remain persisted.
    const savedSnapshot = inventorySnapshot
      ? new Set(inventorySnapshot)
      : new Set(desiredRoots().keys());
    for (const rootId of rootIds ?? []) savedSnapshot.add(rootId);
    let allApplied = true;
    for (const rootId of rootIds ?? Array.from(rootPaths().keys())) {
      const applied = await handleCloseRoot(rootId, undefined, cleanOnly, writtenContents);
      if (!applied) {
        allApplied = false;
        break;
      }
    }
    if (!allApplied) return;
    await serial(async () => {
      const wanted = new Map(desiredRoots());
      for (const rootId of savedSnapshot) {
        wanted.delete(rootId);
        closedByUser.add(rootId);
      }
      desired = wanted;
      persistOpenRoots(wanted);
      // The pending tab roots are not workspaces: they never reopen from the
      // inventory, so only the snapshot roots release their pending entries.
    });
  }

  // ── MRK-108: unsaved tabs on workspace close ─────────────────────────

  /** The unsaved tabs of `wanted` roots in ONE pane — the app's existing
   *  notion: the editor buffer against the last content written to it, the
   *  same decision the Close Tab prompt makes (app.tsx handleCloseTab) and
   *  autosave answers (file-autosave.ts): the active tab reads the pane's
   *  live signals (typing edits those, and a pending autosave write clears
   *  them), every other tab its own record. A tab still needing its load has
   *  no buffer to lose. Autosave makes tabs clean ~1s after typing; dirty
   *  here means "not yet written" at the moment of the read. */
  function unsavedTabsOfPane(
    pane: PaneStore,
    wanted: ReadonlySet<string>,
    writtenContents?: ReadonlyMap<string, string>,
  ): UnsavedRootTab[] {
    const activeId = pane.tabs.activeTabId();
    const unsaved: UnsavedRootTab[] = [];
    for (const tab of pane.tabs.tabs()) {
      if (!wanted.has(tab.rootId) || tab.needsLoad) continue;
      const isActive = tab.id === activeId;
      const editor = isActive ? pane.editorContent() : tab.editorContent;
      const saved = isActive ? pane.savedContent() : tab.savedContent;
      const written = writtenContents?.get(fileKey(tab.rootId, tab.filePath));
      const hasWritten = writtenContents?.has(fileKey(tab.rootId, tab.filePath)) ?? false;
      if (hasWritten ? editor === written : editor === saved) continue;
      const rootPath = rootPaths().get(tab.rootId);
      if (!rootPath) continue;
      const entry: UnsavedRootTab = {
        rootId: tab.rootId,
        rootName: getPathName(tab.rootId),
        filePath: tab.filePath,
        fileName: tab.fileName,
        path: `${rootPath}/${tab.filePath}`,
        content: editor,
      };
      unsaved.push(entry);
    }
    return unsaved;
  }

  /** MRK-108 round 2 (the F1/F2 class): a scan reads LIVE state — every tab
   *  of the given roots in EVERY current pane, no stored pane reference. A
   *  pane collapsed during the gesture merged its tabs into the survivor, and
   *  the survivor is in this list; a tab edited after an earlier scan is
   *  dirty HERE. The gesture runs it before the first prompt and again after
   *  the writes settle (the final scan): only when this comes back empty may
   *  anything close. A tab closed meanwhile is simply not in the list — it
   *  has no buffer left to lose. */
  function unsavedTabsEverywhere(
    rootIds: readonly string[],
    writtenContents?: ReadonlyMap<string, string>,
  ): UnsavedRootTab[] {
    const wanted = new Set(rootIds);
    if (wanted.size === 0) return [];
    const unsaved: UnsavedRootTab[] = [];
    for (const pane of state.paneManager.panes()) {
      unsaved.push(...unsavedTabsOfPane(pane, wanted, writtenContents));
    }
    return unsaved;
  }

  function fileKey(rootId: string, filePath: string): string {
    return JSON.stringify([rootId, filePath]);
  }

  /** Every live buffer for one file, including clean and dormant tabs (but
   *  not a tab still needing its load, which has no buffer). The
   *  active tab in each pane reads that pane's working signals; every other
   *  tab reads its own record. No tab or pane identity is kept across an
   *  await. */
  function liveTabsOfFile(rootId: string, filePath: string) {
    const matches: Array<{ pane: PaneStore; tab: TabState; editor: string }> = [];
    for (const pane of state.paneManager.panes()) {
      const activeId = pane.tabs.activeTabId();
      for (const tab of pane.tabs.tabs()) {
        if (tab.rootId !== rootId || tab.filePath !== filePath) continue;
        // A restored tab still needing its load holds no buffer (the same
        // rule as unsavedTabsOfPane): it cannot conflict with a loaded edit.
        if (tab.needsLoad) continue;
        matches.push({
          pane,
          tab,
          editor: activeId === tab.id ? pane.editorContent() : tab.editorContent,
        });
      }
    }
    return matches;
  }

  function reportSaveFailure(error: unknown, tab: UnsavedRootTab): void {
    if (onRootCloseSaveFailed) onRootCloseSaveFailed(error, tab);
    else console.error("Failed to save before closing the workspace:", error);
  }

  /** MRK-108 "Save and close": one write per file, never per tab. Before
   *  each pass, every open tab of a file is read live (clean tabs included).
   *  Different buffers are a conflict: skip that write, report it through the
   *  existing failure path, and continue with the other files. Equal
   *  duplicates therefore produce one write. The written-content map is kept
   *  for the gesture so the final scan can trust the disk rather than a
   *  stale saved record; saved marks still change only for tabs whose live
   *  buffer equals the content just written. */
  async function writeUnsavedTabs(
    tabs: readonly UnsavedRootTab[],
    writtenContents: Map<string, string>,
  ): Promise<Array<{ error: unknown; tab: UnsavedRootTab }>> {
    const failures: Array<{ error: unknown; tab: UnsavedRootTab }> = [];
    const files = new Map<string, UnsavedRootTab>();
    for (const unsaved of tabs) {
      const key = fileKey(unsaved.rootId, unsaved.filePath);
      if (!files.has(key)) files.set(key, unsaved);
    }
    for (const [key, unsaved] of files) {
      const liveTabs = liveTabsOfFile(unsaved.rootId, unsaved.filePath);
      const buffers = liveTabs.length > 0
        ? liveTabs.map(({ editor }) => editor)
        : [unsaved.content];
      if (buffers.some((buffer) => buffer !== buffers[0])) {
        failures.push({
          error: new Error(`Open tabs for ${unsaved.path} have different buffers`),
          tab: unsaved,
        });
        continue;
      }
      const content = buffers[0]!;
      try {
        await writeFile(unsaved.path, content);
        writtenContents.set(key, content);
      } catch (e) {
        failures.push({ error: e, tab: unsaved });
        continue;
      }
      for (const pane of state.paneManager.panes()) {
        const activeId = pane.tabs.activeTabId();
        for (const tab of pane.tabs.tabs()) {
          if (tab.rootId !== unsaved.rootId || tab.filePath !== unsaved.filePath) continue;
          const editor = activeId === tab.id ? pane.editorContent() : tab.editorContent;
          if (editor !== content) continue;
          if (activeId === tab.id) {
            // Same guard as handleEditorSave: only the pane still pointing at
            // this file keeps the cleared dirty mark.
            if (pane.selectedFile()?.path === unsaved.filePath && pane.selectedRootId() === unsaved.rootId) {
              pane.setSavedContent(content);
            } else {
              pane.tabs.updateTabContent(tab.id, { savedContent: content });
            }
          } else {
            pane.tabs.updateTabContent(tab.id, { savedContent: content });
          }
        }
      }
    }
    return failures;
  }

  /** MRK-108 round 2 (F3 + the close step): the gesture closes the tabs of
   *  the SNAPSHOT roots in EVERY current pane, synchronously. The caller runs
   *  it in the same turn as the final scan that found nothing dirty — no
   *  await between the two — so no edit can slip in after the scan and
   *  before the close. The panes are read live here: tabs a collapse merged
   *  into the survivor go with the root, and a root opened meanwhile is not
   *  in the snapshot, so its tabs (and the root itself) stay. */
  function closeSnapshotRootTabs(rootIds: readonly string[]): void {
    for (const pane of state.paneManager.panes()) {
      for (const rootId of rootIds) pane.tabs.closeTabsByRoot(rootId);
    }
  }

  /** A post-publish sweep for the request gesture. Only clean tabs are
   *  closed; a tab opened while the registry update was pending keeps its
   *  dirty buffer. Each pane supplies the live buffer of its own active tab. */
  function closeCleanRootTabs(rootId: string, writtenContents?: ReadonlyMap<string, string>): void {
    for (const pane of state.paneManager.panes()) {
      const activeId = pane.tabs.activeTabId();
      const clean = pane.tabs.tabs()
        .filter((tab) => tab.rootId === rootId)
        .filter((tab) => {
          if (tab.needsLoad) return true;
          const isActive = tab.id === activeId;
          const editor = isActive ? pane.editorContent() : tab.editorContent;
          const saved = isActive ? pane.savedContent() : tab.savedContent;
          const written = writtenContents?.get(fileKey(tab.rootId, tab.filePath));
          const hasWritten = writtenContents?.has(fileKey(tab.rootId, tab.filePath)) ?? false;
          return hasWritten ? editor === written : editor === saved;
        })
        .map((tab) => tab.id);
      if (clean.length > 0) pane.tabs.closeTabs(clean);
    }
  }

  /** MRK-108: resolves the unsaved-tab gesture of a close of `rootIds` — the
   *  snapshot taken at the gesture's start; only those roots ever close.
   *  "proceed" means the close may run: either nothing was unsaved, or every
   *  listed tab was saved and the FINAL SCAN over the live state came back
   *  clean (the snapshot roots' tabs were then closed synchronously, here),
   *  or the user chose Discard — which closes the snapshot roots without
   *  saving. "abort" means a write failed (nothing closed, the files
   *  reported, the user can retry or Discard) or the user cancelled — either
   *  at the first prompt or at the re-prompt after a dirty final scan.
   *  Without a wired prompt the only safe answer is "abort": closing without
   *  asking is what silently discards the edits (the defect MRK-108 fixes),
   *  so a misconfigured host closes nothing rather than lose work. */
  async function runUnsavedCloseGesture(
    rootIds: readonly string[],
    writtenContents = new Map<string, string>(),
  ): Promise<"proceed" | "abort"> {
    let tabs = unsavedTabsEverywhere(rootIds);
    if (tabs.length === 0) {
      // Nothing to save: this scan IS the final one and nothing was awaited
      // since it — close synchronously, with no gap to edit into.
      closeSnapshotRootTabs(rootIds);
      return "proceed";
    }
    if (!confirmUnsavedRootClose) {
      console.warn("Workspace close refused: unsaved tabs and no close prompt wired");
      return "abort";
    }
    let choice = await confirmUnsavedRootClose(tabs);
    while (choice === "confirm") {
      // MRK-108 F1: every listed file is written once before anything closes.
      const failures = await writeUnsavedTabs(tabs, writtenContents);
      if (failures.length > 0) {
        for (const { error, tab } of failures) reportSaveFailure(error, tab);
        return "abort";
      }
      // MRK-108 round 2 (F1/F2, the final scan): after the writes settle,
      // EVERY tab of the snapshot roots in EVERY current pane is compared
      // again — live buffer against the record, the just-written contents
      // included. A tab edited during a write, edited during an earlier
      // pass, or merged in from a collapsed pane comes back to the prompt
      // with its new content instead of closing with it. The later checks are
      // never narrowed to the last list: every root tab is re-read every
      // time. Clean scan → close in this same turn, no await between.
      const dirty = unsavedTabsEverywhere(rootIds, writtenContents);
      if (dirty.length === 0) {
        closeSnapshotRootTabs(rootIds);
        return "proceed";
      }
      tabs = dirty;
      choice = await confirmUnsavedRootClose(dirty);
    }
    if (choice === "cancel") return "abort";
    // Discard: close the snapshot roots without saving. Do not let the
    // earlier write pass change the post-publish sweep's Discard semantics.
    writtenContents.clear();
    closeSnapshotRootTabs(rootIds);
    return "proceed";
  }

  /** MRK-108: the user-facing "Close Workspace" of one root. Asks once when
   *  the close would take unsaved tabs with it (Save and close / Discard /
   *  Cancel); with none, closes directly as today. The gesture snapshots the
   *  root it was asked to close and re-scans the live state after every
   *  write, so the close can neither chase a pane switch into the wrong
   *  pane's tabs nor close a buffer that moved during the write. Resolves
   *  whether the close was applied — `false` covers cancel, a failed save
   *  and a refused registry snapshot alike. */
  async function requestCloseRoot(rootId: string): Promise<boolean> {
    const writtenContents = new Map<string, string>();
    if ((await runUnsavedCloseGesture([rootId], writtenContents)) === "abort") return false;
    return handleCloseRoot(rootId, undefined, true, writtenContents);
  }

  /** MRK-108: the user-facing "Close All Workspaces" — one question for the
   *  whole gesture, listing every unsaved tab of every root (the count
   *  dialog the tree shows first is a separate, earlier gate). MRK-108 F1:
   *  "Save and close" writes EVERY listed tab first; the round-2 final scan
   *  re-reads the live state after the writes settle, and only a clean scan
   *  closes anything — the snapshot roots' tabs go in every current pane,
   *  synchronously with that scan. A failed write closes nothing: the files
   *  are reported and the user can retry or Discard. MRK-108 F3: the roots
   *  closed are the snapshot taken at the gesture's start — a workspace
   *  opened while a write was pending stays open, dirty tab and all. The
   *  root-level closes then run root by root in order, with the
   *  stop-at-first-refused rule the loop has (MRK-106). */
  async function requestCloseAllRoots(): Promise<void> {
    // Step 1: snapshot the root ids this gesture was asked to close, once,
    // at the start — only those ever close (F3).
    const inventorySnapshot = new Set(desiredRoots().keys());
    const rootIds = Array.from(rootPaths().keys());
    const writtenContents = new Map<string, string>();
    if ((await runUnsavedCloseGesture(rootIds, writtenContents)) === "abort") return;
    await handleCloseAllRoots(rootIds, true, inventorySnapshot, writtenContents);
  }

  async function handleEditorSave() {
    // Pin the pane that originated the save — autosave fires 1s after
    // the last edit, and the user can flip panes during that window.
    // Without pinning, `state.setSavedContent` would clear the dirty
    // mark of whichever pane is active when the disk write returns,
    // not the pane whose buffer we actually persisted. See Round 4
    // Lesson 6 for the canonical write-up.
    const targetPane = state.paneManager.activePane();
    const tab = targetPane.tabs.getActiveTab();
    const entry = targetPane.selectedFile();
    if (!entry || tab?.needsLoad) return;
    // The destination is the active document's own identity (root and path of
    // its tab), never the root the sidebar happens to have selected: opening a
    // folder moves the selection while the open tab stays where it was. When
    // the pane's file is not the tab's file (a rename still settling) nothing
    // is guessed and nothing is written; the next autosave retries.
    if (tab && entry.path !== tab.filePath) {
      console.warn("Skipped saving: the open file and its tab disagree");
      return;
    }
    const rootId = tab ? tab.rootId : targetPane.selectedRootId();
    const rootPath = rootId ? rootPaths().get(rootId) : null;
    if (!rootId || !rootPath) return;

    try {
      const absolutePath = `${rootPath}/${entry.path}`;
      const content = targetPane.editorContent();
      await writeFile(absolutePath, content);
      const stillCurrent = targetPane.tabs.activeTabId() === (tab?.id ?? null)
        && targetPane.selectedFile()?.path === entry.path
        && (tab !== undefined || targetPane.selectedRootId() === rootId);
      if (stillCurrent) {
        targetPane.setSavedContent(content);
      } else if (tab) {
        // MRK-108 F4: the tab this save wrote is no longer the pane's
        // current document — a tab switch during the write flushed the
        // buffer into the record (create-tab-store.ts activateTab →
        // snapshotActiveTab). Update the record of the tab that was actually
        // saved, active or not: the dirty readers (the workspace-close scan,
        // the Close Tab prompt, the tab bar) must not keep seeing a stale
        // savedContent for a tab whose content is now on disk.
        targetPane.tabs.updateTabContent(tab.id, { savedContent: content });
      }
    } catch (e) {
      console.error("Failed to save file:", e);
    }
  }

  async function handleCopyPath(entry: FSEntry, rootId: string): Promise<void> {
    const rootPath = rootPaths().get(rootId);
    if (!rootPath) return;
    // Build the absolute filesystem path. The workspace root id IS the
    // absolute path on desktop, so we just join with the entry's relative path.
    const absolutePath = entry.path ? `${rootPath}/${entry.path}` : rootPath;
    try {
      // Tauri's clipboard plugin is more reliable than navigator.clipboard
      // inside the webview (which can fail silently in some focus contexts).
      await clipboardWriteText(absolutePath);
    } catch (e) {
      console.error("Failed to copy path:", e);
    }
  }

  async function handleRevealInFileManager(entry: FSEntry, rootId: string): Promise<void> {
    const rootPath = rootPaths().get(rootId);
    if (!rootPath) return;
    // Root id IS the absolute path on desktop; join with the relative entry.
    const absolutePath = entry.path ? `${rootPath}/${entry.path}` : rootPath;
    try {
      // Reveals (and selects) the item in Finder / Explorer / the Linux
      // file manager via tauri-plugin-opener.
      await revealItemInDir(absolutePath);
    } catch (e) {
      console.error("Failed to reveal in file manager:", e);
    }
  }

  // Publish every open document's new identity before the tree read can wait.
  function repointTabs(rootId: string, oldPath: string, newPath: string, newRootId = rootId) {
    for (const pane of state.paneManager.panes()) {
      const tabs = pane.tabs.tabs();
      const activeId = pane.tabs.activeTabId();
      const active = tabs.find((tab) => tab.id === activeId);
      const ordered = active ? [active, ...tabs.filter((tab) => tab.id !== activeId)] : tabs;
      for (const tab of ordered) {
        if (tab.rootId !== rootId) continue;
        if (tab.filePath !== oldPath && !tab.filePath.startsWith(oldPath + "/")) continue;
        const path = newPath + tab.filePath.slice(oldPath.length);
        onFileRenamed?.(pane, rootId, tab.filePath, {
          kind: "file", path, name: path.slice(path.lastIndexOf("/") + 1),
        }, newRootId, tab.id);
      }
    }
  }

  async function handleRename(entry: FSEntry, rootId: string, newName: string): Promise<void> {
    const rootPath = rootPaths().get(rootId);
    if (!rootPath) throw new Error("Root not found");

    // Build new relative path: keep the parent directory, swap the basename
    const slash = entry.path.lastIndexOf("/");
    const parentRel = slash >= 0 ? entry.path.slice(0, slash + 1) : "";
    const newRelative = parentRel + newName;
    if (newRelative === entry.path) return;

    // Pin the per-doc target BEFORE the rename round-trip so a
    // mid-await pane flip can't redirect the path rewrite to the
    // wrong pane. See Round 4 Lesson 6.
    const targetPane = state.paneManager.activePane();
    await renameFile(rootPath, entry.path, newRelative);
    supersedeTreeReads(rootId);

    // If the renamed entry is (or contains) the open file, rewrite its path.
    // `renamedSel` keeps the new entry so the tab and the OS watcher can
    // follow it once the root refresh settles.
    const sel = targetPane.selectedFile();
    let renamedSel: FSEntry | null = null;
    if (sel && targetPane.selectedRootId() === rootId) {
      if (sel.path === entry.path) {
        renamedSel = { ...sel, path: newRelative, name: newName };
      } else if (sel.path.startsWith(entry.path + "/")) {
        renamedSel = { ...sel, path: newRelative + sel.path.slice(entry.path.length) };
      }
      if (renamedSel) targetPane.setSelectedFile(renamedSel);
    }

    // Every open tab takes the new identity right now, before the tree is read
    // again: the pane already points at the new path, and an autosave that fires
    // while the refresh is pending must find the tab and the pane in agreement.
    repointTabs(rootId, entry.path, newRelative);
    await refreshRoot(rootId);
  }

  async function handleDelete(entry: FSEntry, rootId: string): Promise<void> {
    const rootPath = rootPaths().get(rootId);
    if (!rootPath) throw new Error("Root not found");

    // Same rationale as handleRename / handleEditorSave — pin the
    // pane whose preview we'll need to clear if the open file lived
    // inside the deleted entry.
    const targetPane = state.paneManager.activePane();
    await trashPath(rootPath, entry.path);

    // If the deleted entry is (or contains) the open file, clear selection
    const sel = targetPane.selectedFile();
    if (sel && targetPane.selectedRootId() === rootId) {
      if (sel.path === entry.path || sel.path.startsWith(entry.path + "/")) {
        targetPane.setSelectedFile(null);
        targetPane.setHtml("");
        targetPane.setFrontmatter(null);
        targetPane.setEditorContent("");
        targetPane.setSavedContent("");
      }
    }

    await refreshRoot(rootId);
  }

  /** Create an empty file under `parentRel` (default `.md` extension;
   *  `sub/dir/name` creates the intermediate folders) and return its new
   *  workspace-relative path so the caller can open it. */
  async function handleCreateFile(
    parentRel: string,
    name: string,
    rootId: string,
  ): Promise<string> {
    const rootPath = rootPaths().get(rootId);
    if (!rootPath) throw new Error("Root not found");
    const relative = joinRelative(parentRel, withDefaultExtension(name));
    await createFile(rootPath, relative);
    await refreshRoot(rootId);
    return relative;
  }

  /** Create a directory under `parentRel` and return its new path. */
  async function handleCreateFolder(
    parentRel: string,
    name: string,
    rootId: string,
  ): Promise<string> {
    const rootPath = rootPaths().get(rootId);
    if (!rootPath) throw new Error("Root not found");
    const relative = joinRelative(parentRel, name);
    await createDir(rootPath, relative);
    await refreshRoot(rootId);
    return relative;
  }

  /** Move `entry` into the directory at `targetDirRel` ("" = workspace root)
   *  of `targetRootId` (defaults to `rootId` for within-root moves). Within a
   *  root it reuses `rename_file`; across roots it uses `move_path`. Refuses
   *  to drop a folder into itself and rewrites the open file's path. */
  async function handleMove(
    entry: FSEntry,
    targetDirRel: string,
    rootId: string,
    targetRootId: string = rootId,
  ): Promise<void> {
    const rootPath = rootPaths().get(rootId);
    const targetRootPath = rootPaths().get(targetRootId);
    if (!rootPath || !targetRootPath) throw new Error("Root not found");
    const newRelative = joinRelative(targetDirRel, entry.name);
    const sameRoot = targetRootId === rootId;
    if (sameRoot && newRelative === entry.path) return;
    if (
      entry.kind === "directory"
      && sameRoot
      && (targetDirRel === entry.path || targetDirRel.startsWith(entry.path + "/"))
    ) {
      throw new Error("Cannot move a folder into itself");
    }

    const targetPane = state.paneManager.activePane();
    if (sameRoot) {
      await renameFile(rootPath, entry.path, newRelative);
    } else {
      await movePath(rootPath, entry.path, targetRootPath, newRelative);
    }
    supersedeTreeReads(rootId, targetRootId);

    // Keep the open file pointing at its new location (path, and root when it
    // crossed workspaces).
    const sel = targetPane.selectedFile();
    let movedSel: FSEntry | null = null;
    if (sel && targetPane.selectedRootId() === rootId) {
      const rewrite = (path: string) => {
        if (!sameRoot) targetPane.setSelectedRootId(targetRootId);
        targetPane.setSelectedFile({ ...sel, path });
      };
      if (sel.path === entry.path) {
        movedSel = { ...sel, path: newRelative };
        rewrite(newRelative);
      } else if (sel.path.startsWith(entry.path + "/")) {
        movedSel = { ...sel, path: newRelative + sel.path.slice(entry.path.length) };
        rewrite(movedSel.path);
      }
    }

    // A move renames the file on disk as well: repoint every open tab (and the
    // OS watcher) at the new location before any tree is read again. With the
    // same relative path in two workspaces, a tab still filed under the old
    // root would let an autosave in that window write to the origin.
    repointTabs(rootId, entry.path, newRelative, targetRootId);
    await refreshRoot(rootId);
    if (!sameRoot) await refreshRoot(targetRootId);
  }

  /** Copy `entry` into the directory at `targetDirRel` ("" = workspace root) of
   *  `targetRootId` (defaults to `rootId`; differs for cross-workspace copies).
   *  On a name collision (notably copying into the entry's own parent) the copy
   *  is suffixed ` (1)`, ` (2)`, … before the extension. Returns the new copy's
   *  workspace-relative path. */
  async function handleCopy(
    entry: FSEntry,
    targetDirRel: string,
    rootId: string,
    targetRootId: string = rootId,
  ): Promise<string> {
    const rootPath = rootPaths().get(rootId);
    const targetRootPath = rootPaths().get(targetRootId);
    if (!rootPath || !targetRootPath) throw new Error("Root not found");
    const sameRoot = targetRootId === rootId;
    if (
      entry.kind === "directory"
      && sameRoot
      && (targetDirRel === entry.path || targetDirRel.startsWith(entry.path + "/"))
    ) {
      throw new Error("Cannot copy a folder into itself");
    }

    const taken = (candidate: string) =>
      state.findEntryByPath(joinRelative(targetDirRel, candidate), targetRootId) != null;
    const name = nextAvailableName(entry.name, taken, entry.kind === "directory");
    const newRelative = joinRelative(targetDirRel, name);
    await copyPath(rootPath, entry.path, targetRootPath, newRelative);
    await refreshRoot(targetRootId);
    if (!sameRoot) await refreshRoot(rootId);
    return newRelative;
  }

  return {
    getPathName,
    handleCreateFile,
    handleCreateFolder,
    handleMove,
    handleCopy,
    handleCloseRoot,
    handleCloseAllRoots,
    requestCloseRoot,
    requestCloseAllRoots,
    handleCopyPath,
    handleRevealInFileManager,
    handleDelete,
    handleEditorSave,
    handleOpenFolder,
    handleRename,
    openFolderPath,
    restoreOpenRoots,
    adoptSessionRoots,
    // The roots whose saved tabs survive this start: the folders wanted for the
    // next one plus the pending roots not yet opened or confirmed gone.
    savedRootIds: () => Array.from(new Set([...desiredRoots().keys(), ...pendingRoots()])),
    refreshAllRoots,
    refreshRoot,
  };
}
