import { createSignal, flush, type Setter } from "solid-js";
import type { FSEntry } from "@markdraw/core/types.ts";
import type { Frontmatter } from "@markdraw/core/frontmatter.ts";
import { getStoredTableWrap } from "@markdraw/core/editor-prefs.ts";
import { makeTabId, migrateLegacyTabSession, planTabRestore, type PersistedTabSession, type TabId, type TabState } from "@markdraw/core/tabs.ts";
import { createSearchState, type SearchState } from "./create-search-state.ts";
import { createTabStore, type TabStore } from "./create-tab-store.ts";

export type EditorMode = "edit" | "split" | "preview";

/**
 * The slice of viewer state that lives per-pane: which file is loaded,
 * the editor and converted-HTML content, the editor mode, and the
 * loading flag. Workspace data (roots, recents, theme, fonts) stays
 * outside on `AppState` because there's only one workspace tree at a
 * time. The TabStore composes on top of this slice — it's bundled
 * into the PaneStore so each pane carries its own tab list (see
 * `createPaneStore` below).
 */
export interface PaneViewSlice {
  editorContent: () => string;
  setEditorContent: Setter<string>;

  savedContent: () => string;
  setSavedContent: Setter<string>;

  html: () => string;
  setHtml: Setter<string>;

  frontmatter: () => Frontmatter | null;
  setFrontmatter: Setter<Frontmatter | null>;

  editorMode: () => EditorMode;
  setEditorMode: Setter<EditorMode>;

  selectedFile: () => FSEntry | null;
  setSelectedFile: Setter<FSEntry | null>;

  selectedRootId: () => string | null;
  setSelectedRootId: Setter<string | null>;

  loading: () => boolean;
  setLoading: Setter<boolean>;
}

/** The sizes that the person chose for the images of each tab, by the address of the
 *  image in the document and which one of those with that address. The document does
 *  not have them. */
export type ImageSize = "small" | "fit" | "wide" | "original";
export type ImageSizes = Map<string, Map<string, ImageSize>>;

export interface PaneStore extends PaneViewSlice {
  paneId: string;
  /** TabStore scoped to this pane. Each pane has its own tab list,
   *  active tab, and closed-tabs LIFO. */
  tabs: TabStore;
  /** Whether wide preview tables wrap to fit width (true) or scroll
   *  horizontally (false). Per-pane, NOT per-tab — deliberately kept off
   *  the PaneViewSlice so the TabStore doesn't snapshot it: split panes
   *  toggle wrap independently. Seeded from the saved default; the
   *  caller persists changes (as the seed for future panes). */
  tableWrap: () => boolean;
  setTableWrap: Setter<boolean>;
  /** What each find bar of this pane looks for. Per-pane, like `tableWrap`: a
   *  tab change keeps the term. Whether the bars are open is on `AppState`. */
  editorSearch: SearchState;
  previewSearch: SearchState;
  imageSizes: ImageSizes;
  /** The saved tabs this page keeps closed, for the next start: every write of
   *  the session has them after the open ones. Null when it restores its tabs. */
  keptClosed: () => PersistedTabSession | null;
  keepClosed: (session: PersistedTabSession | null) => void;
}

/**
 * The root of the document open in `pane`: its active tab names the file and
 * the root. `selectedRootId` is the folder selected in the TREE, and opening a
 * folder moves it while the document stays where it was, so nothing that reads,
 * writes, clears or names the open document may use it. It only answers for a
 * pane whose active tab holds no file (or that has no tab at all).
 *
 * A plain function, for the same reason as the pane manager's `activePane`. It
 * tracks the tab list: a computation that must only run when the root really
 * changes wraps it in a memo.
 */
export function documentRootId(
  pane: Pick<PaneStore, "selectedRootId"> & { tabs: Pick<TabStore, "getActiveTab"> },
): string | null {
  const tab = pane.tabs.getActiveTab();
  return tab?.filePath ? tab.rootId : pane.selectedRootId();
}

/** The tab of the document on the screen. A host without tabs names the document
 *  by its folder and path, as its tab would. */
function shownDocument(pane: PaneStore): TabId | null {
  const tab = pane.tabs.getActiveTab();
  if (tab) return tab.filePath ? tab.id : null;
  const file = pane.selectedFile();
  return file ? makeTabId(pane.selectedRootId() ?? "", file.path) : null;
}

export type OnPaneTabSelected = (pane: PaneStore, tab: TabState | null) => void;
export type OnPaneDocumentMoved = (pane: PaneStore, from: TabId, to: TabId) => void;

export interface RestoredTabs {
  /** The saved active tab, when this batch contains it. */
  activeTabId: string | null;
  /** First tab this batch opened (the fallback when the saved active tab
   *  never reopens). */
  firstTabId: string | null;
  /** Every tab this batch opened, in order: the candidates to activate once
   *  the ones before them have been closed again. */
  tabIds: string[];
  /** The files of those that no tree lists. */
  unlisted: { filePath: string; rootId: string }[];
}

/**
 * Restore the persisted tabs of the roots that just opened into `pane`'s tab
 * store, marking each tab `needsLoad` so activation reads it from disk. Each
 * one comes back in the mode it was saved in, fixed or temporary as it was.
 *
 * `session` is the snapshot the caller took before anything reopened, never
 * the live storage: the tab store rewrites that key while roots are still
 * opening. Restoring is idempotent per root: every root in the batch is
 * recorded in `restoredRootIds`, and a root already there contributes nothing.
 * That is what lets a webview reload restore the roots it reopened at startup
 * and, later, a folder opened from the menu restore only its own tabs.
 *
 * With `keepUnlisted`, a tab whose file is not in the tree comes back too: hidden or
 * ignored is not deleted.
 */
export function restoreTabsForRoots(
  pane: PaneStore,
  session: PersistedTabSession | null,
  openRootIds: Iterable<string>,
  restoredRootIds: Set<string>,
  findEntry: (filePath: string, rootId: string) => FSEntry | null,
  keepUnlisted = false,
): RestoredTabs {
  const plan = planTabRestore(session, openRootIds, restoredRootIds);
  if (plan.rootIds.length === 0) return { activeTabId: null, firstTabId: null, tabIds: [], unlisted: [] };
  for (const rootId of plan.rootIds) restoredRootIds.add(rootId);

  // The IDs returned by openTab also cover tabs still pending publication.
  let firstTabId: string | undefined;
  let activeTabId: string | undefined;
  const tabIds: string[] = [];
  const unlisted: RestoredTabs["unlisted"] = [];
  for (const persisted of plan.tabs) {
    const { filePath, rootId } = persisted;
    const listed = findEntry(filePath, rootId);
    const entry = listed ?? (keepUnlisted && filePath ? { kind: "file" as const, name: persisted.fileName, path: filePath } : null);
    if (!entry || entry.kind !== "file") continue;
    // An unsaved text of this very tab came back before its folder opened.
    if (pane.tabs.getTab(persisted.id)) continue;

    const id = pane.tabs.openTab(entry, persisted.rootId, { background: true });
    pane.tabs.restoreTabState(id, { editorMode: persisted.editorMode, isPinned: persisted.isPinned });
    pane.tabs.markTabNeedsLoad(id);
    firstTabId ??= id;
    tabIds.push(id);
    if (!listed) unlisted.push({ filePath, rootId });
    if (persisted.id === plan.activeTabId) activeTabId = id;
  }
  return { activeTabId: activeTabId ?? null, firstTabId: firstTabId ?? null, tabIds, unlisted };
}

export interface SessionRestore {
  /** Roots are open (or more of them are): open their saved tabs in the
   *  background. Returns the tab to activate when that decision is now due. */
  rootsChanged(openRootIds: Iterable<string>): string | null;
  /** The initial batch of roots is final. `keepRootIds` are the roots still
   *  wanted for the next start (even if they did not open this time): their
   *  saved tabs stay in storage, every other pending tab is dropped. Returns
   *  the tab to activate: the saved active one, else the first restored, among
   *  the tabs that are still open. */
  settle(keepRootIds: Iterable<string>): string | null;
  /** The roots the saved session has tabs under, read before anything reopened. */
  rootIds(): string[];
}

/**
 * Restores the saved tab session of one pane across the roots that reopen at
 * startup, in whatever order they finish. It reads the saved session once,
 * before anything reopens, keeps the tabs of roots that are still pending in
 * the tab store's next writes, and decides the activation only after the whole
 * initial batch is known, so a persisted active tab whose root opens last still
 * wins. After `settle`, a root opened later activates (once) when nothing else
 * has taken the focus.
 *
 * `isGone` asks the disk about a file that no tree lists. Its tab comes back at once,
 * and leaves again when the disk says that the file is gone: the start never waits for
 * a disk. Without it, only the tabs of listed files come back. `panes` are the ones on
 * the screen by then: a tab can be in another one when the disk answers. `byItself`
 * runs what the app closes with no gesture of the person.
 */
export function createSessionRestore(
  pane: PaneStore,
  findEntry: (filePath: string, rootId: string) => FSEntry | null,
  isGone?: (filePath: string, rootId: string) => Promise<boolean>,
  panes: () => readonly PaneStore[] = () => [pane],
  byItself: (close: () => void) => void = (close) => close(),
): SessionRestore {
  const snapshot = pane.tabs.getPersistedSession();
  const restoredRoots = new Set<string>();
  // null: keep every pending tab (before settling).
  let keep: Set<string> | null = null;
  let activeTabId: string | null = null;
  const restoredTabIds: string[] = [];
  let settled = false;
  let activated = false;

  function hold(): void {
    const tabs = snapshot?.tabs.filter((tab) =>
      !restoredRoots.has(tab.rootId) && (keep === null || keep.has(tab.rootId))) ?? [];
    // The saved active tab outlives the saved tabs: all of them can be live
    // already (their roots opened) while another root still reads, and the
    // write of that moment must not forget which one was active. The tab store
    // only uses it while no tab is active, so a choice made meanwhile wins.
    // Once the saved active tab reopened, the id the restore gave it is the one
    // to save: a duplicate gets a new suffix, and the tab store follows that id
    // if the tab is moved before the last root opens. Until then the saved id
    // stays (the tab store ignores one that no live tab has).
    const savedActive = activeTabId ?? snapshot?.activeTabId ?? null;
    pane.tabs.holdPendingSession(snapshot && (tabs.length > 0 || savedActive !== null)
      ? { tabs, activeTabId: savedActive }
      : null);
  }

  /** `fresh` are the tabs this very call opened: the store publishes them at
   *  the next flush, so reading them back now would miss them. */
  function activation(fresh: readonly string[] = []): string | null {
    if (!settled || activated) return null;
    // Tabs can be closed while the folders reopen (the user closes a folder):
    // the candidate is chosen among those still open, saved active tab first,
    // and the activation is only spent on one that exists.
    // A tab renamed or moved meanwhile is still the one that was saved: follow
    // it to its new id.
    const candidates = (activeTabId === null ? restoredTabIds : [activeTabId, ...restoredTabIds])
      .map((candidate) => pane.tabs.resolveTabId(candidate));
    const id = candidates.find((candidate) =>
      fresh.includes(candidate) || pane.tabs.getTab(candidate) !== undefined);
    if (id === undefined) return null;
    activated = true;
    // The user already picked a tab while the folders were reopening: theirs
    // wins (the tab store writes its own active tab before the saved one).
    return pane.tabs.activeTabId() === null ? id : null;
  }

  async function leaveWhenGone({ filePath, rootId }: RestoredTabs["unlisted"][number]): Promise<void> {
    if (!await isGone!(filePath, rootId)) return;
    flush();
    if (findEntry(filePath, rootId)) return;
    for (const { tabs } of panes()) {
      // One that was read, renamed or moved meanwhile is not the tab that was asked about.
      const gone = tabs.tabs().filter((tab) => tab.needsLoad && tab.filePath === filePath && tab.rootId === rootId);
      if (gone.length > 0) byItself(() => tabs.closeTabsWithoutReopen(gone.map(({ id }) => id)));
    }
  }

  hold();

  return {
    rootsChanged(openRootIds) {
      // The pane was collapsed while its folders reopened: nothing to restore.
      if (pane.tabs.isSessionDiscarded()) return null;
      const restored = restoreTabsForRoots(pane, snapshot, openRootIds, restoredRoots, findEntry, isGone !== undefined);
      activeTabId ??= restored.activeTabId;
      restoredTabIds.push(...restored.tabIds);
      hold();
      for (const tab of restored.unlisted) void leaveWhenGone(tab);
      return activation(restored.tabIds);
    },
    rootIds() {
      return [...new Set(snapshot?.tabs.map((tab) => tab.rootId))];
    },
    settle(keepRootIds) {
      if (pane.tabs.isSessionDiscarded()) return null;
      keep = new Set(keepRootIds);
      settled = true;
      hold();
      // Called from async code, never from a computation: publish what the
      // last roots just opened (or the user just closed) before judging it.
      flush();
      // Flush now: pending tabs of unreachable roots stay, the rest are gone.
      pane.tabs.persistSession();
      return activation();
    },
  };
}

/**
 * Build a fresh `PaneStore` with empty content and an attached
 * TabStore. The TabStore captures the slice's setters at creation
 * time so its snapshot/restore writes back to THIS pane's signals.
 */
export function createPaneStore(
  paneId: string,
  onTabSelected?: OnPaneTabSelected,
  onDocumentMoved?: OnPaneDocumentMoved,
): PaneStore {
  const [editorContent, setEditorContent] = createSignal("");
  const [savedContent, setSavedContent] = createSignal("");
  const [html, setHtml] = createSignal("");
  const [frontmatter, setFrontmatter] = createSignal<Frontmatter | null>(null);
  const [editorMode, setEditorMode] = createSignal<EditorMode>("preview");
  const [selectedFile, setSelectedFile] = createSignal<FSEntry | null>(null);
  const [selectedRootId, setSelectedRootId] = createSignal<string | null>(null);
  const [loading, setLoading] = createSignal(false);
  // Per-pane view pref (not part of the tab-snapshotted slice). Seeded
  // from the saved default so a fresh pane respects the last choice.
  const [tableWrap, setTableWrap] = createSignal(getStoredTableWrap());

  const slice: PaneViewSlice = {
    editorContent,
    setEditorContent,
    savedContent,
    setSavedContent,
    html,
    setHtml,
    frontmatter,
    setFrontmatter,
    editorMode,
    setEditorMode,
    selectedFile,
    setSelectedFile,
    selectedRootId,
    setSelectedRootId,
    loading,
    setLoading,
  };

  // Each pane gets its own localStorage slot so two panes can save
  // independent tab lists. The first pane (paneId="pane-0") also
  // absorbs any session left by an older single-pane build via
  // `migrateLegacyTabSession` — idempotent and harmless when there
  // is nothing to migrate.
  const storageKey = `markdraw-tab-session-${paneId}`;
  if (paneId === "pane-0") {
    migrateLegacyTabSession(storageKey);
  }

  const tabs = createTabStore({
    pane: slice,
    storageKey,
    onTabSelected: (tab) => onTabSelected?.(pane, tab),
    onDocumentMoved: (from, to) => {
      pane.editorSearch.follow(from, to);
      pane.previewSearch.follow(from, to);
      const sizes = imageSizes.get(from);
      // Another file can get the old name.
      imageSizes.delete(from);
      if (sizes) imageSizes.set(to, sizes);
      onDocumentMoved?.(pane, from, to);
    },
  });
  const imageSizes: ImageSizes = new Map();
  let kept: PersistedTabSession | null = null;
  const pane: PaneStore = {
    paneId,
    ...slice,
    tabs,
    tableWrap,
    setTableWrap,
    editorSearch: createSearchState(() => shownDocument(pane)),
    previewSearch: createSearchState(() => shownDocument(pane)),
    imageSizes,
    keptClosed: () => kept,
    keepClosed: (session) => {
      kept = session;
      tabs.holdPendingSession(session);
    },
  };
  return pane;
}
