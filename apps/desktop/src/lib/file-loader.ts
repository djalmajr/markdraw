import { flush, untrack, type Accessor } from "solid-js";
import type { FSEntry } from "@markdraw/core/types.ts";
import { getIncludePaths } from "@markdraw/core/asciidoc.ts";
import { getMarkdownIncludePaths } from "@markdraw/core/markdown.ts";
import { hasTextBuffer, isMdFile, isSupportedFile, UNSUPPORTED_CONTENT } from "@markdraw/core/utils.ts";
import type { AppState, ConvertedDoc, DocReader } from "@markdraw/ui/composables/create-app-state.ts";
import { documentRootId, type PaneStore } from "@markdraw/ui/composables/create-pane-store.ts";
import { hasMediaFailed } from "@markdraw/ui/lib/failed-media.ts";
import type { TabState } from "@markdraw/core/tabs.ts";
import {
  readFileByPath,
  readFileContent,
  readFilesRelative,
} from "./fs.ts";
import { invoke } from "./chaos-invoke.ts";
import type { FileWatcher } from "./watcher.ts";
import { documentText } from "./file-line-ends.ts";
import { normalizeLineEnds } from "@markdraw/core/line-ends.ts";
import { decideExternalReload, eventIsOnly, hashContent, type OwnWrites } from "./external-reload.ts";

interface FileLoaderDeps {
  rootPaths: Accessor<Map<string, string>>;
  state: AppState;
  watcher: FileWatcher;
  /** What the autosave just wrote: a watcher event that is only the echo of
   *  that write does not convert the document again. */
  ownWrites?: OwnWrites;
  /** The file at this absolute path changed, and a tab has unsaved text of it:
   *  the save compares them, and tells the person (folder.ts). */
  lookAtDisk?: (path: string) => void;
  /** Tells that a read of a document starts; the function it returns takes the
   *  text that was read (folder.ts). */
  reading?: (path: string) => (text: string) => void;
}

interface LoadOptions {
  pushHistory: boolean;
  force: boolean;
  rootId?: string;
  /** A file-watcher refresh: the buffer may hold newer text than the disk. */
  external: boolean;
  /** Absolute paths the watcher event named (external refreshes only). */
  eventPaths?: readonly string[];
  diskChange?: symbol;
  reload?: boolean;
  tab?: { pane: PaneStore; id: string };
  /** The load goes on with a newer version of the same tab: what is selected
   *  now was chosen after it started, and stays. */
  resumed?: boolean;
  /** It starts again a load that gave up with nobody after it. */
  isSecondTry?: boolean;
}

interface WatcherRefresh {
  pane: PaneStore;
  tab?: TabState;
  fileHit: boolean;
  diskChange?: symbol;
}

/** Only to compare: a folder that ends in a slash (`D:/`, `/`) gives two of them
 *  when a path is joined to it, and the events of the system have one. A drive
 *  does not tell capital letters from small ones. */
export function normalizeEventPath(path: string): string {
  const plain = path.replace(/[\\/]+/g, "/").replace(/\/$/, "");
  return /^[a-z]:/i.test(plain) ? plain.toLowerCase() : plain;
}

export const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));

/** Whether an event with these paths names `path`, or a folder above it. */
export function pathMatcher(paths: readonly string[]) {
  // The focused watcher and the recursive workspace watcher use the same
  // normalized event paths, including on Windows.
  const changed = new Set(paths.map(normalizeEventPath));
  const matches = (path: string) => {
    let current = normalizeEventPath(path);
    // The last one is "", the root of the disk.
    while (!changed.has(current)) {
      if (!current) return false;
      current = parentOf(current);
    }
    return true;
  };
  return { changed, matches };
}

/** Is the file at `path`, from the open folder at `rootPath`, on the disk? Null when
 *  nobody can tell: a drive that is not looked at, a disk that fails, a folder that
 *  cannot be read, or no answer. */
export async function isOnDisk(rootPath: string, path: string): Promise<boolean | null> {
  try {
    // Only this folder: another one can be on a disk that does not answer.
    const found = await invoke<{ exists: boolean; folder: boolean; looked: boolean; failed: boolean } | null>("reply_link_destination", {
      roots: [rootPath], base: 0, links: [`${rootPath}/${path}`], approved: [],
    });
    return found?.looked && !found.failed ? found.exists && !found.folder : null;
  } catch (error) {
    console.error("Could not look for a file:", error);
    return null;
  }
}

/** The pane shows a text that no file has: it stays there when its file is gone. */
export function holdsUnsavedText(pane: PaneStore): boolean {
  const tab = pane.tabs.getActiveTab();
  return !!tab?.filePath && !tab.needsLoad && pane.editorContent() !== pane.savedContent();
}

/** The one rule for the file `shown` of a pane when no tree lists it: hidden, ignored
 *  and outside the folder are not deleted. The pane lets it go only when the disk says
 *  that it is gone. True when it did. */
export async function clearWhenGone(
  pane: PaneStore,
  shown: FSEntry,
  { rootId, rootPath, isListed, keeps = () => false }: {
    rootId: string;
    rootPath: string;
    /** Asked again after the disk answers. */
    isListed: () => boolean;
    /** It stays also when it is gone, for the text that is on the screen. */
    keeps?: () => boolean;
  },
): Promise<boolean> {
  const exists = await isOnDisk(rootPath, shown.path);
  flush();
  // The person opened another file, or this one again, or gave it another name.
  if (exists !== false || pane.selectedFile() !== shown || documentRootId(pane) !== rootId) return false;
  if (isListed() || keeps()) return false;
  pane.setSelectedFile(null);
  // The preview is of a text that no file has: it stays, as in the editor.
  if (!holdsUnsavedText(pane)) pane.setHtml("");
  return true;
}

export function createFileLoader(deps: FileLoaderDeps) {
  const { rootPaths, state, watcher, ownWrites, lookAtDisk, reading } = deps;
  // Watcher refreshes can overlap (a slow conversion outlives the next
  // watcher event); only the newest refresh of a pane may apply its result,
  // or an older disk version would win. Per pane: a refresh of another pane's
  // file must not cancel this one.
  let refreshSeq = 0;
  let eventOrder = 0;
  const latestRefresh = new WeakMap<object, number>();
  const latestClaim = new WeakMap<object, number>();
  // The newest event whose echo confirmed a publication: the preview of the
  // saved text is on screen. It does not outdate the success of an older event
  // (an include that really changed still refreshes), but the failure of work
  // that started before it says nothing about what is on screen any more.
  const latestConfirmed = new WeakMap<object, number>();
  // How many errors this loader published per pane: an echo that checked the
  // preview and then finds one more was published meanwhile did not confirm it.
  const errorsPublished = new WeakMap<object, number>();
  const latestLoad = new WeakMap<PaneStore, object>();
  // The newest read that opens each file. Only its failure says that the file
  // cannot be opened: an older one may fail after a newer one worked. It counts
  // also when the pane went on to another file, which is not a failure.
  const latestRead = new Map<string, object>();

  /** How a document of the workspace at `root` reads its includes: one cache,
   *  one IPC per layer of nested includes, and the hook that keeps the tab and
   *  the watcher on what an accepted edit conversion depends on. */
  function createReader(
    root: string,
    rootId: string | null | undefined,
    includeFileCache = new Map<string, string>(),
    consulted?: Set<string>,
  ): DocReader {
    const readFile = async (relPath: string) => {
      consulted?.add(relPath);
      const cached = includeFileCache.get(relPath);
      if (cached !== undefined) return cached;

      const fileContent = await readFileByPath(root, relPath);
      if (fileContent !== null) {
        includeFileCache.set(relPath, fileContent);
      }
      return fileContent;
    };
    // One IPC for a whole layer of nested includes (what the converter asks
    // for), not one per file. Unreadable files come back as null, like
    // readFile; if the batch itself fails each file is read on its own, so
    // the error handling stays the one readFile always had.
    const readFiles = async (relPaths: string[]) => {
      const found = new Map<string, string | null>();
      const missing: string[] = [];
      for (const relPath of relPaths) {
        consulted?.add(relPath);
        const cached = includeFileCache.get(relPath);
        if (cached !== undefined) found.set(relPath, cached);
        else missing.push(relPath);
      }
      if (missing.length === 0) return found;
      let batch: Map<string, string> | null = null;
      try {
        batch = await readFilesRelative(root, missing);
      } catch (error) {
        console.warn("Batch include read failed, reading files one by one:", error);
      }
      for (const relPath of missing) {
        const fileContent = batch ? (batch.get(relPath) ?? null) : await readFileByPath(root, relPath);
        if (fileContent !== null) includeFileCache.set(relPath, fileContent);
        found.set(relPath, fileContent);
      }
      return found;
    };
    // After an edit conversion the document may depend on other includes
    // than at load: keep the tab snapshot and the watcher on them, or an
    // include typed after the load would never refresh the preview.
    // The document is named by the conversion (`doc`), not by the loaded entry:
    // after a rename the tab, the base directory and the watched target all use
    // the path now in use. The tab may be a background one (its conversion ended
    // after a tab switch): its snapshot gets the dependencies, and the
    // watcher only follows the tab on screen.
    // `consulted` is what the accepted conversion asked for (missing paths it
    // tried to read included), so an include the edit removed leaves the list
    // even though the cache still holds its text.
    const converted = (pane: PaneStore, _text: string, doc: ConvertedDoc, pathsRead: ReadonlySet<string>) => {
      consulted = undefined;
      if (doc.rootId !== rootId || doc.tabId === null) return;
      const current = pane.tabs.getTab(doc.tabId);
      if (!current || current.filePath !== doc.filePath || current.rootId !== rootId) return;
      const paths = Array.from(pathsRead);
      const known = new Set(current.includePaths);
      if (paths.length !== known.size || paths.some((p) => !known.has(p))) {
        pane.tabs.updateTabContent(current.id, { includePaths: paths });
      }
      if (pane === state.paneManager.activePane() && pane.tabs.activeTabId() === current.id) {
        syncWatcher({ kind: "file", name: current.fileName, path: doc.filePath }, root, paths);
      }
    };
    return { readFile, readFiles, converted };
  }

  // A loaded tab moved to another workspace gets a reader for that workspace
  // (new root, empty cache) before its pending conversion is carried over.
  // Tests give the loader a partial state, hence the optional call.
  state.setReaderFactory?.((rootId) => {
    const root = rootPaths().get(rootId);
    return root ? createReader(root, rootId) : undefined;
  });

  function syncWatcher(entry: FSEntry | null, rootPath?: string | null, includePaths: string[] = []) {
    if (entry?.kind === "file" && rootPath) {
      if (hasTextBuffer(entry.path)) {
        watcher.setTarget({ filePath: `${rootPath}/${entry.path}`, includePaths, rootPath });
        // The app-level effect owns the on/off decision; this is a current-value
        // check for this sync, not a dependency of the effect that called it.
        if (untrack(() => state.autoRefresh())) void watcher.start();
        return;
      }
    }
    void watcher.stop();
  }

  /** The files of an event that have unsaved text in a tab, shown or not. An
   *  event without paths may be about the focused document. */
  function changedWithText(paths: readonly string[]): Set<string> {
    const { matches } = pathMatcher(paths);
    const files = new Set<string>();
    for (const pane of state.paneManager.panes()) {
      const activeId = pane.tabs.activeTabId();
      for (const tab of pane.tabs.tabs()) {
        const root = rootPaths().get(tab.rootId);
        if (!root || !tab.filePath || tab.needsLoad) continue;
        const shown = tab.id === activeId;
        const unsaved = shown ? pane.editorContent() !== pane.savedContent() : tab.editorContent !== tab.savedContent;
        const path = `${root}/${tab.filePath}`;
        const named = paths.length > 0 ? matches(path) : shown && pane === state.paneManager.activePane();
        if ((unsaved || tab.held) && named) files.add(path);
      }
    }
    return files;
  }

  async function markDiskChanges(paths: readonly string[], focusedWatcher = false): Promise<WatcherRefresh[]> {
    const { changed, matches } = pathMatcher(paths);
    const change = Symbol();
    const roots = rootPaths();
    const echoes = new Map<string, string>();
    if (ownWrites?.revision()) {
      const absolutePaths = new Map<string, string>();
      for (const pane of state.paneManager.panes()) {
        for (const tab of pane.tabs.tabs()) {
          const root = roots.get(tab.rootId);
          if (!root || !tab.filePath) continue;
          const absolute = `${root}/${tab.filePath}`;
          const normalized = normalizeEventPath(absolute);
          if (changed.has(normalized)) absolutePaths.set(normalized, absolute);
        }
      }
      if (absolutePaths.size > 0) {
        // Verify each notification against disk. A later notification for the
        // same path might be an external write even if an earlier one was ours.
        await Promise.all(Array.from(absolutePaths, async ([normalized, absolute]) => {
          try {
            const content = normalizeLineEnds(await readFileContent(absolute));
            if (await ownWrites.matches(absolute, await hashContent(content))) echoes.set(normalized, content);
          } catch {
            // A file that disappeared or could not be read still needs invalidation.
          }
        }));
      }
    }
    // Selection may have changed during the disk read or the hash check.
    const focused = focusedWatcher ? state.paneManager.activePane() : undefined;
    const focusedTabId = focused?.tabs.activeTabId();
    const refreshes: WatcherRefresh[] = [];
    if (focused && !focusedTabId) refreshes.push({ pane: focused, fileHit: false });
    for (const pane of state.paneManager.panes()) {
      for (const tab of pane.tabs.tabs()) {
        const root = roots.get(tab.rootId);
        if (!root || !tab.filePath) continue;
        const isFocusedTab = pane === focused && tab.id === focusedTabId;
        const absolute = normalizeEventPath(`${root}/${tab.filePath}`);
        const fileHit = matches(absolute);
        const includeHit = tab.includePaths.some((path) => matches(`${root}/${path}`));
        if (!fileHit && !includeHit && !(changed.size === 0 && isFocusedTab)) continue;
        const active = pane.tabs.activeTabId() === tab.id;
        const echo = echoes.get(absolute);
        if (!includeHit && echo !== undefined && !matches(parentOf(absolute))) {
          const saved = active ? pane.savedContent() : tab.savedContent;
          const buffer = active ? pane.editorContent() : tab.editorContent;
          // Another pane may still have a clean preview of an older revision.
          if (echo === saved || buffer !== saved) {
            // Only the content watcher verifies the preview of an own-write echo.
            if (isFocusedTab) refreshes.push({ pane, tab, fileHit });
            continue;
          }
        }
        pane.tabs.updateTabContent(tab.id, { diskChange: change });
        if (active) refreshes.push({ pane, tab, fileHit, diskChange: change });
      }
    }
    return refreshes;
  }

  async function handleWatcherChange(
    eventPaths: readonly string[],
    source: "focused" | "recursive",
    onRefreshed?: (pane: PaneStore, tabId: string | undefined, changedElsewhere: boolean) => void,
  ) {
    // Also without the automatic refresh: this only protects the text.
    if (lookAtDisk) for (const path of changedWithText(eventPaths)) lookAtDisk(path);
    const refreshes = await markDiskChanges(eventPaths, source === "focused");
    if (!state.autoRefresh()) return;
    await Promise.all(refreshes.map(async ({ pane, tab, fileHit, diskChange }) => {
      const file = pane.selectedFile();
      const rootId = documentRootId(pane);
      const activation = pane.tabs.activationVersion();
      const isCurrent = () => state.paneManager.panes().includes(pane)
        && (diskChange !== undefined || state.paneManager.activePane() === pane)
        && pane.tabs.activationVersion() === activation
        && pane.tabs.activeTabId() === (tab?.id ?? null)
        && pane.selectedFile() === file && documentRootId(pane) === rootId;
      if (!file || !isCurrent() || pane.loading() || pane.tabs.getActiveTab()?.needsLoad
        || (tab && (tab.filePath !== file.path || tab.rootId !== rootId))) return;

      // An include-only event can rerender the live buffer. If the document
      // itself changed, keep the invalidation mark and leave local edits alone:
      // `lookAtDisk` tells the person.
      if (fileHit && pane.editorContent() !== pane.savedContent()) return;

      const changedElsewhere = await refreshFromDisk(file, rootId ?? undefined, eventPaths, diskChange, pane);
      if (isCurrent()) onRefreshed?.(pane, tab?.id, changedElsewhere);
    }));
  }

  async function loadFileContent(entry: FSEntry, pushHistory = true, force = false, rootId?: string) {
    await load(entry, { pushHistory, force, rootId, external: false });
  }

  async function loadTabContent(pane: PaneStore, entry: FSEntry, tab: Pick<TabState, "id" | "rootId">, pushHistory = false, reload = false) {
    await load(entry, { pushHistory, force: true, rootId: tab.rootId, external: false, tab: { pane, id: tab.id }, reload });
  }

  /** Re-read the open file after a watcher event without clobbering unsaved
   *  edits — the event is often our own autosave (see external-reload.ts). */
  async function refreshFromDisk(entry: FSEntry, rootId?: string, eventPaths?: readonly string[], diskChange?: symbol, pane?: PaneStore): Promise<boolean> {
    // true only when the buffer adopted the disk text: the file changed
    // elsewhere (our own autosave writes and include changes don't count).
    return (await load(entry, { pushHistory: false, force: true, rootId, external: true, eventPaths, diskChange }, pane)) === true;
  }

  /** Resolves true when a watcher refresh adopted the disk text. */
  async function load(entry: FSEntry, opts: LoadOptions, pane?: PaneStore): Promise<boolean | undefined> {
    const { pushHistory, force, rootId, external, eventPaths, tab, reload } = opts;
    // Pin the target pane at call time. AppState's per-doc setters
    // (setHtml, setEditorContent, …) are proxies that route to
    // `paneManager.activePane()` on each call — without pinning, a
    // pane switch between this function's await points would route
    // the convert result to the wrong pane (the original symptom:
    // "intro.adoc shows blank preview" when the user clicked another
    // pane mid-conversion). Writing directly to the captured pane
    // keeps the load atomic from the user's perspective: the file
    // they asked for lands where they asked for it.
    const targetPane = tab?.pane ?? pane ?? state.paneManager.activePane();
    const targetRootId = rootId ?? documentRootId(targetPane);
    const root = targetRootId ? rootPaths().get(targetRootId) : null;
    if (!root || entry.kind !== "file") return;
    const isSameFile =
      targetPane.selectedFile()?.path === entry.path
      && documentRootId(targetPane) === targetRootId;
    const sameFileTab = tab ? targetPane.tabs.getTab(tab.id) : targetPane.tabs.getActiveTab();
    if (!force && isSameFile && !(sameFileTab?.filePath === entry.path && sameFileTab.rootId === targetRootId && sameFileTab.needsLoad && !targetPane.loading())) {
      // Nothing to read, but the file was opened: the tree goes back to its
      // folder when another one was selected meanwhile.
      targetPane.setSelectedRootId(targetRootId);
      // An image or PDF whose viewer shows an error is tried again: a new entry
      // makes the viewer start over. One that is fine keeps its page and zoom.
      const shown = targetPane.selectedFile();
      if (shown && hasMediaFailed(targetPane)) targetPane.setSelectedFile({ ...shown });
      return;
    }
    if (external && targetPane.tabs.getActiveTab()?.needsLoad) return;
    const getDocumentTab = () => {
      const liveTab = tab ? targetPane.tabs.getTab(tab.id) : targetPane.tabs.getActiveTab();
      return liveTab?.filePath === entry.path && liveTab.rootId === targetRootId ? liveTab : undefined;
    };
    let documentTab = getDocumentTab();
    let diskChange = external ? opts.diskChange : documentTab?.diskChange;
    const clearDiskChange = () => {
      if (documentTab && diskChange) targetPane.tabs.clearTabDiskChange(documentTab.id, diskChange);
    };
    const activation = targetPane.tabs.activationVersion();
    // An autosave echo does not claim a conversion or invalidate one in flight.
    const order = external ? ++eventOrder : 0;
    let seq = 0;
    const claim = () => {
      // A newer event already claimed: this one read an older disk.
      if ((latestClaim.get(targetPane) ?? 0) > order) return false;
      latestClaim.set(targetPane, order);
      seq = ++refreshSeq;
      latestRefresh.set(targetPane, seq);
      return true;
    };
    const request = {};
    const lastExplicitLoad = latestLoad.get(targetPane);
    if (!external) latestLoad.set(targetPane, request);
    // A watcher refresh runs in the background and must drop its result once
    // a newer refresh started or the pane switched to another file (tab
    // switch) — otherwise this file's text could land in another tab.
    // An event that has not claimed yet (`seq` 0) is outdated once a newer one
    // claimed: its read or conversion, failure included, says nothing about the
    // file any more, and must not replace what the newer event published. Echoes
    // never claim, so they outdate nothing.
    const superseded = () => external
      ? ((seq !== 0 ? latestRefresh.get(targetPane) !== seq : (latestClaim.get(targetPane) ?? 0) > order)
        || latestLoad.get(targetPane) !== lastExplicitLoad
        || targetPane.tabs.activationVersion() !== activation
        || targetPane.selectedFile()?.path !== entry.path
        || documentRootId(targetPane) !== targetRootId
        || targetPane.tabs.getActiveTab()?.needsLoad)
      : latestLoad.get(targetPane) !== request
        || targetPane.selectedFile()?.path !== entry.path
        // The tab names its file and its root. The pane's selected root can
        // move on without another file being opened (a folder opened during
        // the read selects its own), and that is no reason to give up.
        || (tab !== undefined
          ? targetPane.tabs.activeTabId() !== tab.id
          : documentRootId(targetPane) !== targetRootId);
    // The same rule for an error: besides being superseded, a failure of work
    // older than the last confirmed publication must not replace that preview.
    const failureStale = () => superseded() || (external && (latestConfirmed.get(targetPane) ?? 0) > order);
    const isFocused = () => targetPane === state.paneManager.activePane();
    const markTabLoaded = (content: string, html: string, frontmatter: ReturnType<PaneStore["frontmatter"]>, includePaths: string[]) => {
      if (tab) {
        targetPane.tabs.updateTabContent(tab.id, { editorContent: content, savedContent: content, html, frontmatter, includePaths, needsLoad: false });
      } else {
        const activeTab = targetPane.tabs.getActiveTab();
        if (activeTab?.filePath === entry.path && activeTab.rootId === targetRootId) {
          targetPane.tabs.updateTabContent(activeTab.id, { includePaths, needsLoad: false });
        }
      }
    };
    const watch = (includePaths: string[]) => {
      if (isFocused()) syncWatcher(entry, root, includePaths);
    };
    let reloadBuffer: string | undefined;
    // True when the tab holds text this load must not replace. Asked only after
    // the first yield, when the tab and the pane are published.
    const keepLocalText = () => {
      if (external) return false;
      const live = getDocumentTab();
      // A first read whose tab is no longer waiting for it: collapsing the split
      // moved the other pane's edit in (MRK-164). That text stays even if it was
      // saved meanwhile: this read may be older than the save.
      const filled = tab !== undefined && !reload && live !== undefined && !live.needsLoad;
      if (!filled) {
        // Nothing of the file to protect: a first read still waited for, or a
        // pane without a tab for this file.
        if (!reload && (tab || !live || live.needsLoad)) return false;
        const buffer = targetPane.editorContent();
        if (buffer === targetPane.savedContent() && (reloadBuffer === undefined || reloadBuffer === buffer)) {
          reloadBuffer = buffer;
          return false;
        }
      }
      if (!targetPane.html() && documentTab?.html) {
        targetPane.setHtml(documentTab.html);
        targetPane.setFrontmatter(documentTab.frontmatter);
      }
      watch((live ?? documentTab)?.includePaths ?? []);
      return true;
    };

    if (!opts.resumed) {
      // A watcher refresh opens nothing: the folder selected in the tree stays.
      if (!external) targetPane.setSelectedRootId(targetRootId);
      targetPane.setSelectedFile(entry);
    }
    if (!isSameFile || (!external && diskChange)) {
      targetPane.setHtml("");
      state.notePreviewFailed(targetPane, targetRootId ?? null, entry.path, tab ? tab.id : undefined);
    }
    // A watcher refresh is background work (every autosave triggers one):
    // no loading state, which would flash the preview.
    if (!external) targetPane.setLoading(true);

    if (pushHistory) {
      // Nav stack lives on AppState (global) — same handler whether
      // we're pinning the pane or not. The entry keeps the pane the
      // document opened in (MRK-202).
      state.pushNavHistory({
        entry,
        rootId: targetRootId!,
        paneId: targetPane.paneId,
      });
    }

    // Image/PDF skip the text pipeline entirely. The media viewer reads
    // the file straight off disk via the asset protocol, so there's
    // nothing to read into JS (reading binary as UTF-8 would throw) and
    // nothing to convert. Clear the text-centric signals, stop any
    // watcher left running on the previous file, and let PaneView swap
    // to the viewer based on viewerKind().
    // Image/PDF use the builtin media viewer; `.excalidraw` uses the embedded
    // Excalidraw editor (the host's `renderExcalidraw` capability reads/writes
    // the file itself). Either way there's no text pipeline — clear the
    // text-centric signals and let PaneView swap to the right view by kind.
    if (!hasTextBuffer(entry.path)) {
      targetPane.setHtml("");
      targetPane.setFrontmatter(null);
      targetPane.setEditorContent("");
      targetPane.setSavedContent("");
      watch([]);
      markTabLoaded("", "", null, []);
      clearDiskChange();
      if (!external) targetPane.setLoading(false);
      return;
    }

    // Yield to let the UI render loading state before heavy conversion
    await new Promise((r) => setTimeout(r, 0));
    if (tab && !documentTab) {
      documentTab = getDocumentTab();
      diskChange = documentTab?.diskChange;
    }

    // Paths this load wants to watch. Filled as soon as they are known so the
    // error path below can keep the watcher on the file that failed.
    let watchedIncludes: string[] = [];
    let readContent: string | undefined;
    /** The tab in front cannot tell it by `needsLoad`: a write of this load is only seen
     *  there after a flush. */
    let hasGivenUp = false;
    const givesUp = (isLate: boolean | undefined) => {
      hasGivenUp = !!isLate;
      return isLate || keepLocalText();
    };

    try {
      if (givesUp(superseded())) return;
      const absolutePath = `${root}/${entry.path}`;
      // A save can land while a watcher read is in flight: the text read may
      // then predate it, and adopting it would put the old disk text back over
      // a confirmed save. A save confirmed (saved text changed) or begun (own
      // write counted) since the read started means read again; if saves keep
      // landing, their own events refresh the document.
      const writeState = () => ({ saved: targetPane.savedContent(), writes: ownWrites?.revision() ?? 0 });
      let content = "";
      let settled = false;
      for (let attempt = 0; attempt < 3 && !settled; attempt++) {
        const before = writeState();
        try {
          if (!external) latestRead.set(absolutePath, request);
          const found = reading?.(absolutePath);
          content = documentText(absolutePath, await readFileContent(absolutePath));
          found?.(content);
        } catch (readErr) {
          const gone = failureStale();
          const kept = !gone && keepLocalText();
          // Tests give the loader a partial state, hence the optional call.
          if (external ? !gone : !kept && latestRead.get(absolutePath) === request) {
            state.handleRecentFileFailed?.(targetRootId!, entry.path);
          }
          if (gone || kept) return;
          // The buffer may have become dirty while the watcher read was in flight.
          if (external && targetPane.editorContent() !== targetPane.savedContent()) return;
          // read_file (read_to_string) throws on non-UTF8 input. A binary
          // that isn't an image/PDF (handled above) can be neither rendered
          // nor edited as text → mark it unsupported so PaneView shows the
          // notice. A *document* that fails to read is a real error — rethrow
          // to the outer catch. The same when this tab was read once: the
          // text it holds is kept, and the failure is told as a document's,
          // not as a file that never was text (MRK-195).
          if (isSupportedFile(entry.path) || (documentTab && !documentTab.needsLoad)) throw readErr;
          targetPane.setHtml(UNSUPPORTED_CONTENT);
          state.notePreviewFailed(targetPane, targetRootId ?? null, entry.path);
          targetPane.setFrontmatter(null);
          targetPane.setEditorContent("");
          targetPane.setSavedContent("");
          if (isFocused()) void watcher.stop();
          return;
        }
        if (givesUp(superseded())) return;
        state.handleRecentFileShown?.(targetRootId!, entry.path);
        const after = writeState();
        settled = !external || (after.saved === before.saved && after.writes === before.writes);
      }
      if (!settled) return;
      readContent = content;
      // A watcher refresh decides between the disk and the live buffer.
      // `source` is the text to render; `adoptDisk` whether the buffer takes
      // the disk text. A normal load always adopts the disk.
      const bufferAtRead = targetPane.editorContent();
      let source = content;
      let adoptDisk = true;
      if (external) {
        const decision = decideExternalReload({
          disk: content,
          saved: targetPane.savedContent(),
          current: bufferAtRead,
        });
        // Nothing replaces the text of the person, and no save replaces the disk.
        if (decision === "hold") {
          lookAtDisk?.(absolutePath);
          return;
        }
        if (decision === "rerender") {
          // The event is only the echo of our own autosave: the preview was
          // converted from this very text when it was typed. Converting again
          // is the whole cost of a second render per edit.
          // That holds only while the HTML on screen was converted from exactly
          // this text (or a conversion of it is on its way): an error on
          // screen, the HTML of another text or nothing published converts
          // again. A file with no preview has nothing to publish.
          if (ownWrites && eventIsOnly(normalizeEventPath(absolutePath), eventPaths?.map(normalizeEventPath))) {
            const errorsBefore = errorsPublished.get(targetPane) ?? 0;
            if (await ownWrites.matches(absolutePath, await hashContent(content))
              && (!isSupportedFile(entry.path)
                || await state.previewReflects(targetPane, targetRootId ?? null, entry.path, bufferAtRead))
              // Checked in the same turn that confirms: an error published while
              // the preview was being checked is on screen now.
              && (errorsPublished.get(targetPane) ?? 0) === errorsBefore) {
              // The echo confirmed the publication: work that started before it
              // can no longer put an error over this preview.
              if (!superseded()) {
                latestConfirmed.set(targetPane, Math.max(latestConfirmed.get(targetPane) ?? 0, order));
              }
              return false;
            }
          }
          source = bufferAtRead;
          adoptDisk = false;
        }
        if (!claim()) return;
        // The echo check above awaits: re-validate the pane after it.
        if (superseded()) return;
      }
      // Includes and conversion are async: by the time they finish, the
      // refresh may be outdated, or the user may have typed — never apply a
      // result over text newer than what it was based on.
      const stale = () =>
        superseded() || (external && targetPane.editorContent() !== bufferAtRead);

      // Non-previewable text (json, txt, yaml, …) skips conversion entirely
      // and opens straight in the editor. The createEffect in app state
      // forces "edit" mode because canPreview() is false for these.
      if (!isSupportedFile(entry.path)) {
        if (!adoptDisk) return;
        targetPane.setHtml("");
        targetPane.setFrontmatter(null);
        targetPane.setEditorContent(content);
        targetPane.setSavedContent(content);
        markTabLoaded(content, "", null, []);
        clearDiskChange();
        watch([]);
        return external;
      }

      // Direct include paths of a text. The ones of Markdown are read here in a
      // single IPC call; the collector (packages/core/src/includes.ts) reads the
      // first layer of AsciiDoc itself, in one batch, and a missing file there
      // too (no second batch for the same layer).
      const baseDir = entry.path.includes("/") ? entry.path.substring(0, entry.path.lastIndexOf("/")) : "";
      const isMarkdown = isMdFile(entry.path);
      const scanPaths = isMarkdown
        ? getMarkdownIncludePaths(source, baseDir)
        : getIncludePaths(source, baseDir);
      watchedIncludes = scanPaths;

      const includeFileCache = new Map<string, string>();
      if (isMarkdown && scanPaths.length > 0) {
        for (const [path, text] of await readFilesRelative(root, scanPaths)) includeFileCache.set(path, text);
        watchedIncludes = Array.from(new Set([...scanPaths, ...includeFileCache.keys()]));
      }

      // Edits of this document convert with this reader (this root and cache),
      // not with whichever file loaded last. An outdated load must not replace
      // a newer one's reader.
      if (givesUp(superseded())) return;
      const consulted = new Set(scanPaths);
      const reader = createReader(root, targetRootId, includeFileCache, consulted);
      const { readFile, readFiles } = reader;
      state.registerReader(targetPane, targetRootId ?? null, entry.path, reader);

      const result = await state.convert(entry.path, source, readFile, readFiles!);
      watchedIncludes = Array.from(new Set([...scanPaths, ...includeFileCache.keys()]));

      // Yield again before DOM update to prevent long frame
      await new Promise((r) => setTimeout(r, 0));

      if (givesUp(stale())) return;
      if (tab && documentTab && targetPane.tabs.getTab(tab.id)?.diskChange !== diskChange) {
        // A watcher event arrived after this load began. The newer load
        // inherits the target without adding a second history entry.
        return await load(entry, { ...opts, pushHistory: false, resumed: true });
      }
      targetPane.setHtml(result.html);
      targetPane.setFrontmatter(result.frontmatter);
      state.notePreviewed(targetPane, targetRootId ?? null, entry.path, source);
      if (adoptDisk) {
        targetPane.setEditorContent(content);
        targetPane.setSavedContent(content);
      }

      markTabLoaded(content, result.html, result.frontmatter, Array.from(consulted));
      clearDiskChange();
      watch(watchedIncludes);
      return external && adoptDisk;
    } catch (e) {
      if (givesUp(failureStale())) return;
      console.error("Failed to convert file:", e);
      const errorHtml = `<div class="error">Error converting file: ${e}</div>`;
      errorsPublished.set(targetPane, (errorsPublished.get(targetPane) ?? 0) + 1);
      targetPane.setHtml(errorHtml);
      state.notePreviewFailed(targetPane, targetRootId ?? null, entry.path);
      // A completed first read remains editable and recoverable even when
      // conversion fails. Read failures must remain pending instead.
      const liveTab = tab ? targetPane.tabs.getTab(tab.id) : targetPane.tabs.getActiveTab();
      // The `tab` branch is only ever reached by `loadTabContent`, which is
      // never external; a load without a `tab` may be an external refresh,
      // whose buffer can hold text the person typed. That branch adopts the
      // disk text only while the live tab still waits for its first read.
      if (liveTab?.filePath === entry.path && liveTab.rootId === targetRootId && readContent !== undefined && (tab !== undefined || liveTab.needsLoad)) {
        targetPane.setEditorContent(readContent);
        targetPane.setSavedContent(readContent);
        targetPane.setFrontmatter(null);
        if (tab) {
          markTabLoaded(readContent, errorHtml, null, watchedIncludes);
        } else {
          targetPane.tabs.updateTabContent(liveTab.id, { editorContent: readContent, savedContent: readContent, html: errorHtml, frontmatter: null, includePaths: watchedIncludes, needsLoad: false });
        }
      }
      if (documentTab && !targetPane.tabs.getTab(documentTab.id)?.diskChange) {
        targetPane.tabs.updateTabContent(documentTab.id, { diskChange: Symbol() });
      }
      // Keep the watcher on the file (and its includes) that failed: the next
      // save on disk must reach refreshFromDisk, or the preview stays on the
      // error until the user reopens the tab. A previous file's target must
      // not linger here, which is exactly what used to happen.
      watch(watchedIncludes);
    } finally {
      if (!external && latestLoad.get(targetPane) === request) {
        targetPane.setLoading(false);
        const front = targetPane.tabs.getActiveTab();
        // Nobody else loads the tab in front: it would stay empty until the person
        // left it and came back (MRK-153).
        if (hasGivenUp && !opts.isSecondTry && front?.needsLoad && front.filePath === entry.path && front.rootId === targetRootId) {
          console.debug("file-loader: the tab in front was left with no load, and starts again");
          await load(entry, { ...opts, pushHistory: false, force: true, isSecondTry: true }, targetPane);
        }
      }
    }
  }

  return { loadFileContent, loadTabContent, refreshFromDisk, syncWatcher, markDiskChanges, handleWatcherChange };
}
