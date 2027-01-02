import { createSignal, flush, type Accessor, type Setter } from "solid-js";
import { writeText as clipboardWriteText } from "@tauri-apps/plugin-clipboard-manager";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import type { FSEntry, QualifiedPath } from "@markdraw/core/types.ts";
import { fileKind, hasTextBuffer } from "@markdraw/core/utils.ts";
import {
  getPendingTabRoots,
  loadOpenRoots,
  setOpenRoots,
  setPendingTabRoots,
  type OpenRoot,
  type TabState,
} from "@markdraw/core/tabs.ts";
import { findEntryInTree, type AppState } from "@markdraw/ui/composables/create-app-state.ts";
import { documentRootId, type PaneStore } from "@markdraw/ui/composables/create-pane-store.ts";
import type { EditorApi } from "@markdraw/ui/components/editor.tsx";
import { copyPath, createDir, createFile, movePath, openDirectory, readFileContent, readTree, readTreeChanges, renameFile, trashPath, writeFile } from "./fs.ts";
import { applyTreeChanges } from "./tree-changes.ts";
import { keepMovedTabsClosed } from "./safe-opening.ts";
import { joinRelative, nextAvailableName, withDefaultExtension } from "./fs-paths.ts";
import {
  fileKey,
  formatUnsavedTabList,
  runUnsavedCloseGesture as runSharedUnsavedCloseGesture,
  scanUnsavedTabs,
  type UnsavedCloseScanDeps,
  type UnsavedTab,
} from "./close-unsaved-tabs.ts";
import { decideExternalReload } from "./external-reload.ts";
import { moveLineEnds, rememberLineEnds, textForDisk } from "./file-line-ends.ts";
import type { AutosaveTarget } from "./file-autosave.ts";
import { createLastWrites } from "./last-writes.ts";
import { createOpenQuestions } from "./open-questions.ts";
import { CHANGED_ELSEWHERE, readFileOnDisk, type DocumentDisk, type FileOnDisk } from "./file-on-disk.ts";
import {
  copyOf, isTab, moveRefs, openCopiesWhere, refOf,
  type OpenCopy, type SaveAttempt, type SaveFailures, type SaveResult, type TabRef,
} from "./save-failure.ts";
import { drawingFiles, type LeavingName } from "../components/drawing-files.ts";
import { clearWhenGone, holdsUnsavedText, normalizeEventPath, parentOf, pathMatcher } from "./file-loader.ts";
import type { FileWatcher } from "./watcher.ts";
import { invoke } from "./chaos-invoke.ts";

/** How long a rename, a move or a delete waits to know where the open folders really are. */
const REAL_FOLDER_LIMIT_MS = 2_000;

/** Longer than the 80 ms the drawing page waits before it reports a change. */
const DRAWING_REPORT_MS = 120;

interface FolderDeps {
  rootPaths: Accessor<Map<string, string>>;
  setRootPaths: Setter<Map<string, string>>;
  state: AppState;
  watcher: FileWatcher;
  /** The folders expanded in the tree: the one list every read sends to
   *  `read_dir` as the opened folders. Expansion and "opened" are the
   *  same truth, kept in the host's expansion store. */
  openedFolders?: (rootId: string) => string[];
  /** MRK-108: a root close publishes with the closed root's id and, when the
   *  caller had a pane in mind (a direct close that never ran the unsaved
   *  gesture), the pane hint handed here. The request flow's gesture closes
   *  the snapshot roots' tabs in every current pane itself, synchronously
   *  with its final scan (folder.ts closeSnapshotRootTabs) — this hook is
   *  the direct-close path's tab sweep, and `undefined` falls back to the
   *  pane active when the close publishes. */
  onRootClosed?: (rootId: string, pane?: PaneStore) => void;
  /** A folder is open again, and these documents of it stayed open without it
   *  (absolute paths): their files may have changed meanwhile. */
  onDocumentsBack?: (paths: string[]) => void;
  /** The app wrote this text in the document at this absolute path. */
  onWrote?: (path: string, text: string) => void;
  onFileRenamed?: (pane: PaneStore, rootId: string, oldPath: string, entry: FSEntry, newRootId?: string, tabId?: string) => void;
  /** The Trash took a file or a folder. `left` tells whether the file of a tab
   *  went with it, whatever open folder the tab is of. */
  onTrashed?: (left: (tab: TabState) => boolean) => void;
  /** MRK-108: when the roots about to close hold tabs with unsaved changes,
   *  asks the user once for the whole gesture (the close-all count dialog is
   *  a separate, earlier gate). Resolves "confirm" (save every listed tab,
   *  then close), "deny" (close without saving) or "cancel" (close nothing).
   *  Only called when at least one tab is unsaved; the list holds exactly the
   *  tabs the close takes with it — every unsaved tab of the snapshot roots in
   *  EVERY current pane (see `unsavedTabsEverywhere`) — and it comes back
   *  again after the writes settle for as long as any of them is still or
   *  newly dirty (the final scan of `runUnsavedCloseGesture`). */
  confirmUnsavedRootClose?: (tabs: readonly UnsavedRootTab[]) => Promise<"confirm" | "deny" | "cancel">;
  /** MRK-108: a "Save and close" write failed — the root whose tab could not
   *  be saved stays open. The host shows the error (app.tsx toasts it);
   *  without one, folder.ts logs it. */
  onRootCloseSaveFailed?: (error: unknown, tab: UnsavedRootTab) => void;
  /** MRK-128: the registry refused the close of `rootId`, so the root stays
   *  open. The host tells the person (app.tsx toasts it); without one,
   *  folder.ts logs it. Called once per refused close, never on a cancel
   *  or a failed save — those never reach `handleCloseRoot`. */
  onRootCloseRefused?: (error: unknown, rootId: string) => void;
  /** Learns the outcome of each save, and the new place of a document. */
  saveFailures?: Pick<SaveFailures, "begin" | "moved" | "clear">;
  /** One choice of the notice is about to drop unsaved text that Undo cannot
   *  bring back, because no editor shows it. True when the person accepts.
   *  Without it nothing is dropped. */
  confirmDropText?: (fileName: string) => Promise<boolean>;
  /** A root was just published by `openRootPath`, by hand or in a restore.
   *  A folder that was already open publishes nothing, so it does not
   *  hear again. */
  onRootOpened?: (root: string) => void;
  /** MRK-397: a folder the person chose — the dialog, a drop, "Recent", the
   *  command line — did not open, or an open one did not answer when the
   *  person asked for a refresh (`again`): no permission, no longer there,
   *  the disk did not answer, or what the system said. The host tells the
   *  person its name with the reason in plain words (app.tsx toasts it);
   *  without one, folder.ts only logs it. Only the opens asked for tell:
   *  restores of the last session never call it, a caller that tells about
   *  the file or the link itself asks for no notice (openFolderPath's
   *  `tell: false`), and the reads the app does by themselves stay quiet
   *  until the NEWEST reading of the folder fails and the person had asked
   *  for one (MRK-397). */
  onRootOpenFailed?: (error: unknown, rootId: string, again: boolean) => void;
}

/** MRK-108's name for the shared unsaved-tab record: MRK-131 moved the
 *  definition — and the scan/write/final-scan rules — to close-unsaved-tabs.ts,
 *  where the tab-bar bulk close runs the very same code. The fields are
 *  unchanged; `rootName`/`rootId` group the confirmation list by workspace
 *  identity (see groupUnsavedRootTabs). */
export type UnsavedRootTab = UnsavedTab;

/** MRK-108 F6: one confirmation group per root IDENTITY (id/path), never per
 *  name — two roots both named `notes` are two groups. A group's label is
 *  its root name; when names collide, the distinguishing root path takes its
 *  place (`rootPathOf` answers it; without one the name stands, and the
 *  groups stay separate either way). MRK-135: `files` is the group's list
 *  through `formatUnsavedTabList` — the tab bar bulk close's labelling — so
 *  one entry per file identity (twins of the same file in two panes once)
 *  and same-named files inside the group labelled with their parent folder,
 *  never a bare name repeated. */
export interface UnsavedRootGroup {
  label: string;
  files: string;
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
      files: formatUnsavedTabList(group),
    };
  });
}

interface ColdStartDeps {
  /** Reopen the saved folders (resolves once every one has an outcome). */
  restoreOpenRoots: () => Promise<unknown>;
  /** Put the unsaved text of a page that ended in its tabs, before one of them
   *  is read from the disk. */
  giveBackUnsaved?: () => Promise<void>;
  /** The saved folders are final: settle the tab session and activate. */
  settleSession: () => void;
  /** The files of the command line, if any. */
  openStartupFiles: () => Promise<void>;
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
    await deps.giveBackUnsaved?.();
  } catch {
    // The error can quote the text.
    console.error("Could not give the unsaved text back");
  }
  try {
    deps.settleSession();
  } catch (e) {
    console.warn("Could not settle the saved tabs:", e);
  }
  try {
    await deps.openStartupFiles();
  } catch {
    // No args or command not available
  }
}

/** The names of an absolute path. A folder that ends in a slash (`D:/`, `/`) gives
 *  two of them when a path is joined to it. */
const namesOf = (path: string) => path.replace(/\/+/g, "/").replace(/\/$/, "").split("/");

/** `path` from `folder`, both absolute: empty for the folder itself, and null for
 *  what is not in it. Drives and shares do not tell capital letters from small ones. */
export function pathFrom(folder: string, path: string): string | null {
  const top = namesOf(folder);
  const names = namesOf(path);
  const isWindows = /^[a-z]:/i.test(folder) || /^\/\/[^/]/.test(folder);
  const isSame = (a: string, b: string | undefined) => a === b || (isWindows && a.toLowerCase() === b?.toLowerCase());
  return top.every((name, i) => isSame(name, names[i])) ? names.slice(top.length).join("/") : null;
}

const joined = (folder: string, path: string) => path ? `${folder}/${path}` : folder;

export function createFolder(deps: FolderDeps) {
  const questions = createOpenQuestions();
  const { rootPaths, setRootPaths, state, watcher, openedFolders: openedFoldersOf, onRootClosed, onDocumentsBack, onWrote, onFileRenamed, onTrashed, confirmUnsavedRootClose, onRootCloseSaveFailed, onRootCloseRefused, saveFailures, confirmDropText, onRootOpened, onRootOpenFailed } = deps;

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

  // Where each folder closed since the start was. Text typed while its folder was
  // closing keeps its tab, and is still the text of that file (MRK-278).
  const closedRoots = new Map<string, string>();
  /** The place of a folder, open or closed: only the person saves in a closed one. */
  const rootPathOf = (rootId: string) => rootPaths().get(rootId) ?? closedRoots.get(rootId);

  // Where each folder really is: one can be opened through a link of the disk, and
  // then the system and the other folders call its files by another name.
  // A link can lead elsewhere later: the answer is of now, and nobody keeps it when
  // the folder closes.
  const realFolders = new Map<string, string>();
  type RealFolders = ReadonlyMap<string, string>;
  const realFolder = (path: string, real: RealFolders = realFolders) => real.get(path) ?? path;
  /** The last question about each folder: an answer to an older one says nothing. */
  const realQuestions = new Map<string, object>();
  async function findRealFolder(path: string): Promise<string | undefined> {
    const question = {};
    realQuestions.set(path, question);
    let real: string | undefined;
    try {
      const found = await invoke<{ path: string; exists: boolean } | null>("reply_link_destination", { roots: [path], base: 0, links: [path], approved: [] });
      if (found?.exists) real = found.path.replace(/\\/g, "/");
    } catch {
      // Nobody can tell: the text of the path is what there is.
    }
    if (realQuestions.get(path) === question) {
      if (real === undefined) realFolders.delete(path);
      else realFolders.set(path, real);
    }
    return real;
  }
  function forgetRealFolder(path: string): void {
    realFolders.delete(path);
    realQuestions.delete(path);
  }
  /** The folders that are open now. Only when there is another one to compare with. */
  function findRealFolders(paths: string[]): void {
    for (const path of realQuestions.keys()) if (!paths.includes(path)) forgetRealFolder(path);
    if (paths.length < 2) return;
    for (const path of paths) if (!realQuestions.has(path)) void findRealFolder(path);
  }
  /** Before a rename, a move or a delete, which look for the same file in the other
   *  folders, the closed ones too. A disk that does not answer does not hold them:
   *  then its folder is known by the text of its path alone. What is known now does
   *  not change with a later answer. */
  function lookAtRealFolders(): RealFolders | Promise<RealFolders> {
    const folders = [...new Set(everyRoot().values())];
    return folders.length < 2 ? new Map<string, string>() : askInTime(folders);
  }
  async function askInTime(folders: readonly string[]): Promise<RealFolders> {
    const late = new Set(folders);
    // What this question found: another one can run, and count as the last.
    const found = new Map<string, string>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all(folders.map(async (path) => {
        const real = await findRealFolder(path);
        late.delete(path);
        if (real !== undefined) found.set(path, real);
      })),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, REAL_FOLDER_LIMIT_MS); }),
    ]);
    clearTimeout(timer);
    for (const path of late) realFolders.delete(path);
    const known = new Map(found);
    // A closed folder is asked about again when it opens.
    const open = new Set(rootPaths().values());
    for (const path of folders) if (!open.has(path)) forgetRealFolder(path);
    return known;
  }
  const everyRoot = () => new Map([...closedRoots, ...rootPaths()]);
  /** `path` through the innermost folder that has it. A folder itself is taken from
   *  the one above: a link that gets another name is not the folder it leads to. */
  function realPathOf(path: string, folders?: RealFolders): string {
    let real = path;
    let depth = 0;
    for (const folder of everyRoot().values()) {
      const inside = pathFrom(folder, path);
      if (!inside || namesOf(folder).length <= depth) continue;
      depth = namesOf(folder).length;
      real = joined(realFolder(folder, folders), inside);
    }
    return real;
  }
  /** `path` from the open folder at `folder`, by its text or by its real place. */
  const placeIn = (folder: string, path: string, real?: RealFolders) =>
    pathFrom(folder, path) ?? pathFrom(realFolder(folder, real), realPathOf(path, real));
  /** Is `path` the file or the folder at `top`, or in it, also by another name? */
  const isAt = (top: string, path: string, real?: RealFolders) =>
    pathFrom(top, path) !== null || pathFrom(realPathOf(top, real), realPathOf(path, real)) !== null;

  /** The open folders whose tree has one of these absolute paths, or is in one of
   *  them: a folder stands for all in it. One event can have thousands of paths, so
   *  each one only looks up the folders above it. `names` tells whether they name a
   *  file of an open folder, or a folder above it. */
  function changedIn(paths: readonly string[]): { rootIds: string[]; names: (file: QualifiedPath) => boolean } {
    const found = new Set<string>();
    /** The folders at each place, by its text and by where it really is. */
    const at = new Map<string, Set<string>>();
    /** The real place of the folders that a link opened, by its text. */
    const linked = new Map<string, string>();
    for (const [rootId, path] of rootPaths()) {
      const [text, real] = [normalizeEventPath(path), normalizeEventPath(realFolder(path))];
      for (const place of [text, real]) at.set(place, (at.get(place) ?? new Set()).add(rootId));
      linked.set(text, real);
    }
    const named = new Set<string>();
    /** Finds the folders above `path`; the innermost one tells its real name. */
    const climb = (path: string): string | undefined => {
      named.add(path);
      let real: string | undefined;
      for (let place = path; ; place = parentOf(place)) {
        for (const rootId of at.get(place) ?? []) found.add(rootId);
        // A folder itself is taken from the one above, as in `realPathOf`.
        if (real === undefined && place !== path && linked.has(place)) real = linked.get(place)! + path.slice(place.length);
        if (!place) return real;
      }
    };
    /** The paths themselves, by the text and by the real place. */
    const places: string[] = [];
    for (const path of paths) {
      const plain = normalizeEventPath(path);
      places.push(plain);
      const real = climb(plain);
      if (real === undefined || real === plain) continue;
      places.push(real);
      climb(real);
    }
    // A folder above an open one changed.
    for (const [place, rootIds] of at) {
      for (let above = place; ; above = parentOf(above)) {
        if (named.has(above)) for (const rootId of rootIds) found.add(rootId);
        if (!above) break;
      }
    }
    let matches: ((path: string) => boolean) | undefined;
    return {
      rootIds: [...rootPaths().keys()].filter((rootId) => found.has(rootId)),
      names({ path, rootId }) {
        const file = `${rootPaths().get(rootId)}/${path}`;
        // A disk can take two ways to write a name for one, and the event has the one
        // of the disk. A file too many costs one question to the disk.
        const loose = (path: string) => path.normalize("NFC").toLowerCase();
        matches ??= pathMatcher(places.map(loose)).matches;
        return matches(loose(file)) || matches(loose(realPathOf(file)));
      },
    };
  }
  const rootsWith = (paths: readonly string[]) => changedIn(paths).rootIds;
  /** The paths of an event from each open folder that has them, by the path of the
   *  folder. `whole` when one is there by another name only (a link, also one that was
   *  opened inside it), or is the folder itself or one above it. Nothing for an event with many paths: to ask about each
   *  file once costs less then. */
  function placesOf(paths: readonly string[]): Map<string, { files: string[]; whole: boolean }> | undefined {
    if (paths.length > 100) return undefined;
    const places = new Map<string, { files: string[]; whole: boolean }>();
    /** Each open folder above a link that was opened, and where the link leads. */
    const through: { root: string; real: string }[] = [];
    for (const link of everyRoot().values()) {
      const real = realFolder(link);
      if (pathFrom(link, real) === "") continue;
      for (const root of rootPaths().values()) if (pathFrom(root, link)) through.push({ root, real });
    }
    const placeOf = (root: string) => {
      const place = places.get(root) ?? { files: [], whole: false };
      places.set(root, place);
      return place;
    };
    for (const path of paths) {
      for (const rootId of rootsWith([path])) {
        const root = rootPaths().get(rootId)!;
        const inside = pathFrom(root, path);
        if (inside) placeOf(root).files.push(inside);
        else placeOf(root).whole = true;
      }
      for (const { root, real } of through) {
        if (pathFrom(root, path)) continue;
        const names = [path, realPathOf(path)];
        if (names.some((name) => pathFrom(real, name) !== null || pathFrom(name, real) !== null)) placeOf(root).whole = true;
      }
    }
    return places;
  }

  /** A text of an earlier page is of a folder that did not open in this one. */
  function adoptClosedRoot(rootId: string, path: string): void {
    if (!rootPaths().has(rootId)) closedRoots.set(rootId, path);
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
      findRealFolders([...next.values()]);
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

  // The opened folders are the expanded ones: the host's expansion store
  // is the one truth, and every read sends its current list, so a reload,
  // an option change or a change on the disk keeps an expanded folder
  // read and a collapsed one frees its children. The tree sets the
  // expansion before it calls these, so the read below already sees it.
  function readRoot(rootId: string, rootPath: string, hidden: boolean, respect: boolean): Promise<FSEntry[]> {
    return readTree(rootPath, hidden, respect, openedFoldersOf?.(rootId) ?? []);
  }
  /** An unread folder was opened (expansion already set): read the root
   *  again so its first level comes. */
  async function openUnreadFolder(rootId: string, _path: string): Promise<void> {
    if (!rootPaths().has(rootId)) return;
    await refreshRoot(rootId);
  }
  /** The same tree, where each folder that was read only because it was open, and that
   *  `isClosed`, is `unread` again and has no memory of what is inside. */
  function closeOnDemand(entries: FSEntry[], isClosed: (path: string) => boolean): FSEntry[] {
    let changed = false;
    const next = entries.map((entry) => {
      if (entry.onDemand && isClosed(entry.path)) {
        changed = true;
        return { ...entry, children: undefined, onDemand: undefined, unread: true };
      }
      const children = entry.children && closeOnDemand(entry.children, isClosed);
      if (children === entry.children) return entry;
      changed = true;
      return { ...entry, children };
    });
    return changed ? next : entries;
  }

  /** The person closed `path` ("" is "Collapse all"): no look at the disk. A folder
   *  inside of it that is still marked as open is read with it when it opens again. */
  function collapseOnDemand(rootId: string, path: string): void {
    const root = state.rootsList().find((candidate) => candidate.id === rootId);
    if (!root) return;
    const entries = closeOnDemand(root.entries, (closed) => path === "" || closed === path);
    if (entries !== root.entries) state.updateRootEntries(rootId, entries);
  }

  /** Opens `path` as a workspace. With `tell: false` the caller answers for
   *  itself — it tells the person about the file or the link whose folder
   *  this is (dnd.ts, an outside file, a recent file, a link): a folder that
   *  then does not open says nothing on top of what the caller says
   *  (MRK-397). Without the option the notice of the folder is the one
   *  notice of the action. */
  async function openFolderPath(path: string, { tell = true }: { tell?: boolean } = {}): Promise<boolean> {
    return (await openRootPath(path, { tell })) === "opened";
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
    { restore = false, tell = true }: { restore?: boolean; tell?: boolean } = {},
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

    /** The documents of this folder that stayed open without it. */
    const back = new Set<string>();
    try {
      state.setLoading(true);
      const read = () => readRoot(path, path, state.showHiddenEntries(), state.respectGitignore());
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
        for (const { tab } of openCopiesWhere(state.paneManager.panes(), (each) => each.rootId === path)) {
          back.add(`${path}/${tab.filePath}`);
        }
      });
      if (!applied) {
        if (overtaken === "opened") select();
        return overtaken ?? "failed";
      }

      select();
      state.setSidebarVisible(true);
      state.pushRecentFolder(path);
      onRootOpened?.(path);
      return "opened";
    } catch (e) {
      if (e === rootUpdateRejected) {
        // The registry refused the snapshot of a folder the person chose: it
        // did not open either, and the person hears it with the same notice.
        // A restore keeps its entry silently, as the branch below; a caller
        // that tells about the file itself passes `tell: false`.
        if (!restore && tell) onRootOpenFailed?.(new Error("Could not update MCP workspaces"), path, false);
        return "rejected";
      }
      const missing = restore
        ? (e as { missingRoot?: boolean }).missingRoot === true
        : isNotFound(e);
      // A root that vanished between sessions is expected during a restore:
      // drop it from the list without surfacing an error the user cannot act on.
      if (!restore) {
        console.error("Failed to open directory:", e);
        // MRK-397: the person chose this folder; one notice names it and says
        // why in plain words. The screen stays as it was: no root was touched.
        // A caller that tells about a file or a link itself passed `tell:
        // false`: it says what the person heard before this notice
        // existed, and the folder adds nothing.
        if (tell) onRootOpenFailed?.(e, path, false);
      } else if (!missing) console.warn("Could not reopen a saved folder:", e);
      return missing ? "missing" : "failed";
    } finally {
      state.setLoading(false);
      if (back.size > 0) {
        // A pane that loads is not read again.
        flush();
        onDocumentsBack?.([...back]);
      }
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

  /** The tree of `rootId` was read again: the file on the screen of `pane` leaves it
   *  when it is not in there and the disk says that it is gone. */
  async function judgeShown(pane: PaneStore, shown: FSEntry | null, rootId: string, entries: FSEntry[], wasUnsaved: () => boolean): Promise<void> {
    const rootPath = rootPaths().get(rootId);
    // Not in the fresh tree: `clearWhenGone` asks the disk, which is the
    // only answer that counts — under an unread folder the tree has not
    // looked, and a file deleted for real is gone even there.
    if (!shown?.path || !rootPath || documentRootId(pane) !== rootId || findEntryInTree(entries, shown.path)) return;
    const before = pane.savedContent();
    await clearWhenGone(pane, shown, {
      rootId, rootPath,
      isListed: () => !!state.findEntryByPath(shown.path, rootId),
      // One that was saved while the disk was asked is there again.
      keeps: () => wasUnsaved() || holdsUnsavedText(pane) || pane.savedContent() !== before || !rootPaths().has(rootId),
    });
  }

  /** The newest read of each root, so an overtaken read can wait for
   *  it and answer as it does. */
  const inflightReads = new Map<string, Promise<boolean>>();

  /** Folders whose reading the person asked for (Refresh Workspace, an
   *  option) and whose answer has not come yet. The one notice of a failed
   *  reading goes with the outcome of the NEWEST read of the folder, whichever
   *  request that read answers: an overtaken read never tells by itself, and a
   *  request answered by a newest read that worked is silent (MRK-397). */
  const readsAsked = new Set<string>();

  /** Changed paths (relative to their root) that a request asked about and
   *  no read has published yet. A request that is overtaken — by another
   *  read, a rename or move, or a folder opening or closing — leaves its
   *  paths here, and the next request for the root asks for them again,
   *  or a whole read that began after them covers them. */
  const pendingChanges = new Map<string, Set<string>>();
  /** Roots that wait for a whole read: an option changed, a folder was opened, the
   *  app renamed. A change on the disk does not take its place with a part of it. */
  const wholeReadsDue = new Set<string>();
  function clearPendingChanges(rootId: string, asked: ReadonlySet<string>): void {
    const pending = pendingChanges.get(rootId);
    if (!pending) return;
    for (const path of asked) pending.delete(path);
    if (pending.size === 0) pendingChanges.delete(rootId);
  }

  /** One read of a root. The last request wins: every read supersedes
   *  the ones still in flight, so an older answer (without a folder
   *  opened since, or with an option that has changed) never publishes
   *  over a newer one. An overtaken read waits for the newest read of
   *  the root and answers as it does — and tells nothing by itself. With
   *  `told`, the person asked for a reading of this root (Refresh
   *  Workspace, an option): if the newest read of it then fails, that
   *  one tells, once, whoever asked for it — including a read the app
   *  did by itself after a change on the disk, when a person's ask is
   *  still unanswered; a newest read that worked tells nothing. */
  function refreshRootOnce(rootId: string, includeHiddenEntries: boolean, respectGitignore: boolean, told = false): Promise<boolean> {
    const rootPath = rootPaths().get(rootId);
    if (!rootPath) {
      readsAsked.delete(rootId);
      pendingChanges.delete(rootId);
      return Promise.resolve(false);
    }
    // The paths asked about before this whole read: it began after them,
    // so publishing it covers them.
    const askedPending = new Set(pendingChanges.get(rootId) ?? []);
    wholeReadsDue.add(rootId);
    // The ask outlives this read: the newest read answers for it.
    if (told) readsAsked.add(rootId);
    // Pin the per-doc target BEFORE the await so the cleanup below
    // writes to the same pane that observed the stale selectedFile.
    // The AppState proxy resolves `paneManager.activePane()` on each
    // call — if the user flips panes mid-read, naive `state.setHtml`
    // would clear the wrong pane's preview. See wiki Round 4 Lesson 6.
    const targetPane = state.paneManager.activePane();
    supersedeTreeReads(rootId);
    const generation = treeGeneration(rootId);
    const wasUnsaved = showsOneUnsavedNow(targetPane);
    let promise!: Promise<boolean>;
    promise = (async (): Promise<boolean> => {
      try {
        const read = await readRoot(rootId, rootPath, includeHiddenEntries, respectGitignore);
        // Superseded by a newer read, a rename or move that finished
        // while this read was in flight (or by closing the root):
        // publish nothing, clear nothing.
        if (generation !== treeGeneration(rootId)) {
          const newest = inflightReads.get(rootId);
          return newest && newest !== promise ? await newest : false;
        }
        // The person can have closed a folder while it was read.
        const open = new Set(openedFoldersOf?.(rootId));
        const entries = closeOnDemand(read, (path) => !open.has(path));
        const shown = targetPane.selectedFile();
        state.updateRootEntries(rootId, entries);
        wholeReadsDue.delete(rootId);
        clearPendingChanges(rootId, askedPending);
        await judgeShown(targetPane, shown, rootId, entries, wasUnsaved);
        // The newest read answered: whatever the person had asked is told
        // by this success — by saying nothing.
        readsAsked.delete(rootId);
        return true;
      } catch (e) {
        console.error("Failed to refresh root:", e);
        // The notice belongs to the newest reading: one overtaken by a newer
        // read (or by the folder being closed and reopened) answers as that
        // one does — false when it failed — and tells nothing by itself: the
        // newest one answers for the person's ask, whoever asked for it.
        if (generation !== treeGeneration(rootId)) {
          const newest = inflightReads.get(rootId);
          if (newest && newest !== promise) await newest.catch(() => false);
          return false;
        }
        // The newest read failed: it tells once, and only if the person
        // asked for a reading — in the words of a reading, not an opening
        //.
        if (readsAsked.delete(rootId)) onRootOpenFailed?.(e, rootId, true);
        return false;
      }
    })();
    inflightReads.set(rootId, promise);
    return promise;
  }

  /** Reads the tree of an open folder again, with the values of the
   *  options as they are now. */
  function refreshRoot(rootId: string): Promise<boolean> {
    return refreshRootOnce(rootId, state.showHiddenEntries(), state.respectGitignore());
  }

  /** The changed paths relative to `rootId`, by the text of the root and
   *  by where it really is (a root opened by a link). `whole` when a path
   *  is the root itself or one above it: no relative path names it. */
  function relativeChangesFor(rootId: string, paths: readonly string[]): { changed: string[]; whole: boolean } {
    const root = rootPaths().get(rootId);
    if (!root) return { changed: [], whole: true };
    const rootText = normalizeEventPath(root);
    const real = normalizeEventPath(realFolder(root));
    const changed = new Set<string>();
    let whole = false;
    for (const raw of paths) {
      const plain = normalizeEventPath(raw);
      const candidates = [plain, realPathOf(plain)];
      let found: string | null = null;
      for (const candidate of candidates) {
        found = pathFrom(rootText, candidate) ?? pathFrom(real, candidate);
        if (found !== null) break;
      }
      if (found !== null) {
        if (found === "") whole = true;
        else changed.add(found);
        continue;
      }
      if (candidates.some((candidate) => pathFrom(candidate, rootText) !== null || pathFrom(candidate, real) !== null)) {
        whole = true;
      }
    }
    return { changed: [...changed], whole };
  }

  /** One partial read of a root after a change on the disk: only the
   *  folders holding a changed path are re-read, and the answer is put
   *  in the tree the page has. Anything the answer cannot say safely
   *  (`whole`, a command failure, a folder the page does not have or
   *  has `unread`) falls back to a whole read, as `refreshRootOnce`
   *  does. The paths asked about go into `pendingChanges` first, so an
   *  overtaken request loses nothing. */
  function refreshRootChanges(rootId: string, changed: readonly string[]): Promise<boolean> {
    const rootPath = rootPaths().get(rootId);
    if (!rootPath) {
      readsAsked.delete(rootId);
      pendingChanges.delete(rootId);
      return Promise.resolve(false);
    }
    const pending = pendingChanges.get(rootId) ?? new Set<string>();
    for (const path of changed) pending.add(path);
    pendingChanges.set(rootId, pending);
    const asked = new Set(pending);
    const targetPane = state.paneManager.activePane();
    supersedeTreeReads(rootId);
    const generation = treeGeneration(rootId);
    const wasUnsaved = showsOneUnsavedNow(targetPane);
    let promise!: Promise<boolean>;
    promise = (async (): Promise<boolean> => {
      let answer: Awaited<ReturnType<typeof readTreeChanges>>;
      try {
        answer = await readTreeChanges(
          rootPath,
          state.showHiddenEntries(),
          state.respectGitignore(),
          openedFoldersOf?.(rootId) ?? [],
          [...asked],
        );
      } catch (e) {
        console.error("Failed to refresh root:", e);
        if (generation !== treeGeneration(rootId)) {
          const newest = inflightReads.get(rootId);
          if (newest && newest !== promise) await newest.catch(() => false);
          return false;
        }
        return refreshRootOnce(rootId, state.showHiddenEntries(), state.respectGitignore());
      }
      if (generation !== treeGeneration(rootId)) {
        const newest = inflightReads.get(rootId);
        return newest && newest !== promise ? await newest : false;
      }
      const current = state.rootsList().find((candidate) => candidate.id === rootId)?.entries;
      const applied = current ? applyTreeChanges(current, answer) : null;
      if (applied === null) {
        return refreshRootOnce(rootId, state.showHiddenEntries(), state.respectGitignore());
      }
      const open = new Set(openedFoldersOf?.(rootId));
      const entries = closeOnDemand(applied, (path) => !open.has(path));
      const shown = targetPane.selectedFile();
      if (entries !== current) state.updateRootEntries(rootId, entries);
      clearPendingChanges(rootId, asked);
      await judgeShown(targetPane, shown, rootId, entries, wasUnsaved);
      return true;
    })();
    inflightReads.set(rootId, promise);
    return promise;
  }

  /** The roots of a change on the disk, each read the cheap way when the changed
   *  paths name places in it. Whole when they do not, or when a whole read is due. */
  async function refreshChangedRoots(paths: readonly string[], rootIds = changedIn(paths).rootIds): Promise<void> {
    await Promise.allSettled(rootIds.map((rootId) => {
      const { changed, whole } = relativeChangesFor(rootId, paths);
      return !whole && changed.length > 0 && !wholeReadsDue.has(rootId) ? refreshRootChanges(rootId, changed) : refreshRoot(rootId);
    }));
  }

  /**
   * Re-read every workspace root from disk, with the values given
   * (the option toggles pass the new one). The newest read of each
   * root wins, and uses the newest values: an overtaken call waits
   * for it, as `refreshRootOnce` does. With `told` the person asked
   * for this (Refresh Workspace, an option): each root whose read
   * fails tells it once, and the tree of the roots that did not
   * answer stays as it was.
   */
  async function refreshAllRoots({
    includeHiddenEntries = state.showHiddenEntries(),
    respectGitignore = state.respectGitignore(),
    told = false,
  } = {}) {
    await Promise.allSettled(Array.from(rootPaths().keys()).map((rootId) =>
      refreshRootOnce(rootId, includeHiddenEntries, respectGitignore, told),
    ));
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
      return await updateRoots((next, wanted) => {
        const path = next.get(rootId);
        if (path) closedRoots.set(rootId, path);
        next.delete(rootId);
        wanted.delete(rootId);
      }, (next) => {
        supersedeTreeReads(rootId);
        // A pending ask for a reading died with the folder: no notice is
        // owed for a root that is not open any more.
        readsAsked.delete(rootId);
        // A reopen reads the whole folder, so its changes need no keeping.
        pendingChanges.delete(rootId);
        wholeReadsDue.delete(rootId);
        // The expansion store prunes the closed root itself (AppShell).
        state.removeRoot(rootId);
        if (next.size === 0) void watcher.destroy();
        if (!next.has(rootId)) {
          if (cleanOnly) closeCleanRootTabs(rootId, writtenContents);
          else onRootClosed?.(rootId, pane);
        }
      });
    } catch (e) {
      if (e === rootUpdateRejected) {
        if (onRootCloseRefused) onRootCloseRefused(e, rootId);
        else console.error("Could not close workspace: MCP authorization update failed");
      } else {
        console.error("Could not close workspace: MCP authorization update failed");
      }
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
        // MRK-109/129: what is open now decides. A folder that ended
        // opening, or was opened again, between the loop and this step
        // stays in the list and is not told as closed by the user; a
        // restore still in flight for one that never published is still
        // kept out by `closedByUser` below.
        if (rootPaths().has(rootId)) continue;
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
  // The dirty scan, the write rules and the final-scan loop live in
  // close-unsaved-tabs.ts (MRK-131 extracted them so the tab bar's bulk
  // close runs the very same code); this block keeps the workspace-close
  // wiring around it.

  function reportSaveFailure(error: unknown, tab: UnsavedRootTab): void {
    if (onRootCloseSaveFailed) onRootCloseSaveFailed(error, tab);
    else console.error("Failed to save before closing the workspace:", error);
  }

  /** The tabs of a closed folder go away: the document that takes their place is
   *  not one that the person chose (MRK-202). */
  function sweepTabs(pane: PaneStore, tabIds: string[], discard = false): void {
    state.withoutNavHistory(() => pane.tabs.closeTabs(tabIds, { discard }));
  }

  /** MRK-108 round 2 (F3 + the close step): the gesture closes the tabs of
   *  the SNAPSHOT roots in EVERY current pane, synchronously. The caller runs
   *  it in the same turn as the final scan that found nothing dirty — no
   *  await between the two — so no edit can slip in after the scan and
   *  before the close. The panes are read live here: tabs a collapse merged
   *  into the survivor go with the root, and a root opened meanwhile is not
   *  in the snapshot, so its tabs (and the root itself) stay.
   *
   *  MRK-170: one close per pane, with the tabs of every root. The tab store
   *  reads its list and active tab as of the last flush, so a second close in
   *  the same turn would still see the tabs the first one removed and could
   *  leave one of them on screen. */
  function closeSnapshotRootTabs(rootIds: readonly string[], discard = false): void {
    for (const pane of state.paneManager.panes()) {
      const tabs = pane.tabs.tabs();
      sweepTabs(pane, rootIds.flatMap((rootId) =>
        tabs.filter((tab) => tab.rootId === rootId).map((tab) => tab.id)), discard);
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
      if (clean.length > 0) sweepTabs(pane, clean);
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
    const wanted = new Set(rootIds);
    const rootsGesture: UnsavedCloseScanDeps = {
      panes: () => state.paneManager.panes(),
      // MRK-108 round 2 (the F1/F2 class): the scans read LIVE state — every
      // tab of the snapshot roots in EVERY current pane, no stored pane
      // reference. A pane collapsed during the gesture merged its tabs into
      // the survivor, and the survivor is in the list; a tab edited after an
      // earlier scan is dirty HERE.
      scanPanes: () => state.paneManager.panes(),
      inSnapshot: (tab) => wanted.has(tab.rootId),
      rootPathOf: (tab) => rootPaths().get(tab.rootId),
      rootNameOf: getPathName,
      // A workspace close never lists a destinationless tab: the scratch
      // sentinel is not in rootPaths, and the shared scan skips what has no
      // path when listDestinationless is off.
      listDestinationless: false,
      reportSaveFailure,
      disk: documentDisk,
      closeSnapshot: ({ discard }) => closeSnapshotRootTabs(rootIds, discard),
    };
    if (!confirmUnsavedRootClose) {
      // Without a wired prompt the only safe answer is "abort": closing
      // without asking is what silently discards the edits (the defect
      // MRK-108 fixes), so a misconfigured host closes nothing rather than
      // lose work. The scan comes first — a close with nothing unsaved still
      // proceeds.
      if (scanUnsavedTabs(rootsGesture).length > 0) {
        console.warn("Workspace close refused: unsaved tabs and no close prompt wired");
        return "abort";
      }
      closeSnapshotRootTabs(rootIds);
      return "proceed";
    }
    return runSharedUnsavedCloseGesture(
      { ...rootsGesture, confirm: confirmUnsavedRootClose },
      writtenContents,
    );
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

  /** Saves the document of the active pane (the Save command), or the one of
   *  `target` (the autosave), which may be in the background. */
  async function handleEditorSave(target?: AutosaveTarget) {
    if (!target) return await saveShownDocument(state.paneManager.activePane());
    const tab = target.pane.tabs.getTab(target.tabId);
    if (!tab?.filePath) return;
    await saveTab(refOf({ pane: target.pane, tab }), "autosave");
  }

  /** Whether the autosave leaves the text of `target` alone for now. */
  function keepsFromAutosave({ pane, tabId }: AutosaveTarget): boolean {
    const tab = pane.tabs.getTab(tabId);
    if (!tab?.filePath) return false;
    // The person closed its folder: the autosave goes on when it is open again.
    if (!rootPaths().has(tab.rootId) && closedRoots.has(tab.rootId)) return true;
    const path = absolutePath(refOf({ pane, tab }));
    trashVersion();
    return questions.isOpen(path) || trashed.has(path);
  }

  /** The open documents the person moved to the Trash, or is moving there. A read
   *  that starts later and finds the file ends it, and so does a write of ours. */
  const trashed = new Map<string, "going" | "gone">();
  const [trashVersion, setTrashVersion] = createSignal(0);
  function setTrashed(paths: Iterable<string>, how: "going" | "gone" | null): void {
    let changed = false;
    for (const path of paths) {
      if (trashed.get(path) === (how ?? undefined)) continue;
      changed = true;
      if (how) trashed.set(path, how);
      else trashed.delete(path);
    }
    if (changed) setTrashVersion((value) => value + 1);
  }

  /** The file of the tab is in the Trash. */
  const isInTrash = (ref: Pick<TabRef, "rootId" | "path">) => (trashVersion(), trashed.get(absolutePath(ref)) === "gone");

  /** Takes the tabs of `pane` with unsaved text when a read of the tree begins, and
   *  tells whether the pane shows one of them. The save of each one can make its
   *  file again after the tree was read, and the person can show another tab
   *  meanwhile: only these are not judged by that tree (MRK-259). A rename gives a
   *  tab another id, and ends that read (`supersedeTreeReads`). */
  function showsOneUnsavedNow(pane: PaneStore): () => boolean {
    const tabs = openCopiesWhere([pane], () => true).filter((copy) => copy.unsaved).map(refOf);
    return () => tabs.some((tab) => isTab(tab, pane, pane.tabs.activeTabId() ?? ""));
  }

  const absolutePath = ({ rootId, path }: Pick<TabRef, "rootId" | "path">) => `${rootPathOf(rootId)}/${path}`;

  /** Saves the text a tab holds now, shown or not: the Save command, the autosave
   *  and "Try again" of its notice. Null when there was nothing to save.
   *
   *  The disk is read first, and nothing is written over the text of somebody
   *  else (MRK-198): the tab is held, and the person chooses. A text that a write
   *  of ours was to replace is written only over what we left there (MRK-186).
   *  Between that read and the write there is only the way to the backend and the
   *  writes that wait there: a change in that moment is still replaced.
   *
   *  `by`: the autosave and the Save command replace only the text this one was
   *  typed over: what was saved from another tab stays, and the notice asks
   *  (MRK-256). An answer to a notice also replaces that. */
  async function saveTab(ref: TabRef, caller: SaveCaller = "answer"): Promise<SaveResult | null> {
    const by = caller === "look" ? "answer" : caller;
    // A rename, or a move to the other pane, can change the tab meanwhile.
    const live = { ...ref };
    waiting.add(live);
    try {
      let known: string | undefined;
      for (;;) {
        const copy = copyOf(state.paneManager.panes(), live, known);
        const rootPath = copy && rootPathOf(copy.tab.rootId);
        if (!copy || copy.inTransition || !rootPath) return null;
        if (by === "autosave" && !rootPaths().has(copy.tab.rootId)) return null;
        Object.assign(live, refOf(copy));
        const { text } = copy;
        known = text;
        if (!copy.unsaved) {
          // Its answer decides: the last saved text is about to change.
          const own = running((other) => isTab(other, live.pane, live.tabId));
          if (own.length > 0) {
            await Promise.all(own);
            continue;
          }
        }
        const doubt = doubtOf(copy);
        const inDoubt = doubt?.texts.includes(text) ?? false;
        if (!copy.unsaved && !inDoubt && !copy.held) return null;
        if (caller === "look" && copy.asItCame && !copy.held) return null;
        if (!inDoubt && !copy.held) {
          const result = await saveEdit(live, copy, by);
          if (result === "again") continue;
          return result;
        }

        // A write that did not end, also the one of the other pane, may still
        // change what the disk has.
        const others = running((other) => isSameFile(other, live));
        if (others.length > 0) {
          await Promise.all(others);
          continue;
        }
        const path = `${rootPath}/${live.path}`;
        const asked = questions.count(path);
        const found = await documentDisk.read(path);
        // The person typed, or the tab was renamed, during the read.
        const now = copyOf(state.paneManager.panes(), live, text);
        if (now?.held && now.saved === copy.saved && "text" in found && found.text === text) {
          release(now, text);
          return "saved";
        }
        if (now?.held !== copy.held || now?.text !== text || now.saved !== copy.saved || now.pane !== copy.pane || now.tab.id !== copy.tab.id) continue;
        if (now.held && "text" in found && found.text === textBeforeHold(now)) {
          letGo(now, found.text);
          // Read by the next turn, which saves it as any other edit.
          flush();
          continue;
        }
        if (!now.held && "text" in found && isLeftover(found.text, live, doubt)) {
          if (isAsked(path, asked)) return null;
          return await writeTab({ ...live }, rootPath, text);
        }
        return keepBoth(now, found);
      }
    } finally {
      waiting.delete(live);
    }
  }

  /** A question about the file is open, or opened after `count` was taken: its
   *  answer decides about the text (open-questions.ts). */
  const isAsked = (path: string, count: number) => questions.isOpen(path) || questions.count(path) !== count;

  /** Who asks for a save: "answer" is a button of the notice. */
  type SaveRequest = "autosave" | "command" | "answer";
  /** "look": nobody did. A held tab only learns what the disk has now, and one
   *  that is held no more is saved, but not a text that waits for the person. */
  type SaveCaller = SaveRequest | "look";

  /** The place of a save among all of them: an older one is never written after a
   *  newer one of the same tab, whatever the order in which their reads end. */
  let saves = 0;

  /** Saves an edit, `copy`, over the text it was typed over. "again" when the tab
   *  changed during the read in a way that needs another look at it. */
  async function saveEdit(live: TabRef, copy: OpenCopy, by: SaveRequest): Promise<SaveResult | "again" | null> {
    const { text } = copy;
    const order = ++saves;
    const path = absolutePath(live);
    const asked = questions.count(path);
    if (isAsked(path, asked)) return null;
    const writes = writesOf.get(path);
    // Before the read: a disk that takes long to answer is told too.
    const attempt = saveFailures?.begin({ ...live }, text);
    const found = await documentDisk.read(path);
    const now = copyOf(state.paneManager.panes(), live, text);
    const newer = [...writing].filter(([other, write]) => isTab(other, live.pane, live.tabId) && write.order > order);
    if (!now || now.inTransition || !now.unsaved && now.text !== text || isAsked(path, asked) || (by === "autosave" && trashed.has(path))) {
      // Closed, or undone: there is nothing to save any more. Or it waits, for an
      // answer, or for the file: only the person brings it back from the Trash. The
      // read tells when it is there again, also without an event.
      attempt?.dropped();
      return null;
    }
    if (now.held || now.saved !== copy.saved || newer.length > 0 || absolutePath(live) !== path || now.tab.id !== live.tabId) {
      attempt?.dropped();
      await Promise.all(newer.map(([, write]) => write.end));
      return "again";
    }
    // Another tab saved the file during the read, or is saving it: what was read is
    // old. A change of another program is told at once, whatever still runs.
    const isOutside = "text" in found && found.text !== now.saved && found.text !== text && !isFromApp(path, found.text);
    const others = by === "answer" || isOutside ? []
      : running((other) => isSameFile(other, live) && !isTab(other, live.pane, live.tabId));
    if (others.length > 0 || (by !== "answer" && writesOf.get(path) !== writes)) {
      attempt?.dropped();
      await Promise.all(others);
      return "again";
    }
    if ("text" in found) {
      const doubt = doubtOf(now);
      const verdict = decideExternalReload({ disk: found.text, saved: now.saved, current: text });
      if (verdict === "reload" && running((other) => isSameFile(other, live)).length === 0) {
        markSaved(now, text);
        attempt?.saved();
        return "saved";
      }
      const over = verdict !== "hold" || (by === "answer" ? isFromApp(path, found.text) : isOwnWrite(live, found.text));
      if (!over && !isLeftover(found.text, live, doubt)) {
        // Every other tab with text of its own is in the same place.
        const result = keepBoth(now, found, attempt);
        holdBack(path, found);
        return result;
      }
      // What a write that failed left there may have lost its line ends.
      return await writeTab({ ...live }, rootPathOf(live.rootId)!, text, { attempt, raw: over ? found.raw : undefined, order });
    }
    // Deleted by somebody else: the file is made again with the text.
    if (found.missing) return await writeTab({ ...live }, rootPathOf(live.rootId)!, text, { attempt, order });
    return keepBoth(now, found, attempt);
  }

  /** A write of this very tab is on its way, and the disk has all of it, or its
   *  first part. */
  const isOwnWrite = (ref: TabRef, disk: string) =>
    [...writing].some(([other, { text }]) => isTab(other, ref.pane, ref.tabId) && text.startsWith(disk));

  /** The disk has a text that is not ours, or gives none: nothing is written, and
   *  the text of the tab stays there, unsaved, with the notice. */
  function keepBoth(copy: OpenCopy, found: FileOnDisk, attempt?: SaveAttempt): SaveResult {
    const error = "text" in found ? new Error(CHANGED_ELSEWHERE) : found.error;
    console.warn(`Did not save ${copy.tab.filePath}:`, error);
    // Another read that failed says nothing about the disk: only the notice changes.
    if ("text" in found || found.notText) {
      if (!copy.held) {
        forgetBefore(copy);
        befores.add({ ...refOf(copy), text: copy.saved });
        copy.pane.tabs.updateTabContent(copy.tab.id, { held: true });
      }
      if ("text" in found) markSaved(copy, found.text);
      // What we left there is not there any more.
      forgetDoubts(copy);
    }
    (attempt ?? saveFailures?.begin(refOf(copy), copy.text))?.failed(error);
    return { error };
  }

  /** The disk has `text`, which a held tab has, or had when the read began: what
   *  the tab has now is that text, or an ordinary edit of it. */
  function release(copy: OpenCopy, text: string): void {
    markSaved(copy, text);
    forgetBefore(copy);
    copy.pane.tabs.updateTabContent(copy.tab.id, { held: undefined });
    saveFailures?.begin(refOf(copy), text).saved();
  }

  /** The tab is held no more, and its text is an edit of `saved`, which the disk
   *  has: the autosave writes it. */
  function letGo(copy: OpenCopy, saved: string): void {
    markSaved(copy, saved);
    forgetBefore(copy);
    copy.pane.tabs.updateTabContent(copy.tab.id, { held: undefined });
    saveFailures?.clear(refOf(copy));
  }

  /** The last text each held tab saved before it was held. */
  const befores = new Set<TabRef & { text: string }>();

  /** The one of the tab, or the one of the tab it was in the other pane. */
  const beforeOf = (copy: OpenCopy) =>
    [...befores].find((before) => isTab(before, copy.pane, copy.tab.id))
      ?? [...befores].find((before) => isGone(before) && isSameFile(before, refOf(copy)));
  const textBeforeHold = (copy: OpenCopy) => beforeOf(copy)?.text;
  function forgetBefore(copy: OpenCopy): void {
    for (const before of befores) {
      if (isTab(before, copy.pane, copy.tab.id) || (isGone(before) && isSameFile(before, refOf(copy)))) befores.delete(before);
    }
  }

  /** The tabs of the file at `path`, through any open folder. */
  const copiesAt = (path: string) => openCopiesWhere(state.paneManager.panes(), (tab) => absolutePath({ rootId: tab.rootId, path: tab.filePath }) === path)
    .filter((copy) => !copy.inTransition);

  const lastWrites = createLastWrites((path) => running((ref) => absolutePath(ref) === path).length > 0);

  /** Called when a read of a document starts; the function it returns takes the
   *  text that was read, or null. */
  function reading(path: string): (text: string | null) => void {
    const news = lastWrites.reading(path);
    // An older read may have the text from before the Trash.
    const inTrash = trashed.get(path) === "gone";
    return (text) => {
      if (!news(text)) return;
      // What a write that failed left there: only what is there now.
      for (const doubt of doubts) {
        if (absolutePath(doubt) !== path) continue;
        doubt.cuts = text !== null && doubt.cuts.some((cut) => cut.startsWith(text)) ? [text] : [];
      }
      if (text !== null && inTrash) setTrashed([path], null);
    };
  }

  /** How many times the app wrote each file. */
  const writesOf = new Map<string, number>();
  /** The text of each tab when the last read of its file began. Every write
   *  follows a read: what is typed meanwhile is an edit of the text that is written,
   *  also when another tab, a close or the exit writes it. */
  const readWith = new Set<TabRef & { text: string }>();

  /** The app itself left this text in the file, from any tab. */
  function isFromApp(path: string, disk: string): boolean {
    if (lastWrites.isOurs(path, disk)) return true;
    // A write on its way: all of it is there, or its first part.
    return [...writing].some(([ref, write]) => absolutePath(ref) === path && write.text.startsWith(disk));
  }

  const documentDisk: DocumentDisk = {
    read(path) {
      for (const known of readWith) if (isGone(known) || absolutePath(known) === path) readWith.delete(known);
      for (const copy of copiesAt(path)) readWith.add({ ...refOf(copy), text: copy.text });
      const learn = reading(path);
      return readFileOnDisk(path).then((found) => {
        // A read that was refused says nothing about the file.
        if ("text" in found) learn(found.text);
        else if (found.missing || found.notText) learn(null);
        return found;
      });
    },
    isOurs(path, disk) {
      // Each one, also through another open folder: the text of any other tab was
      // not typed over this one.
      const edited = copiesAt(path).filter((copy) => copy.unsaved && !copy.held);
      return isFromApp(path, disk) && edited.length > 0 && edited.every((copy) => copy.saved === disk);
    },
    wrote(path, text) {
      lastWrites.wrote(path, text);
      writesOf.set(path, (writesOf.get(path) ?? 0) + 1);
      for (const known of [...readWith]) {
        if (absolutePath(known) !== path) continue;
        readWith.delete(known);
        const copy = known.text === text ? copyOf([known.pane], known) : undefined;
        // One that still has this very text is marked by its own save.
        if (copy && copy.text !== text) markSaved(copy, text);
      }
      setTrashed([path], null);
      // A document with no tab left keeps no text in memory.
      lastWrites.retain((other) => other === path || copiesAt(other).length > 0);
      onWrote?.(path, text);
    },
    holdBack: (path, found) => holdBack(path, found, true),
    async settled(path) {
      await Promise.all(running((ref) => absolutePath(ref) === path));
    },
    asking: questions.open,
  };

  /** What the disk has, for every tab of the file that has text of its own.
   *  `refused`: a close or the exit just did not write one of them, so it asks now
   *  also about what another tab saved. Otherwise its own next save asks. */
  function holdBack(path: string, found: FileOnDisk, refused = false): void {
    if (!("text" in found) && !found.notText) return;
    for (const copy of copiesAt(path)) {
      if (!copy.unsaved && !copy.held) continue;
      if (!("text" in found)) {
        if (!copy.held) keepBoth(copy, found);
        continue;
      }
      const verdict = decideExternalReload({
        disk: found.text, saved: copy.saved, current: copy.text,
        held: copy.held ? { before: textBeforeHold(copy) } : undefined,
      });
      if (verdict === "reload") release(copy, found.text);
      else if (verdict === "release") letGo(copy, found.text);
      else if (verdict === "hold") {
        // One that came back was not typed here: whoever wrote the file, the person
        // did not see both.
        const ours = !copy.held && !copy.asItCame
          && ((refused ? isOwnWrite(refOf(copy), found.text) : isFromApp(path, found.text)) || isLeftover(found.text, refOf(copy), doubtOf(copy)));
        if (!ours) keepBoth(copy, found);
      }
    }
  }

  /** The files being looked at, and whether they changed again meanwhile. */
  const looking = new Map<string, { again: boolean; isBack: boolean; end: Promise<void> }>();

  /** The watcher saw a change of the file at `path`: the tabs with text of their
   *  own learn it now, not at their next save. Nothing is written. One look at a
   *  time for each file, or an older answer could come after a newer one.
   *  `isBack`: the text came back from a page that ended, and a file that is gone
   *  is told too. */
  async function lookAtDisk(path: string, isBack = false): Promise<void> {
    const current = looking.get(path);
    if (current) {
      current.again = true;
      current.isBack ||= isBack;
      return isBack ? current.end : undefined;
    }
    let finish = () => {};
    const look = { again: true, isBack, end: new Promise<void>((resolve) => { finish = resolve; }) };
    looking.set(path, look);
    try {
      while (look.again) {
        look.again = false;
        // A write of ours that did not end is what the event may be about.
        for (let own = running((ref) => absolutePath(ref) === path); own.length > 0; own = running((ref) => absolutePath(ref) === path)) {
          await Promise.all(own);
        }
        if (!copiesAt(path).some((copy) => copy.unsaved || copy.held)) return;
        const before = saves;
        const found = await documentDisk.read(path);
        // A save that started meanwhile looks at the disk by itself, and its
        // write makes this answer an old one.
        if (saves !== before || running((ref) => absolutePath(ref) === path).length > 0) look.again = true;
        else if (look.isBack && "error" in found && found.missing) {
          for (const copy of copiesAt(path)) if (copy.unsaved) keepBoth(copy, found);
        } else holdBack(path, found);
      }
    } finally {
      looking.delete(path);
      finish();
    }
  }

  /** The editor that shows this tab, where Undo can bring a text back. */
  function editorOf({ pane, tab }: OpenCopy): EditorApi | undefined {
    const editor = (pane as PaneStore & { editorApi?: EditorApi }).editorApi;
    return pane.tabs.activeTabId() === tab.id && editor?.holdsDocument(tab.id) ? editor : undefined;
  }

  /** True when no text of `copies` is lost by replacing it: an editor shows it, or
   *  the person accepts. `accepted` has the texts they were asked about. */
  async function mayDrop(copies: () => OpenCopy[], accepted: Set<string>): Promise<boolean> {
    const lost = () => copies().filter((copy) => copy.unsaved && !editorOf(copy) && !accepted.has(copy.text));
    for (let texts = lost(); texts.length > 0; texts = lost()) {
      if (!confirmDropText || !(await confirmDropText(texts[0]!.tab.fileName))) return false;
      for (const copy of texts) accepted.add(copy.text);
    }
    return true;
  }

  /** The tab gets the text of the disk, with nothing unsaved. Where an editor
   *  shows it, Undo brings back the text it had. */
  function showDiskText(copy: OpenCopy, text: string): void {
    const { pane, tab } = copy;
    const editor = editorOf(copy);
    letGo(copy, text);
    forgetDoubts(copy);
    if (copy.text === text) return;
    if (editor) {
      editor.replaceDocument(text);
    } else if (pane.tabs.activeTabId() === tab.id) {
      // The preview follows, through the reader the document was loaded with.
      state.debouncedConvert(text, tab.filePath, async () => null, pane);
    } else {
      // Its preview is made again when the tab is shown.
      pane.tabs.updateTabContent(tab.id, { editorContent: text, diskChange: Symbol() });
    }
  }

  /** "Keep my text": the text of this tab replaces the one of the disk, whatever
   *  it is now. The other tabs of the file get it too: one choice is enough. */
  async function keepText(ref: TabRef): Promise<SaveResult | null> {
    const live = { ...ref };
    waiting.add(live);
    try {
      const mine = () => copyOf(state.paneManager.panes(), live);
      const others = () => copiesAt(absolutePath(live)).filter((copy) => !isTab(live, copy.pane, copy.tab.id));
      const accepted = new Set<string>();
      for (;;) {
        if (!(await mayDrop(() => others().filter((copy) => copy.text !== mine()?.text), accepted))) return null;
        const own = running((other) => isSameFile(other, live));
        if (own.length === 0) break;
        await Promise.all(own);
      }
      const path = absolutePath(live);
      const asked = questions.count(path);
      const found = await documentDisk.read(path);
      const copy = mine();
      if (!copy || isAsked(path, asked) || copy.inTransition || !rootPathOf(copy.tab.rootId)) return null;
      Object.assign(live, refOf(copy));
      const raw = "text" in found && absolutePath(live) === path ? found.raw : undefined;
      const result = await writeTab({ ...live }, rootPathOf(live.rootId)!, copy.text, { raw });
      if (result === "saved") {
        for (const other of others()) {
          // What was typed in another tab during the write was in no question.
          if (other.unsaved && other.text !== copy.text && (editorOf(other) || accepted.has(other.text))) showDiskText(other, copy.text);
        }
      }
      return result;
    } finally {
      waiting.delete(live);
    }
  }

  /** "Use the one on disk", for every tab of the file. */
  async function useDiskText(ref: TabRef): Promise<void> {
    const live = { ...ref };
    waiting.add(live);
    try {
      const copies = () => copiesAt(absolutePath(live)).filter((copy) => copy.unsaved || copy.held);
      const accepted = new Set<string>();
      for (;;) {
        if (!(await mayDrop(copies, accepted))) return;
        await Promise.all(running((other) => isSameFile(other, live)));
        const path = absolutePath(live);
        const found = await documentDisk.read(path);
        // Renamed, saved, or another text without an editor, during the read.
        if (absolutePath(live) !== path || running((other) => isSameFile(other, live)).length > 0) continue;
        if (copies().some((copy) => copy.unsaved && !editorOf(copy) && !accepted.has(copy.text))) continue;
        if ("text" in found) {
          rememberLineEnds(path, found.raw);
          for (const copy of copies()) showDiskText(copy, found.text);
        } else {
          // There is no text to show: the one of the tab stays, and the notice says why.
          const copy = copyOf(state.paneManager.panes(), live);
          if (copy) saveFailures?.begin(refOf(copy), copy.text).failed(found.error);
        }
        return;
      }
    } finally {
      waiting.delete(live);
    }
  }

  async function saveShownDocument(targetPane: PaneStore) {
    // Pin the pane that originated the save — autosave fires 1s after
    // the last edit, and the user can flip panes during that window.
    // Without pinning, `state.setSavedContent` would clear the dirty
    // mark of whichever pane is active when the disk write returns,
    // not the pane whose buffer we actually persisted. See Round 4
    // Lesson 6 for the canonical write-up.
    const tab = targetPane.tabs.getActiveTab();
    const entry = targetPane.selectedFile();
    // A tab with no file has an empty path: there is nowhere to write its text.
    if (!entry?.path) return;
    // MRK-170: the buffer only speaks for the file when a tab holds that file
    // and its text was read. Every open document has a tab, so a file without
    // one is a pane in transition, and its buffer may be empty.
    if (!tab) {
      console.warn("Skipped saving: the open file has no tab");
      return;
    }
    if (tab.needsLoad) return;
    // The destination is the active document's own identity (root and path of
    // its tab), never the root the sidebar happens to have selected: opening a
    // folder moves the selection while the open tab stays where it was. When
    // the pane's file is not the tab's file (a rename still settling) nothing
    // is guessed and nothing is written; the next autosave retries.
    if (entry.path !== tab.filePath) {
      console.warn("Skipped saving: the open file and its tab disagree");
      return;
    }
    // With no edit there is nothing to save (`saveTab`), and the buffer may not be
    // the file: it is empty for a viewer or a drawing, and old when the file
    // changed on disk or could not be read again.
    await saveTab(refOf({ pane: targetPane, tab }), "command");
  }

  /** The tabs with a write on its way, which a rename can change meanwhile, and
   *  the end of each write. */
  const writing = new Map<TabRef, { end: Promise<void>; text: string; order: number }>();
  const running = (which: (ref: TabRef) => boolean) =>
    [...writing].filter(([ref]) => which(ref)).map(([, { end }]) => end);
  /** A tab went to the other pane: a write of it that still runs goes along. */
  function handleTabMoved(from: AutosaveTarget, to: AutosaveTarget): void {
    for (const ref of writing.keys()) if (isTab(ref, from.pane, from.tabId)) Object.assign(ref, to);
  }
  /** The tabs with work that waits for the disk or for the person. */
  const waiting = new Set<TabRef>();

  /** What the disk may hold after our writes of a tab, when that is not only its
   *  last saved text. It is over when the tab gets another saved text (the file
   *  was read or written) and when any tab saves the file. */
  interface Doubt extends TabRef {
    saved: string;
    /** The whole texts we may have left there. The tab can hold one of them again,
     *  after an undo, and saving it must not replace the text of somebody else. */
    texts: string[];
    /** The texts whose write failed: one made in place can leave the first part. */
    cuts: string[];
  }
  const doubts = new Set<Doubt>();

  /** By its place on the disk: with a folder and its parent both open, two tabs
   *  can hold one file. */
  const isSameFile = (a: TabRef, b: TabRef) => absolutePath(a) === absolutePath(b);

  const isGone = ({ pane, tabId }: TabRef) => !state.paneManager.panes().includes(pane) || !pane.tabs.getTab(tabId);

  /** The one of the tab, or the one of the tab it was in the other pane. */
  function doubtOf(copy: OpenCopy): Doubt | undefined {
    const own = [...doubts].filter((doubt) => doubt.saved === copy.saved);
    return own.find((doubt) => isTab(doubt, copy.pane, copy.tab.id))
      ?? own.find((doubt) => isGone(doubt) && isSameFile(doubt, refOf(copy)));
  }

  /** The ones of a tab, and of the tabs that are gone. */
  function forgetDoubts({ pane, tab }: OpenCopy): void {
    for (const doubt of doubts) if (isTab(doubt, pane, tab.id) || (isGone(doubt) && isSameFile(doubt, refOf({ pane, tab })))) doubts.delete(doubt);
  }

  /** What a write of ours that failed, or that an undo followed, left there. */
  const isLeftover = (disk: string, ref: TabRef, doubt?: Doubt) =>
    doubt?.texts.includes(disk)
    || [...doubts].some((other) => isSameFile(other, ref) && other.cuts.some((text) => text.startsWith(disk)));

  /** A write of `content` failed: the disk may hold its first part. */
  function addFailedWrite(copy: OpenCopy, content: string): void {
    const before = doubtOf(copy);
    forgetDoubts(copy);
    // A text that `content` starts with adds nothing: its parts are parts of it.
    const older = before?.cuts.filter((text) => !content.startsWith(text)) ?? [];
    doubts.add({
      ...refOf(copy),
      saved: copy.saved,
      texts: before?.texts ?? [copy.saved],
      cuts: [content, ...older].slice(0, 20),
    });
  }

  function markSaved({ pane, tab, inTransition }: OpenCopy, content: string): void {
    if (pane.tabs.activeTabId() === tab.id && !inTransition) {
      pane.setSavedContent(content);
    } else {
      // MRK-108 F4: the tab this save wrote is no longer the pane's
      // current document — a tab switch during the write flushed the
      // buffer into the record (create-tab-store.ts activateTab →
      // snapshotActiveTab). Update the record of the tab that was actually
      // saved, active or not: the dirty readers (the workspace-close scan,
      // the Close Tab prompt, the tab bar) must not keep seeing a stale
      // savedContent for a tab whose content is now on disk.
      pane.tabs.updateTabContent(tab.id, { savedContent: content });
    }
  }

  /** `raw` is the text of the file that is replaced, for its line ends. */
  async function writeTab(
    ref: TabRef,
    rootPath: string,
    content: string,
    { attempt = saveFailures?.begin(ref, content), raw, order = ++saves }: {
      attempt?: SaveAttempt; raw?: string; order?: number;
    } = {},
  ): Promise<SaveResult> {
    const written = { ...ref };
    let finish = () => {};
    const end = new Promise<void>((resolve) => { finish = resolve; });
    writing.set(written, { end, text: content, order });
    try {
      const path = `${rootPath}/${ref.path}`;
      const bytes = textForDisk(path, content, raw);
      await writeFile(path, bytes);
      rememberLineEnds(absolutePath(written), bytes);
      for (const doubt of doubts) if (isSameFile(doubt, written)) doubts.delete(doubt);
      documentDisk.wrote(absolutePath(written), content);
      // Undefined when the tab closed: there is nothing to mark.
      const live = copyOf(state.paneManager.panes(), written, content);
      if (live) {
        markSaved(live, content);
        // The person chose this text, or another tab found the change while this
        // write was on its way: the disk has our text now, and nothing is held.
        if (live.held) letGo(live, content);
        // Undone during the write: the tab holds the text from before it.
        if (live.text !== content && !live.unsaved) {
          doubts.add({ ...refOf(live), saved: content, texts: [live.text, content], cuts: [] });
        }
      }
      attempt?.saved();
      // Whoever waits for this write reads the tab right after it.
      flush();
      return "saved";
    } catch (e) {
      console.error("Failed to save file:", e);
      const live = copyOf(state.paneManager.panes(), written, content);
      if (live) addFailedWrite(live, content);
      attempt?.failed(e);
      return { error: e };
    } finally {
      writing.delete(written);
      finish();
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

  /** The tabs of `rootId` under `from` (all of them when it is empty) are now in
   *  `newRootId`, under `to`. */
  interface Relocation { rootId: string; from: string; newRootId: string; to: string }

  /** What goes from `from` to `to`, absolute paths, by the text of each folder.
   *
   *  Two open folders can hold one file, when one is inside the other or leads to
   *  it by a link. The tabs opened through the other folder follow it too, also when
   *  that one is closed: with the old name, their next save would create the file
   *  again. */
  function relocationsOf(from: string, to: string, moved: Relocation, real: RealFolders) {
    const relocations = [moved];
    // The same file by the text of each folder: what is kept by path has them all.
    const moves: { from: string; to: string; rootId: string }[] = [{ from, to, rootId: moved.newRootId }];
    const realFrom = realPathOf(from, real);
    /** The folders that stay, and whose tree has a file that went. */
    const changed: string[] = [];
    for (const [rootId, rootPath] of everyRoot()) {
      if (rootId === moved.rootId) continue;
      let relocation: Relocation;
      const inside = pathFrom(from, rootPath) ?? pathFrom(realFrom, realFolder(rootPath, real));
      if (inside !== null) {
        // That folder itself went away with the name: its documents stay open
        // through the folder that knows the new one.
        relocation = { rootId, from: "", newRootId: moved.newRootId, to: joined(moved.to, inside) };
      } else {
        const old = placeIn(rootPath, from, real);
        if (old === null) continue;
        changed.push(rootId);
        const now = placeIn(rootPath, to, real);
        relocation = now === null
          ? { rootId, from: old, newRootId: moved.newRootId, to: moved.to }
          : { rootId, from: old, newRootId: rootId, to: now };
      }
      relocations.push(relocation);
      const before = joined(rootPath, relocation.from);
      if (moves.some((move) => before === move.from || before.startsWith(`${move.from}/`))) continue;
      moves.push({ from: before, to: `${rootPathOf(relocation.newRootId)}/${relocation.to}`, rootId: relocation.newRootId });
    }
    return { changed, moves, relocations };
  }

  /** Runs `action`, which takes a file or a folder away from its place, with all the
   *  names that the open folders give to it (`namesIn`) taken together: the open
   *  drawings follow by any of them.
   *
   *  The disk is asked where the folders are while nothing is held. What it answered
   *  is old when another action on the file ended since, or another folder opened:
   *  then it is asked again. From the last answer to the names being taken there is
   *  no wait. */
  async function withAllNames(namesIn: (real: RealFolders) => LeavingName[], action: (real: RealFolders) => Promise<void>): Promise<void> {
    for (;;) {
      const asked = new Set(everyRoot().values());
      const found = lookAtRealFolders();
      const real = found instanceof Promise ? await found : found;
      if ([...everyRoot().values()].some((path) => !asked.has(path))) continue;
      const names = namesIn(real);
      const others = drawingFiles.othersEnd(names);
      if (!others) return drawingFiles.relocate(names, () => action(real));
      await others;
    }
  }

  /** Publishes the new identity of every open document at `from`, an absolute
   *  path, before the tree read can wait. */
  function repointTabs(from: string, to: string, moved: Relocation, real: RealFolders): void {
    const { changed, moves, relocations } = relocationsOf(from, to, moved, real);
    supersedeTreeReads(...changed);
    for (const { from, to, rootId } of moves) {
      moveLineEnds(from, to);
      lastWrites.moved(from, to);
      // Before the tabs: the chat follows a document that is not open too.
      state.noteFileMoved(from, to);
      state.handleRecentFilesMoved(from, to, rootPaths().get(rootId) ?? rootId);
      for (const [path, how] of [...trashed]) {
        if (path !== from && !path.startsWith(`${from}/`)) continue;
        setTrashed([path], null);
        setTrashed([to + path.slice(from.length)], how);
      }
    }
    const placeAfter = (tab: { rootId: string; filePath: string }) => {
      const relocation = tab.filePath && relocations.find((each) => each.rootId === tab.rootId
        && (!each.from || tab.filePath === each.from || tab.filePath.startsWith(`${each.from}/`)));
      if (!relocation) return undefined;
      const path = relocation.from
        ? relocation.to + tab.filePath.slice(relocation.from.length)
        : `${relocation.to}/${tab.filePath}`;
      return { newRootId: relocation.newRootId, path };
    };
    state.moveNavHistory?.(({ path, rootId }): QualifiedPath | undefined => {
      const place = placeAfter({ filePath: path, rootId });
      return place && { path: place.path, rootId: place.newRootId };
    });
    for (const pane of state.paneManager.panes()) {
      keepMovedTabsClosed(pane, placeAfter);
      const tabs = pane.tabs.tabs();
      const activeId = pane.tabs.activeTabId();
      const active = tabs.find((tab) => tab.id === activeId);
      // The active tab first, whatever folder each one is of: two tabs of one
      // document can get one identity here. Then the store keeps the text of the
      // one in the background, while the active one would take its place.
      const ordered = active ? [active, ...tabs.filter((tab) => tab.id !== activeId)] : tabs;
      for (const tab of ordered) {
        const place = placeAfter(tab);
        if (!place) continue;
        const { newRootId, path } = place;
        // MRK-170: a drawing or image that takes a text name has no text yet.
        // Its empty buffer would pass for the file and the first character
        // typed would replace it, so the tab reads the file as if just opened.
        // Published here because the rename below copies the tab as last flushed.
        if (!hasTextBuffer(tab.filePath) && hasTextBuffer(path) && !tab.needsLoad) {
          const [text, saved] = tab.id === activeId
            ? [pane.editorContent(), pane.savedContent()]
            : [tab.editorContent, tab.savedContent];
          if (text === saved) {
            pane.tabs.markTabNeedsLoad(tab.id);
            flush();
          }
        }
        onFileRenamed?.(pane, tab.rootId, tab.filePath, {
          kind: "file", path, name: path.slice(path.lastIndexOf("/") + 1),
        }, newRootId, tab.id);
        if (!onFileRenamed) continue;
        const to = { tabId: pane.tabs.resolveTabId(tab.id), rootId: newRootId, path };
        moveRefs(writing.keys(), pane, tab.id, to);
        moveRefs(waiting, pane, tab.id, to);
        moveRefs(doubts, pane, tab.id, to);
        moveRefs(befores, pane, tab.id, to);
        saveFailures?.moved(pane, tab.id, to);
      }
    }
  }

  /** Is a drawing on the screen, this file or one in this folder? */
  function isDrawingShown(from: string, real: RealFolders): boolean {
    return state.paneManager.panes().some((pane) => {
      const shown = pane.selectedFile();
      if (!shown || fileKind(shown.path) !== "excalidraw") return false;
      const rootPath = rootPaths().get(documentRootId(pane) ?? "");
      return rootPath !== undefined && isAt(from, `${rootPath}/${shown.path}`, real);
    });
  }

  /** The page of a drawing reports a stroke a moment after it, and is gone once
   *  the file has another name. What it reports during this wait goes to the new
   *  name: `relocate` (drawing-files.ts) runs around the rename. */
  const lastStrokes = () => new Promise<void>((resolve) => setTimeout(resolve, DRAWING_REPORT_MS));

  async function handleRename(entry: FSEntry, rootId: string, newName: string): Promise<void> {
    const rootPath = rootPaths().get(rootId);
    if (!rootPath) throw new Error("Root not found");

    // Build new relative path: keep the parent directory, swap the basename
    const slash = entry.path.lastIndexOf("/");
    const parentRel = slash >= 0 ? entry.path.slice(0, slash + 1) : "";
    const newRelative = parentRel + newName;
    if (newRelative === entry.path) return;

    const [from, to] = [`${rootPath}/${entry.path}`, `${rootPath}/${newRelative}`];
    const moved = { rootId, from: entry.path, newRootId: rootId, to: newRelative };
    await withAllNames((real) => relocationsOf(from, to, moved, real).moves, async (real) => {
      if (isDrawingShown(from, real)) await lastStrokes();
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
      if (sel && documentRootId(targetPane) === rootId) {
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
      repointTabs(from, to, moved, real);
    });
    // The tree's keepOpen remaps the expansion store (FileTree); the
    // refresh below sends the new paths.
    await refreshRoot(rootId);
  }

  async function handleDelete(entry: FSEntry, rootId: string): Promise<void> {
    const rootPath = rootPaths().get(rootId);
    if (!rootPath) throw new Error("Root not found");

    // Same rationale as handleRename / handleEditorSave — pin the
    // pane whose preview we'll need to clear if the open file lived
    // inside the deleted entry.
    const targetPane = state.paneManager.activePane();
    const from = `${rootPath}/${entry.path}`;
    /** What is in the Trash then, by the text of each folder. */
    let names: string[] = [];
    const namesIn = (real: RealFolders) => {
      names = [from];
      for (const folder of everyRoot().values()) {
        const inside = placeIn(folder, from, real);
        const name = inside ? joined(folder, inside) : isAt(from, folder, real) ? folder : null;
        if (name !== null && !names.includes(name)) names.push(name);
      }
      return names.map((name) => ({ from: name, to: null }));
    };
    await withAllNames(namesIn, async (real) => {
      const pathOf = ({ tab }: Pick<OpenCopy, "tab">) => absolutePath({ rootId: tab.rootId, path: tab.filePath });
      const isInside = (tab: TabState) => !!tab.filePath && isAt(from, pathOf({ tab }), real);
      const copies = () => openCopiesWhere(state.paneManager.panes(), isInside);
      const paths = copies().map(pathOf);
      const trashing = trashPath(rootPath, entry.path);
      setTrashed(paths, "going");
      try {
        await trashing;
      } catch (error) {
        setTrashed(paths, null);
        throw error;
      }
      setTrashed([...paths, ...copies().map(pathOf)], "gone");
      for (const name of names) state.handleRecentFilesTrashed(name);
      // Why the last save failed does not matter any more.
      for (const copy of copies()) if (!copy.held) saveFailures?.clear(refOf(copy));

      // If the deleted entry is (or contains) the open file, clear selection. Text
      // that is not in the Trash stays, with the notice.
      const sel = targetPane.selectedFile();
      if (sel && !holdsUnsavedText(targetPane) && documentRootId(targetPane) === rootId) {
        if (sel.path === entry.path || sel.path.startsWith(entry.path + "/")) {
          targetPane.setSelectedFile(null);
          targetPane.setHtml("");
          targetPane.setFrontmatter(null);
          targetPane.setEditorContent("");
          targetPane.setSavedContent("");
        }
      }
      // Before the tree is read again: until then nothing can put another file in
      // the place of the one that left. After the pane is cleared: the tab that
      // comes to the screen fills it.
      onTrashed?.(isInside);
    });
    // The expansion store drops the deleted folder's entries on the next
    // tree render; the refresh below reads without them.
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

    const [from, to] = [`${rootPath}/${entry.path}`, `${targetRootPath}/${newRelative}`];
    const moved = { rootId, from: entry.path, newRootId: targetRootId, to: newRelative };
    await withAllNames((real) => relocationsOf(from, to, moved, real).moves, async (real) => {
      if (isDrawingShown(from, real)) await lastStrokes();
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
      if (sel && documentRootId(targetPane) === rootId) {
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
      repointTabs(from, to, moved, real);
    });
    // The tree's keepOpen remaps the expansion store (FileTree); the
    // refreshes below send the new paths.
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
    rootPathOf,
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
    isInTrash,
    keepsFromAutosave,
    handleEditorSave,
    handleTabMoved,
    saveTab,
    keepText,
    useDiskText,
    lookAtDisk,
    lookAtReturned: (path: string) => lookAtDisk(path, true),
    adoptClosedRoot,
    documentDisk,
    reading,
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
    refreshChangedRoots,
    openUnreadFolder,
    collapseOnDemand,
    changedIn,
    placesOf,
    rootsWith,
  };
}
