// MRK-131: the save-before-close rules shared by the two gestures that take
// tabs with them — the workspace close (MRK-108, folder.ts) and the tab bar's
// bulk close (Close Others / Close to the Right / Close All). Both ask once
// with the same dialog when any tab of the gesture is unsaved, and both run
// "Save and close" under the same rules, not a copy of them:
//
//   - one version per file (twins with different buffers are a conflict: the
//     file is not written, reported, and nothing closes);
//   - each file written once, never per tab;
//   - a tab closes only if its text equals what was written (the final scan
//     re-reads the live state after the writes settle; a tab edited during a
//     write comes back to the prompt);
//   - a tab still needing its load has no buffer, so it is never "unsaved",
//     unless the queue of the drawings has a change of its file;
//   - a drawing is never written here: its queue has the change, and writes it
//     (MRK-199).
//
// The gesture is parametrised by WHICH tabs it owns: folder.ts hands it the
// snapshot roots' tabs in every current pane; the tab-bar handler hands it a
// set of tab ids in one pane (snapshotted at the gesture start — a tab opened
// while the prompt is up is outside the snapshot and never closes).

import type { TabState } from "@markdraw/core/tabs.ts";
import { fileKind } from "@markdraw/core/utils.ts";
import { documentRootId, type PaneStore } from "@markdraw/ui/composables/create-pane-store.ts";
import { drawingFiles } from "../components/drawing-files.ts";
import { rememberLineEnds, textForDisk } from "./file-line-ends.ts";
import { CHANGED_ELSEWHERE, type DocumentDisk } from "./file-on-disk.ts";
import { writeFile } from "./fs.ts";
import { SCRATCH_ROOT_ID } from "./scratch.ts";

/** How long a close waits for a drawing, as the exit does: a disk that does not
 *  answer must not hold the tab. */
const DRAWING_LIMIT_MS = 2_000;

/** A tab the gesture would take with it that holds edits not written to disk
 *  yet — the app's existing dirty notion (editor buffer vs. the last content
 *  written to it, as the Close Tab prompt and autosave read it). `content` is
 *  exactly what "Save and close" writes; `path` the absolute destination —
 *  `""` when the tab has NO destination (a scratch tab): such a tab is listed
 *  in the prompt, never written, and "Save and close" leaves it open (MRK-131;
 *  folder.ts never produces destinationless tabs — a scratch root is not in
 *  rootPaths and the workspace scan skips it). `rootName`/`rootId` group the
 *  confirmation list by workspace identity (see groupUnsavedRootTabs). */
export interface UnsavedTab {
  rootId: string;
  rootName: string;
  filePath: string;
  fileName: string;
  path: string;
  content: string;
}

/** What tells which file a tab has. A drawing with no tab has no `id`. */
export type FileInFolder = Pick<TabState, "id" | "rootId" | "filePath" | "fileName">;

/** The file at `path` in the nearest folder above it that `isRoot` accepts. The id
 *  of an open folder is its path. */
export function fileInFolder(path: string, isRoot: (rootId: string) => boolean): FileInFolder | undefined {
  for (let end = path.lastIndexOf("/"); end > 0; end = path.lastIndexOf("/", end - 1)) {
    const rootId = path.slice(0, end);
    if (isRoot(rootId)) return { id: "", rootId, filePath: path.slice(end + 1), fileName: path.slice(path.lastIndexOf("/") + 1) };
  }
  return undefined;
}

/** The gesture's wiring. Every read happens live at call time — no tab or
 *  pane identity is kept across an await. */
export interface UnsavedCloseGesture {
  /** The panes the writes and the twin check read: EVERY current pane, for
   *  both callers — a twin of the file open in another pane is a conflict
   *  even when the gesture itself belongs to one pane, and the saved marks of
   *  every pane whose buffer equals what was written are cleared. */
  panes: () => readonly PaneStore[];
  /** The panes the dirty scan reads: every current pane for the workspace
   *  close (a pane collapsed during the gesture merged its tabs into the
   *  survivor, and the survivor is scanned), the gesture's own pane for the
   *  tab-bar bulk close (only that pane's snapshot tabs ever close). */
  scanPanes: () => readonly PaneStore[];
  /** Whether the tab belongs to the gesture's snapshot: folder.ts matches the
   *  snapshot roots' ids; the tab-bar handler matches the snapshot tab ids. */
  inSnapshot: (tab: FileInFolder) => boolean;
  /** MRK-131 F2: unsaved content the record does not show — an Excalidraw
   *  scratch's drawn scene lives in the host's scene map, while
   *  editorContent/savedContent stay clean. The scan lists such a tab like
   *  any dirty one (a scene-only scratch alone triggers the prompt);
   *  "Save and close" still cannot write it (no destination), so it stays
   *  open and Discard drops it through the host's scene cleanup. folder.ts
   *  does not wire it: a workspace root never holds a scratch. */
  extraUnsaved?: (tab: TabState) => boolean;
  /** The tab's absolute root destination; `undefined` when the root has none
   *  (the scratch sentinel) — see `listDestinationless`. */
  rootPathOf: (tab: FileInFolder) => string | undefined;
  /** Group label of a tab's root (its name), for the confirmation list. */
  rootNameOf: (rootId: string) => string;
  /** List tabs without a destination (scratch) in the prompt: the tab-bar
   *  handler does (a scratch with content is listed; Discard closes it, Save
   *  and close leaves it open); the workspace close does not (its roots never
   *  hold scratch tabs, and `rootPathOf` already drops what has no path). */
  listDestinationless: boolean;
  /** Asks the user once for the whole gesture: "confirm" (Save and close —
   *  write every listed tab, then close), "deny" (Discard — close without
   *  saving) or "cancel" (close nothing). Only called when at least one tab
   *  is unsaved, and again after the writes settle for as long as any of them
   *  is still or newly dirty. */
  confirm: (tabs: readonly UnsavedTab[]) => Promise<"confirm" | "deny" | "cancel">;
  /** A "Save and close" write failed or conflicted — the tab stays open. The
   *  host reports it (app.tsx toasts the file name); without one, logs it. */
  reportSaveFailure: (error: unknown, tab: UnsavedTab) => void;
  /** Tells our own writes from the ones of others, and holds the tabs whose text
   *  would replace what somebody else wrote (folder.ts `documentDisk`). */
  disk: DocumentDisk;
  /** Closes the gesture's tabs (folder.ts: the snapshot roots' tabs in every
   *  current pane; the tab-bar handler: the snapshot ids). Called SYNCHRONOUSLY
   *  with the clean final scan — no await between the two — so no edit can
   *  slip in after the scan and before the close. `discard`: the user chose
   *  Discard, so the close runs without saving. */
  closeSnapshot: (opts: { discard: boolean }) => void;
}

/** The gesture's wiring minus the prompt — what the dirty scan alone needs
 *  (folder.ts scans before it knows whether a prompt is even wired). */
export type UnsavedCloseScanDeps = Omit<UnsavedCloseGesture, "confirm">;

export function fileKey(rootId: string, filePath: string): string {
  return JSON.stringify([rootId, filePath]);
}

const isDrawing = (tab: Pick<TabState, "fileName">) => fileKind(tab.fileName) === "excalidraw";

/** Where the file of a tab is; undefined for a draft. */
function pathOf(gesture: UnsavedCloseScanDeps, tab: FileInFolder): string | undefined {
  const rootPath = gesture.rootPathOf(tab);
  return rootPath ? `${rootPath}/${tab.filePath}` : undefined;
}

/** Whether closing `tab` leaves a drawing that is not on the disk with no tab. When
 *  a tab that stays has the same file, the change is still the one of that tab. */
function losesDrawing(gesture: UnsavedCloseScanDeps, tab: TabState): boolean {
  const path = pathOf(gesture, tab);
  if (path === undefined || !drawingFiles.isUnsaved(path)) return false;
  const closing = gesture.scanPanes();
  return !gesture.panes().some((pane) => pane.tabs.tabs().some((other) =>
    pathOf(gesture, other) === path && !(closing.includes(pane) && gesture.inSnapshot(other))));
}

/** The drawings that are not on the disk, are in a folder of the gesture and have no
 *  tab. Only the close of a folder has them: a tab bar takes tabs. */
function drawingsWithNoTab(gesture: UnsavedCloseScanDeps): (FileInFolder & { path: string })[] {
  const open = new Set(gesture.panes().flatMap((pane) => pane.tabs.tabs()).map((tab) => pathOf(gesture, tab)));
  return drawingFiles.unsavedChanges().filter(({ path }) => !open.has(path)).flatMap(({ path }) => {
    // The nearest open folder first, and only then whether it closes
    // (as `placeWithNoTab` in unsaved-back.ts): a nearer folder that
    // stays open keeps the drawing, however far a closing folder is.
    const folder = { id: "", filePath: "", fileName: "" };
    const file = fileInFolder(path, (rootId) => gesture.rootPathOf({ ...folder, rootId }) === rootId);
    return file && gesture.inSnapshot(file) ? [{ ...file, path }] : [];
  });
}

/** The unsaved tabs of the gesture's snapshot — the dirty notion above, read
 *  live: the active tab of each scanned pane reads that pane's working
 *  signals (typing edits those, and a pending autosave write clears them),
 *  every other tab its own record. A tab still needing its load has no buffer
 *  to lose, but its drawing may have come back unsaved. Autosave makes tabs
 *  clean ~1s after typing; dirty here means "not yet written" at the moment of
 *  the read. `writtenContents` lets the final scan trust the disk over a stale
 *  saved record. */
export function scanUnsavedTabs(
  gesture: UnsavedCloseScanDeps,
  writtenContents?: ReadonlyMap<string, string>,
): UnsavedTab[] {
  const unsaved: UnsavedTab[] = [];
  for (const pane of gesture.scanPanes()) {
    const activeId = pane.tabs.activeTabId();
    for (const tab of pane.tabs.tabs()) {
      if (!gesture.inSnapshot(tab)) continue;
      const lostDrawing = losesDrawing(gesture, tab);
      if (tab.needsLoad && !lostDrawing) continue;
      const isActive = tab.id === activeId;
      const editor = isActive ? pane.editorContent() : tab.editorContent;
      const saved = isActive ? pane.savedContent() : tab.savedContent;
      const key = fileKey(tab.rootId, tab.filePath);
      const written = writtenContents?.get(key);
      const hasWritten = writtenContents?.has(key) ?? false;
      const recordDirty = hasWritten ? editor !== written : editor !== saved;
      const path = pathOf(gesture, tab);
      // F2: the scene (or any other host-side content the record does not
      // show) counts as unsaved on top of the buffer comparison.
      if (!recordDirty && !lostDrawing && !(gesture.extraUnsaved?.(tab) ?? false)) continue;
      if (!path && !gesture.listDestinationless) continue;
      unsaved.push({
        rootId: tab.rootId,
        rootName: gesture.rootNameOf(tab.rootId),
        filePath: tab.filePath,
        fileName: tab.fileName,
        path: path ?? "",
        content: editor,
      });
    }
  }
  for (const { rootId, filePath, fileName, path } of drawingsWithNoTab(gesture)) {
    unsaved.push({ rootId, rootName: gesture.rootNameOf(rootId), filePath, fileName, path, content: "" });
  }
  return unsaved;
}

/** Every live buffer for one file, including clean and dormant tabs (but
 *  not a tab still needing its load, which has no buffer). The active tab in
 *  each pane reads that pane's working signals; every other tab reads its own
 *  record. */
function liveTabsOfFile(gesture: UnsavedCloseGesture, rootId: string, filePath: string) {
  const matches: Array<{ pane: PaneStore; tab: TabState; editor: string; saved: string }> = [];
  for (const pane of gesture.panes()) {
    const activeId = pane.tabs.activeTabId();
    for (const tab of pane.tabs.tabs()) {
      if (tab.rootId !== rootId || tab.filePath !== filePath) continue;
      // A restored tab still needing its load holds no buffer (the same
      // rule as the scan): it cannot conflict with a loaded edit.
      if (tab.needsLoad) continue;
      matches.push({
        pane,
        tab,
        editor: activeId === tab.id ? pane.editorContent() : tab.editorContent,
        saved: activeId === tab.id ? pane.savedContent() : tab.savedContent,
      });
    }
  }
  return matches;
}

/** "Save and close": one write per file, never per tab. Before each pass,
 *  every open tab of a file is read live (clean tabs included). Different
 *  buffers are a conflict: skip that write, report it through the failure
 *  path, and continue with the other files. Equal duplicates therefore
 *  produce one write. Tabs without a destination (scratch) are never written.
 *  The written-content map is kept for the gesture so the final scan can
 *  trust the disk rather than a stale saved record; saved marks still change
 *  only for tabs whose live buffer equals the content just written. */
export async function writeUnsavedTabs(
  gesture: UnsavedCloseGesture,
  tabs: readonly UnsavedTab[],
  writtenContents: Map<string, string>,
): Promise<Array<{ error: unknown; tab: UnsavedTab }>> {
  const failures: Array<{ error: unknown; tab: UnsavedTab }> = [];
  const files = new Map<string, UnsavedTab>();
  for (const unsaved of tabs) {
    if (!unsaved.path) continue;
    const key = fileKey(unsaved.rootId, unsaved.filePath);
    if (!files.has(key)) files.set(key, unsaved);
  }
  for (const [key, unsaved] of files) {
    if (isDrawing(unsaved)) {
      // Its tab has no text. No change in the queue any more: it is on the disk.
      const failure = await drawingFiles.trySave(unsaved.path, DRAWING_LIMIT_MS, true);
      if (drawingFiles.isHeld(unsaved.path)) failures.push({ error: new Error(CHANGED_ELSEWHERE), tab: unsaved });
      else if (failure !== undefined) failures.push({ error: new Error(failure), tab: unsaved });
      continue;
    }
    const liveTabs = liveTabsOfFile(gesture, unsaved.rootId, unsaved.filePath);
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
    if (liveTabs.some(({ pane, tab }) => pane.tabs.getTab(tab.id)?.held)) {
      failures.push({ error: new Error(CHANGED_ELSEWHERE), tab: unsaved });
      continue;
    }
    const content = buffers[0]!;
    // A write that began before the question may have this very text.
    await gesture.disk.settled(unsaved.path);
    // The text on the disk may be of somebody else (MRK-198): it is read just
    // before the write, and only the text this one was typed over is replaced.
    const found = await gesture.disk.read(unsaved.path);
    const bases = liveTabs.map(({ saved }) => saved);
    const mayWrite = "text" in found
      ? found.text === content || bases.includes(found.text) || gesture.disk.isOurs(unsaved.path, found.text)
      : found.missing;
    if (!mayWrite) {
      gesture.disk.holdBack(unsaved.path, found);
      failures.push({ error: "text" in found ? new Error(CHANGED_ELSEWHERE) : found.error, tab: unsaved });
      continue;
    }
    // The watcher can hold it, or the person can type, during the read.
    if (liveTabs.some(({ pane, tab }) => pane.tabs.getTab(tab.id)?.held)) {
      failures.push({ error: new Error(CHANGED_ELSEWHERE), tab: unsaved });
      continue;
    }
    try {
      if (!("text" in found) || found.text !== content) {
        const bytes = textForDisk(unsaved.path, content, "text" in found ? found.raw : undefined);
        await writeFile(unsaved.path, bytes);
        rememberLineEnds(unsaved.path, bytes);
      }
      writtenContents.set(key, content);
    } catch (e) {
      failures.push({ error: e, tab: unsaved });
      continue;
    }
    for (const pane of gesture.panes()) {
      const activeId = pane.tabs.activeTabId();
      for (const tab of pane.tabs.tabs()) {
        if (tab.rootId !== unsaved.rootId || tab.filePath !== unsaved.filePath) continue;
        const editor = activeId === tab.id ? pane.editorContent() : tab.editorContent;
        if (editor !== content) continue;
        if (activeId === tab.id) {
          // Same guard as handleEditorSave: only the pane still pointing at
          // this file keeps the cleared dirty mark.
          if (pane.selectedFile()?.path === unsaved.filePath && documentRootId(pane) === unsaved.rootId) {
            pane.setSavedContent(content);
          } else {
            pane.tabs.updateTabContent(tab.id, { savedContent: content });
          }
        } else {
          pane.tabs.updateTabContent(tab.id, { savedContent: content });
        }
      }
    }
    gesture.disk.wrote(unsaved.path, content);
  }
  return failures;
}

/** Which of a tab-bar gesture's snapshot ids may close once the gesture is
 *  over (MRK-131 item 6). Every tab WITH a destination closes: "Save and
 *  close" got it on disk (the final scan came back clean) and "Discard"
 *  drops it on purpose. A destinationless tab (scratch — no path to write)
 *  closes only on Discard, or when the prompt never listed it AND it holds no
 *  content worth keeping: an empty scratch closes as today, a listed one
 *  stays open for the single Close's save-as (which keeps its prompt), and a
 *  tab that closed meanwhile is simply gone. */
export function closeableSnapshotTabIds(opts: {
  /** The snapshot ids, in the order the action would close them. */
  ids: readonly string[];
  /** The tab behind an id, live; undefined when it closed meanwhile. */
  getTab: (id: string) => TabState | undefined;
  /** Whether the tab has no write destination (scratch). */
  isDestinationless: (tab: TabState) => boolean;
  /** File paths of the destinationless tabs the prompt listed: "Save and
   *  close" cannot write them, so they stay open. */
  listedDestinationless: ReadonlySet<string>;
  /** Whether a destinationless tab holds content worth keeping (buffer or
   *  scene) — an empty one closes as today. */
  hasContent: (tab: TabState) => boolean;
  discard: boolean;
}): string[] {
  const closeable: string[] = [];
  for (const id of opts.ids) {
    const tab = opts.getTab(id);
    if (!tab) continue;
    if (!opts.isDestinationless(tab)) {
      closeable.push(id);
      continue;
    }
    if (opts.discard) {
      closeable.push(id);
      continue;
    }
    if (opts.listedDestinationless.has(tab.filePath)) continue;
    if (opts.hasContent(tab)) continue;
    closeable.push(id);
  }
  return closeable;
}

/** MRK-134: the post-await liveness check of a single-tab close that captured
 *  its pane BEFORE an await (the scratch save-as prompt, which app.tsx keeps
 *  out of the shared gesture). True only while the captured pane is still in
 *  the live pane list AND still holds `tabId` for the same `filePath`: tab
 *  ids are unique only WITHIN a pane, so identity is pane object + id + file
 *  path. A layout change during the prompt (split collapsed, panes merged —
 *  the class MRK-131 F1 fixed for the bulk close), the tab closing meanwhile,
 *  or the id rebound to another file makes it false, and the host closes
 *  nothing (and keeps the scratch's scene). */
export function capturedPaneStillHoldsTab(
  panes: readonly PaneStore[],
  pane: PaneStore,
  tabId: string,
  filePath: string,
): boolean {
  if (!panes.includes(pane)) return false;
  const tab = pane.tabs.getTab(tabId);
  return tab !== undefined && tab.filePath === filePath;
}

/** Whether a scratch tab of `pane` holds content worth keeping. The content is
 *  read in the pane that owns the tab: that pane's live buffer for its active
 *  tab, the tab record for the others. `sceneHasContent` answers for an
 *  Excalidraw scratch, whose drawing lives in the host's scene map. */
export function scratchHasContent(
  pane: PaneStore,
  tab: TabState,
  sceneHasContent: (tab: TabState) => boolean,
): boolean {
  if (fileKind(tab.fileName) === "excalidraw") return sceneHasContent(tab);
  const content = tab.id === pane.tabs.activeTabId() ? pane.editorContent() : tab.editorContent;
  return content.trim() !== "";
}

/** MRK-150: whether quitting would drop a draft — a scratch tab with content
 *  in ANY pane, not only the active one. `hasContent` gets the pane that owns
 *  the tab, because tab ids are unique only within a pane. */
export function anyPaneHoldsDraft(
  panes: readonly PaneStore[],
  hasContent: (pane: PaneStore, tab: TabState) => boolean,
): boolean {
  return panes.some((pane) =>
    pane.tabs.tabs().some((tab) => tab.rootId === SCRATCH_ROOT_ID && hasContent(pane, tab)),
  );
}

/** MRK-131 F4: the prompt's file list — EVERY listed tab gets an entry, one
 *  per file (twins of the same root+path are the same write, so they appear
 *  once), and same-named files get a distinguishing label — the parent
 *  folder as the tab bar does (tab-bar.tsx displayNames), then the root
 *  name, then the absolute destination — so Discard never closes two
 *  `notes.md` the user cannot tell apart. Dedupe is by file identity
 *  (rootId+filePath), NEVER by name. */
export function formatUnsavedTabList(tabs: readonly UnsavedTab[]): string {
  const files = new Map<string, UnsavedTab>();
  for (const tab of tabs) {
    const key = fileKey(tab.rootId, tab.filePath);
    if (!files.has(key)) files.set(key, tab);
  }
  const entries = Array.from(files.values());
  const nameCount = new Map<string, number>();
  for (const tab of entries) {
    nameCount.set(tab.fileName, (nameCount.get(tab.fileName) ?? 0) + 1);
  }
  const parentOf = (tab: UnsavedTab) => {
    const parts = tab.filePath.split("/");
    return parts.length > 1 ? parts[parts.length - 2]! : "";
  };
  const labelOf = (tab: UnsavedTab) => {
    if ((nameCount.get(tab.fileName) ?? 0) === 1) return tab.fileName;
    const parent = parentOf(tab);
    // No parent folder (a root-level file): the root name separates it.
    return parent ? `${tab.fileName} — ${parent}` : `${tab.fileName} — ${tab.rootName}`;
  };
  const labelCount = new Map<string, number>();
  for (const tab of entries) {
    labelCount.set(labelOf(tab), (labelCount.get(labelOf(tab)) ?? 0) + 1);
  }
  return entries
    .map((tab) => {
      const label = labelOf(tab);
      if ((labelCount.get(label) ?? 0) === 1) return label;
      // Still ambiguous (the same parent under identically-named roots):
      // the absolute destination separates them.
      return `${tab.fileName} — ${tab.path || tab.rootId}`;
    })
    .join(", ");
}

/** The host gesture of one pane's bulk close (Close Others / Close to the
 *  Right / Close All), MRK-131 rounds 1-2:
 *
 *  - F1 [stale-pane-close, round 1] → replaced by the round-2 design below.
 *  - F1 round 2 [cross-pane-id-snapshot]: the snapshot is the ORIGIN pane
 *    (object identity) plus the tab ids it holds at the gesture start. Tab
 *    ids are unique only WITHIN a pane, so every scan, prompt list, write
 *    and close looks at that pane and those ids only — a tab with a snapshot
 *    id in another pane (the same file open twice, or opened during the
 *    prompt) is never touched.
 *  - Rule 2 [layout change during the gesture]: the layout is the pane list
 *    captured at the start — it changed when the list no longer holds the
 *    same panes in the same order (a split added one, a collapse removed
 *    one, a merge replaced the origin). Checked after the prompt and after
 *    the write: after the prompt NOTHING closes and every tab stays as it
 *    is (the user can repeat the gesture, nothing is lost — no toast);
 *    after a Save and close write the files already written stay written
 *    and nothing more closes. A tab the user moved out of the origin pane
 *    during the prompt is therefore never closed (the layout check covers
 *    it; the origin-scoped close skips it anyway).
 *  - F2 [scratch-scene-unsaved]: `extraUnsaved` lists scene-only scratches;
 *    `onScratchClosed` drops the scene of every closed scratch, as the
 *    single Close does; "Save and close" leaves a listed scratch open.
 *  - F3 [close-all-reopen]: `reopenHistory` false (Close All) closes through
 *    the store WITHOUT the reopen history (baseline closeAllTabs semantics);
 *    true (Close Others / Close to the Right) keeps `closeTabs`'s history,
 *    as at baseline.
 *  - F4 [duplicate-name-list]: the host's `confirm` renders the list with
 *    formatUnsavedTabList (one entry per file, duplicates labelled). */
export interface PaneTabsCloseOptions {
  /** The live pane list — the layout baseline at the gesture start and every
   *  rule-2 check, plus the panes the write's twin check and saved-mark
   *  update read (MRK-131 slice 2 F2: conflict detection spans every pane
   *  even though the close is origin-scoped). */
  panes: () => readonly PaneStore[];
  /** The ORIGIN pane of the gesture — object identity. The scan and the
   *  close stay inside it (rule 1); the write's twin check spans every pane
   *  (slice 2 F2 — `panes`). */
  originPane: PaneStore;
  /** The tab ids the action closes, snapshotted at the gesture start. */
  tabIds: readonly string[];
  rootPathOf: (tab: FileInFolder) => string | undefined;
  rootNameOf: (rootId: string) => string;
  /** Scratch detection for the close filter (no write destination). */
  isDestinationless: (tab: TabState) => boolean;
  /** Whether a scratch tab of `pane` holds content worth keeping (buffer
   *  or scene) — an empty one closes as today. */
  scratchHasContent: (pane: PaneStore, tab: TabState) => boolean;
  /** F2: unsaved content the record does not show (Excalidraw scene). */
  extraUnsaved?: (tab: TabState) => boolean;
  /** F2: a closed scratch tab — the host drops what only memory held. */
  onScratchClosed?: (tab: TabState) => void;
  /** F3: Close All bypasses the reopen history; the other actions keep it. */
  reopenHistory: boolean;
  confirm: (tabs: readonly UnsavedTab[]) => Promise<"confirm" | "deny" | "cancel">;
  reportSaveFailure: (error: unknown, tab: UnsavedTab) => void;
  /** See `UnsavedCloseGesture.disk`. */
  disk: DocumentDisk;
}

export async function runPaneTabsCloseGesture(opts: PaneTabsCloseOptions): Promise<void> {
  // Rule 2's baseline: the pane list at the gesture start. It changed when
  // the list no longer holds the same pane objects in the same order (a
  // split added one, a collapse removed or merged one, the origin itself is
  // gone) — the length/order identity check covers every one of those.
  const startLayout = opts.panes();
  const layoutUnchanged = () => {
    const current = opts.panes();
    return current.length === startLayout.length
      && current.every((pane, index) => pane === startLayout[index]);
  };
  // The snapshot: the ids the ORIGIN pane holds right now — the action
  // computed them from it moments ago (same turn); an id already gone is
  // dropped here. An id that exists in ANOTHER pane is not in the snapshot's
  // world: the gesture never looks there (rule 1).
  const snapshot = opts.tabIds.filter((id) =>
    opts.originPane.tabs.getTab(id) !== undefined);
  if (snapshot.length === 0) return;
  const snapshotIds = new Set(snapshot);
  // The destinationless (scratch) tabs the prompt listed: recorded as the
  // prompt sees them, so "Save and close" leaves exactly those open.
  const listedDestinationless = new Set<string>();
  await runUnsavedCloseGesture({
    // MRK-131 slice 2 (F2 [origin-only-twin-overwrite]): the twin check and
    // the saved-mark update span EVERY current pane — the same file holding
    // different unsaved text in another pane is a write conflict: nothing is
    // written for that file, the conflict is reported, its tabs stay open,
    // as MRK-108 does. Only the scan and the close stay origin-scoped.
    panes: opts.panes,
    // Rule 1: the scan reads the ORIGIN pane — a same-id tab in another pane
    // (the same file open twice, or opened during the prompt) is outside the
    // gesture and never listed or closed.
    scanPanes: () => [opts.originPane],
    inSnapshot: (tab) => snapshotIds.has(tab.id),
    rootPathOf: opts.rootPathOf,
    rootNameOf: opts.rootNameOf,
    listDestinationless: true,
    extraUnsaved: opts.extraUnsaved,
    confirm: async (tabs) => {
      for (const tab of tabs) if (!tab.path) listedDestinationless.add(tab.filePath);
      const choice = await opts.confirm(tabs);
      // Rule 2, after the prompt: the layout changed while the user was
      // deciding — close nothing, keep every tab as it is. No toast: the
      // user can repeat the gesture and nothing is lost.
      if (choice !== "cancel" && !layoutUnchanged()) return "cancel";
      return choice;
    },
    reportSaveFailure: opts.reportSaveFailure,
    disk: opts.disk,
    closeSnapshot: ({ discard }) => {
      // Rule 2, after the write: a layout change means nothing more closes
      // — the files already written stay written.
      if (!layoutUnchanged()) return;
      // Rule 1: the snapshot ids close in the ORIGIN pane only; a tab moved
      // out during the prompt is no longer there and stays open.
      const closeable = closeableSnapshotTabIds({
        ids: snapshot,
        getTab: (id) => opts.originPane.tabs.getTab(id),
        isDestinationless: opts.isDestinationless,
        listedDestinationless,
        hasContent: (tab) => opts.scratchHasContent(opts.originPane, tab),
        discard,
      });
      if (closeable.length === 0) return;
      const scratches = closeable
        .map((id) => opts.originPane.tabs.getTab(id))
        .filter((tab): tab is TabState => tab !== undefined && opts.isDestinationless(tab));
      // F3: Close All never enters the reopen history; the other actions
      // keep what the store did at baseline.
      if (opts.reopenHistory) opts.originPane.tabs.closeTabs(closeable, { discard });
      else opts.originPane.tabs.closeTabsWithoutReopen(closeable);
      for (const tab of scratches) opts.onScratchClosed?.(tab);
    },
  });
}

/** The gesture itself — the MRK-108 flow, parametrised by which tabs it
 *  owns. "proceed" means the close may run: either nothing was unsaved, or
 *  every listed tab was saved and the FINAL SCAN over the live state came
 *  back clean (the snapshot's tabs were then closed synchronously, here), or
 *  the user chose Discard — which closes the snapshot without saving.
 *  "abort" means a write failed or conflicted (nothing closed, the files
 *  reported, the user can retry or Discard) or the user cancelled — either at
 *  the first prompt or at the re-prompt after a dirty final scan. */
export async function runUnsavedCloseGesture(
  gesture: UnsavedCloseGesture,
  writtenContents: Map<string, string> = new Map(),
): Promise<"proceed" | "abort"> {
  // What the question names needs no other message, and none takes its place.
  const asked = new Set<string>();
  let speak = drawingFiles.silence();
  /** The write of a text can hang: no question is open then, and a drawing that
   *  fails meanwhile is told. */
  const aloud = async <T>(work: () => Promise<T>): Promise<T> => {
    speak(asked);
    try {
      return await work();
    } finally {
      speak = drawingFiles.silence();
    }
  };
  try {
    return await close(gesture, writtenContents, asked, aloud);
  } finally {
    speak(asked);
  }
}

type Aloud = <T>(work: () => Promise<T>) => Promise<T>;

async function close(
  gesture: UnsavedCloseGesture,
  writtenContents: Map<string, string>,
  asked: Set<string>,
  aloud: Aloud,
): Promise<"proceed" | "abort"> {
  // A stroke that waits for its write is saved, or held, before the scan: its
  // file may have changed (MRK-198).
  const drawn = new Set(gesture.scanPanes().flatMap((pane) => pane.tabs.tabs())
    .filter((tab) => gesture.inSnapshot(tab) && losesDrawing(gesture, tab))
    .flatMap((tab) => pathOf(gesture, tab) ?? []));
  for (const { path } of drawingsWithNoTab(gesture)) drawn.add(path);
  if (drawn.size > 0) await Promise.all([...drawn].map((path) => drawingFiles.trySave(path, DRAWING_LIMIT_MS, false)));
  const tabs = scanUnsavedTabs(gesture);
  if (tabs.length === 0) {
    // Nothing to save: this scan IS the final one and nothing was awaited
    // since it — close synchronously, with no gap to edit into.
    gesture.closeSnapshot({ discard: false });
    return "proceed";
  }
  // From here to the end only this gesture writes these files.
  const over: (() => void)[] = [];
  const ask = async (about: readonly UnsavedTab[]) => {
    for (const { path } of about) asked.add(path);
    over.push(gesture.disk.asking(about.flatMap(({ path }) => path || [])));
    return await gesture.confirm(about);
  };
  try {
    return await answer(gesture, tabs, ask, writtenContents, aloud);
  } finally {
    for (const end of over) end();
  }
}

/** The question, and what its answers ask for. */
async function answer(
  gesture: UnsavedCloseGesture,
  listed: UnsavedTab[],
  ask: (tabs: readonly UnsavedTab[]) => Promise<"confirm" | "deny" | "cancel">,
  writtenContents: Map<string, string>,
  aloud: Aloud,
): Promise<"proceed" | "abort"> {
  let tabs = listed;
  let choice = await ask(tabs);
  while (choice === "confirm") {
    // Every listed file is written once before anything closes. A drawing says at
    // once why it was not: a text after it can take long.
    let hasFailed = false;
    const save = async (some: UnsavedTab[]) => {
      const failures = await writeUnsavedTabs(gesture, some, writtenContents);
      for (const { error, tab } of failures) gesture.reportSaveFailure(error, tab);
      hasFailed ||= failures.length > 0;
    };
    const drawings = tabs.filter(isDrawing);
    const texts = tabs.filter((tab) => !isDrawing(tab));
    if (drawings.length > 0) await save(drawings);
    if (texts.length > 0) await aloud(() => save(texts));
    if (hasFailed) return "abort";
    // The final scan: after the writes settle, the snapshot's tabs are
    // compared again — live buffer against the record, the just-written
    // contents included. A tab edited during a write or an earlier pass comes
    // back to the prompt with its new content instead of closing with it.
    // Destinationless tabs (scratch) are NOT re-listed: "Save and close"
    // cannot write them — they stay open by design, and re-prompting would
    // loop. Clean scan → close in this same turn, no await between.
    const dirty = scanUnsavedTabs(gesture, writtenContents).filter((tab) => tab.path !== "");
    if (dirty.length === 0) {
      gesture.closeSnapshot({ discard: false });
      return "proceed";
    }
    tabs = dirty;
    choice = await ask(dirty);
  }
  if (choice === "cancel") return "abort";
  // Discard: close the snapshot without saving. Do not let the earlier write
  // pass change the post-publish sweep's Discard semantics.
  writtenContents.clear();
  // The person gives these drawings up by name. Before the close, which saves them.
  for (const { path } of tabs) if (drawingFiles.isUnsaved(path)) drawingFiles.replaced(path);
  gesture.closeSnapshot({ discard: true });
  return "proceed";
}
