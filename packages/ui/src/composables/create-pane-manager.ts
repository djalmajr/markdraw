import { createSignal } from "solid-js";
import type { FSEntry } from "@markdraw/core/types.ts";
import type { Frontmatter } from "@markdraw/core/frontmatter.ts";
import type { TabId } from "@markdraw/core/tabs.ts";
import { createPaneStore, type EditorMode, type OnPaneDocumentMoved, type OnPaneTabSelected, type PaneStore } from "./create-pane-store.ts";
import type { TabState } from "./create-tab-store.ts";

/**
 * Single pane = single column. Two panes = vertical split with the
 * splitter handle between them. We cap at 2 by design (per the plan
 * doc); the limit is enforced inside `splitFromActive`. Going to 3+
 * would also force a redesign of `activePaneIndex` (currently a
 * 0|1 flag) and the layout in `AppShell`.
 */
const MAX_PANES = 2;

const DEFAULT_SPLIT_RATIO = 0.5;
const SPLIT_RATIO_STORAGE_KEY = "markdraw-pane-split-ratio";
const PANE_LAYOUT_STORAGE_KEY = "markdraw-pane-layout";
/** Constrain the splitter so neither pane collapses to 0px (the user
 *  could still close the pane via Cmd/Ctrl+W to dismiss it). */
const MIN_SPLIT_RATIO = 0.1;
const MAX_SPLIT_RATIO = 0.9;

interface PersistedPaneLayout {
  paneCount: number;
  activePaneIndex: number;
}

export interface PaneManager {
  panes: () => PaneStore[];
  activePaneIndex: () => number;
  /** Convenience accessor — equivalent to `panes()[activePaneIndex()]`. */
  activePane: () => PaneStore;
  setActivePane: (index: number) => void;

  splitRatio: () => number;
  setSplitRatio: (value: number) => void;

  /** Open and focus the second pane. Returns the new pane when created. */
  splitFromActive: () => PaneStore | undefined;

  /** Close the right pane and re-collapse to single-pane. The closing
   *  pane's tabs are merged into the remaining pane's strip in their
   *  order (MRK-72), buffers included, so a collapse never loses a tab
   *  or an edit. A file the survivor already holds follows the owner's
   *  nothing-is-lost decision (2026-12-16): skipped when the closing
   *  tab is clean or equal to the survivor's copy, moved in when the
   *  survivor's is clean, appended as a separate tab when both carry
   *  different unsaved edits. No confirmation dialog. */
  collapseRightPane: () => void;
  /** One tab moved to `target`, the other pane of a move, which holds the
   *  file already: the same nothing-is-lost rule as the collapse decides
   *  the one tab that keeps the text (MRK-330). The caller closes the
   *  moved tab in `source`. Gives back the id of the tab that holds the
   *  text now; `setTabMergeHandler` carries what travels with it. */
  mergeTabInto: (target: PaneStore, source: PaneStore, tab: TabState) => TabId;
  /** Called for every tab whose text the collapse moves, while the closing
   *  pane still holds it: what the app keeps beside the pane signals (undo
   *  steps, a preview conversion in flight, the include reader) moves with it. */
  setTabMergeHandler: (handler: TabMergeHandler | null) => void;
}

export interface TabMerge {
  source: PaneStore;
  target: PaneStore;
  /** The closing pane's tab. */
  tab: TabState;
  /** The id of the survivor's tab that holds its text now. */
  targetId: TabId;
}
export type TabMergeHandler = (merge: TabMerge) => void;

export interface PaneManagerConfig {
  /** Optional initial split ratio (0..1). Used by session restore so the
   *  splitter stays where the user left it. Defaults to the persisted
   *  value (or `DEFAULT_SPLIT_RATIO` if there isn't one). */
  initialSplitRatio?: number;
  /** Host activation when closing or reopening tabs through the store. */
  onTabSelected?: OnPaneTabSelected;
}

export function createPaneManager(config: PaneManagerConfig = {}): PaneManager {
  /** A search stays in its pane when the tab of its document goes to the other
   *  one, and follows it from there. A pane with its own tab of the document gets
   *  the new id from that tab. */
  const documentMoved: OnPaneDocumentMoved = (owner, from, to) => {
    for (const pane of paneList()) {
      if (pane === owner || pane.tabs.getTab(from)) continue;
      pane.editorSearch.follow(from, to);
      pane.previewSearch.follow(from, to);
    }
  };

  // Restore the persisted layout (pane count + active index) so the
  // user comes back to a 2-pane workspace if they had one. Each pane's
  // tab list is restored independently by its own `createPaneStore`
  // (via the pane-scoped storage key).
  const persistedLayout = readStoredLayout();
  const initialPaneCount = Math.min(2, Math.max(1, persistedLayout?.paneCount ?? 1));
  const initialPanes: PaneStore[] = [];
  for (let i = 0; i < initialPaneCount; i += 1) {
    initialPanes.push(createPaneStore(`pane-${i}`, config.onTabSelected, documentMoved));
  }
  const initialActive = persistedLayout
    ? Math.min(Math.max(0, persistedLayout.activePaneIndex), initialPaneCount - 1)
    : 0;

  const [paneList, setPaneList] = createSignal<PaneStore[]>(initialPanes);
  const [activeIndex, setActiveIndex] = createSignal(initialActive);

  const initialRatio = clamp(
    config.initialSplitRatio ?? readStoredSplitRatio() ?? DEFAULT_SPLIT_RATIO,
  );
  const [splitRatio, setSplitRatioInternal] = createSignal(initialRatio);

  // Plain function (not `createMemo`) so the index lookup re-runs on
  // every call. Solid still subscribes to `paneList` and `activeIndex`
  // for any consumer that reads `activePane()` inside a tracking
  // context (component, effect, memo). createMemo here would freeze
  // the first computed value when read outside a reactive root —
  // exactly the situation the bun:test domain tests run in.
  const activePane = (): PaneStore => {
    const list = paneList();
    const idx = activeIndex();
    return list[Math.min(Math.max(0, idx), list.length - 1)] ?? list[0]!;
  };

  function setActivePane(index: number) {
    const list = paneList();
    if (index < 0 || index >= list.length) return;
    setActiveIndex(index);
    persistLayout(list.length, index);
  }

  function setSplitRatio(value: number) {
    const next = clamp(value);
    setSplitRatioInternal(next);
    writeStoredSplitRatio(next);
  }

  function splitFromActive(): PaneStore | undefined {
    const list = paneList();
    if (list.length >= MAX_PANES) return;

    const newPane = createPaneStore(`pane-${list.length}`, config.onTabSelected, documentMoved);
    const next = [...list, newPane];
    setPaneList(next);
    // The newly opened pane becomes active so subsequent file-tree
    // clicks land there, matching VS Code's split-and-focus behavior.
    setActiveIndex(list.length);
    persistLayout(next.length, list.length);
    return newPane;
  }

  let onTabMerged: TabMergeHandler | null = null;

  function collapseRightPane(): void {
    const list = paneList();
    if (list.length <= 1) return;
    // MRK-72: merge the closing pane's tabs into the survivor's strip
    // BEFORE the store is discarded — both collapse callers rely on the
    // manager for this (they invoke `collapseRightPane` bare).
    mergeTabsInto(list[0]!, list[list.length - 1]!, (merge) => onTabMerged?.(merge));
    mergeKeptTabs(list[0]!, list[list.length - 1]!);
    const next = list.slice(0, -1);
    const index = Math.min(activeIndex(), next.length - 1);
    // Its store must not write the key again (a debounced write may be waiting).
    list[list.length - 1].tabs.discardSession();
    setPaneList(next);
    setActiveIndex(index);
    // Drop the now-orphaned pane's tab session so it doesn't haunt the
    // next reload as a phantom pane.
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.removeItem(`markdraw-tab-session-pane-${list.length - 1}`);
      }
    } catch {
      // ignore — non-essential
    }
    persistLayout(next.length, index);
  }

  function persistLayout(paneCount: number, activePaneIndex: number): void {
    try {
      if (typeof localStorage === "undefined") return;
      const layout: PersistedPaneLayout = { paneCount, activePaneIndex };
      localStorage.setItem(PANE_LAYOUT_STORAGE_KEY, JSON.stringify(layout));
    } catch {
      // ignore
    }
  }

  return {
    panes: paneList,
    activePaneIndex: activeIndex,
    activePane,
    setActivePane,
    splitRatio,
    setSplitRatio,
    splitFromActive,
    collapseRightPane,
    mergeTabInto: (target, source, tab) =>
      mergeOneTab(target, source, tab, new Map(), (merge) => onTabMerged?.(merge)),
    setTabMergeHandler: (handler) => { onTabMerged = handler; },
  };
}

function clamp(ratio: number): number {
  if (Number.isNaN(ratio)) return DEFAULT_SPLIT_RATIO;
  return Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, ratio));
}

/** The buffer a tab really holds: the active tab's working copy lives in
 *  the pane signals until a snapshot publishes it, and a snapshot written
 *  in this same synchronous turn is still staged in the browser build —
 *  so the signals are read directly, the way `moveTab` does it
 *  (apps/desktop/src/lib/tab-actions.ts), never snapshot-then-read. */
interface MergedBuffer {
  editorContent: string;
  savedContent: string;
  html: string;
  frontmatter: Frontmatter | null;
  editorMode: EditorMode;
}

function liveTabBuffer(pane: PaneStore, tab: TabState): MergedBuffer {
  // Only the active tab owns the pane's live working buffer, and a
  // `needsLoad` tab has none yet (it keeps needsLoad and no buffer).
  if (tab.id === pane.tabs.activeTabId() && !tab.needsLoad) {
    return {
      editorContent: pane.editorContent(),
      savedContent: pane.savedContent(),
      html: pane.html(),
      frontmatter: pane.frontmatter(),
      editorMode: pane.editorMode(),
    };
  }
  return {
    editorContent: tab.editorContent,
    savedContent: tab.savedContent,
    html: tab.html,
    frontmatter: tab.frontmatter,
    editorMode: tab.editorMode,
  };
}

/** MRK-72: move every tab of the closing pane into the survivor's tab
 *  store, in their order, with the buffers they really hold — unsaved
 *  edits survive the collapse. A file the survivor already holds follows
 *  the owner's nothing-is-lost decision (2026-12-16): skip when the
 *  closing tab is clean or its buffer equals the survivor's; move the
 *  closing buffer into the survivor's tab when that one is clean; append
 *  the closing tab as a separate `#n` tab when both versions carry
 *  different unsaved edits. A tab whose file was not read yet has no text
 *  of its own (MRK-164): it never overrides the other pane's copy, and it
 *  takes that copy's edit. Merged tabs land pinned and in the
 *  background: the tab store can pin but not unpin, and a background
 *  landing can never displace one of the survivor's own tabs. */
function mergeTabsInto(target: PaneStore, source: PaneStore, onMerged: TabMergeHandler): void {
  // Tabs this merge has already placed, with the buffer each one got: the
  // browser build stages signal writes until flush, so the pane does not have
  // them yet. `findTabByFile` below sees the staged tabs too, and the placed
  // record wins over it.
  const placed = new Map<string, PlacedTab>();
  for (const tab of source.tabs.tabs()) {
    // The empty "+" placeholder is not a file; the survivor's own
    // passthrough behaviour recreates one when needed.
    if (!tab.filePath) continue;
    mergeOneTab(target, source, tab, placed, onMerged);
  }
}

interface PlacedTab {
  id: TabId;
  editorContent: string;
  savedContent: string;
  needsLoad: boolean;
  active: boolean;
}

const mergedKey = (rootId: string, filePath: string) => `${rootId}\u0000${filePath}`;

/** One closing tab against the survivor's copy of its file, with the rule
 *  described on `mergeTabsInto`. Gives back the id of the tab that holds
 *  its text now — the survivor's when the closing text was clean or equal
 *  and only a `held` mark travelled. Shared with a tab moved to the other
 *  pane (MRK-330), which starts from an empty `placed`. */
function mergeOneTab(
  target: PaneStore, source: PaneStore, tab: TabState,
  placed: Map<string, PlacedTab>, onMerged: TabMergeHandler,
): TabId {
  const buffer = liveTabBuffer(source, tab);
  const key = mergedKey(tab.rootId, tab.filePath);
  const listed = target.tabs.findTabByFile(tab.filePath, tab.rootId);
  const survivor: PlacedTab | undefined = placed.get(key) ?? (listed
    ? { id: listed.id, ...liveTabBuffer(target, listed), needsLoad: listed.needsLoad, active: listed.id === target.tabs.activeTabId() }
    : undefined);

  if (!survivor) {
    // File the survivor does not hold: append in the background with
    // the live buffer.
    const id = openMergedTab(source, target, tab, buffer);
    onMerged({ source, target, tab, targetId: id });
    placed.set(key, { id, editorContent: buffer.editorContent, savedContent: buffer.savedContent, needsLoad: tab.needsLoad, active: false });
    return id;
  }

  const closingClean = tab.needsLoad || buffer.editorContent === buffer.savedContent;
  const sameBuffer = !survivor.needsLoad
    && buffer.editorContent === survivor.editorContent
    && buffer.savedContent === survivor.savedContent;
  // The tab that stays has the text that must not replace the one of the disk.
  if (sameBuffer && tab.held) target.tabs.updateTabContent(survivor.id, { held: true });
  if (closingClean || sameBuffer) return survivor.id;

  if (survivor.needsLoad || survivor.editorContent === survivor.savedContent) {
    // Survivor clean or not read yet: move the closing buffer into its tab
    // (the dirty state travels with it). `needsLoad: false` also tells a
    // read still running for that tab to give up (file-loader.ts). The disk
    // mark of an unread tab is about a text it never had, so the mark of the
    // text that moves in replaces it. A survivor that already read the new
    // version also takes the closing tab's mark: undoing the edit returns
    // to the old saved text, and the tab must read the disk again instead
    // of showing that text as if it was saved (MRK-195).
    target.tabs.updateTabContent(survivor.id, {
      ...buffer,
      includePaths: tab.includePaths,
      needsLoad: false,
      ...(tab.held ? { held: true } : {}),
      cameBack: tab.cameBack,
      ...(survivor.needsLoad || tab.diskChange ? { diskChange: tab.diskChange } : {}),
    });
    // A clean survivor may be the pane's preview tab (single-click open):
    // pin it, or the next single-click would recycle the slot and drop
    // the moved unsaved edits. No-op when it is already pinned.
    target.tabs.pinTab(survivor.id);
    if (survivor.active) {
      // The survivor tab is the survivor pane's live buffer: write the
      // signals too, or the next snapshot would overwrite the moved
      // buffer with the stale working copy.
      target.setEditorContent(buffer.editorContent);
      target.setSavedContent(buffer.savedContent);
      target.setHtml(buffer.html);
      target.setFrontmatter(buffer.frontmatter);
      target.setEditorMode(buffer.editorMode);
      // Its text is here: whatever read was running no longer matters.
      target.setLoading(false);
    }
    onMerged({ source, target, tab, targetId: survivor.id });
    placed.set(key, {
      id: survivor.id,
      editorContent: buffer.editorContent,
      savedContent: buffer.savedContent,
      needsLoad: false,
      active: survivor.active,
    });
    return survivor.id;
  }

  // Both dirty and different: append the closing tab as a separate tab
  // (`openTab` gives it a `#n` id) so both versions stay visible. The
  // local record keeps pointing at the first version.
  const id = openMergedTab(source, target, tab, buffer);
  onMerged({ source, target, tab, targetId: id });
  return id;
}

/** The saved tabs that the closing pane keeps closed go after the survivor's, as
 *  its open ones do. */
function mergeKeptTabs(target: PaneStore, source: PaneStore): void {
  const moved = source.keptClosed();
  if (!moved) return;
  const own = target.keptClosed();
  const tabs = [...(own?.tabs ?? [])];
  for (const tab of moved.tabs) {
    // Open for good in the survivor, it is one of its ordinary tabs from now on.
    if (target.tabs.findTabByFile(tab.filePath, tab.rootId)?.isPinned) continue;
    if (!tabs.some(({ rootId, filePath }) => rootId === tab.rootId && filePath === tab.filePath)) tabs.push(tab);
  }
  target.keepClosed({ tabs, activeTabId: own?.activeTabId ?? moved.activeTabId });
  target.tabs.persistSession();
}

function openMergedTab(source: PaneStore, target: PaneStore, tab: TabState, buffer: MergedBuffer): TabId {
  const entry: FSEntry = { name: tab.fileName, path: tab.filePath, kind: "file" };
  const id = target.tabs.openTab(entry, tab.rootId, { background: true, append: true });
  target.tabs.updateTabContent(id, {
    ...buffer,
    ...source.tabs.placeOf(tab.id),
    includePaths: tab.includePaths,
    needsLoad: tab.needsLoad,
    diskChange: tab.diskChange,
    held: tab.held,
    cameBack: tab.cameBack,
  });
  return id;
}

function readStoredSplitRatio(): number | undefined {
  try {
    if (typeof localStorage === "undefined") return undefined;
    const raw = localStorage.getItem(SPLIT_RATIO_STORAGE_KEY);
    if (!raw) return undefined;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function writeStoredSplitRatio(value: number): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(SPLIT_RATIO_STORAGE_KEY, String(value));
  } catch {
    // Quota / privacy mode — silently drop; non-essential.
  }
}

function readStoredLayout(): PersistedPaneLayout | undefined {
  try {
    if (typeof localStorage === "undefined") return undefined;
    const raw = localStorage.getItem(PANE_LAYOUT_STORAGE_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Partial<PersistedPaneLayout>;
    if (
      typeof parsed.paneCount === "number" &&
      typeof parsed.activePaneIndex === "number" &&
      parsed.paneCount >= 1 &&
      parsed.paneCount <= 2 &&
      parsed.activePaneIndex >= 0 &&
      parsed.activePaneIndex < parsed.paneCount
    ) {
      return parsed as PersistedPaneLayout;
    }
    return undefined;
  } catch {
    return undefined;
  }
}
