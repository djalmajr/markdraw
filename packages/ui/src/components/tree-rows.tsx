import {
  createContext,
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  Show,
  useContext,
  type Accessor,
} from "solid-js";
import type { JSX } from "@solidjs/web";
import type { FSEntry } from "@markdraw/core/types.ts";

/** Entries per block of one folder, and the row count below which the tree
 *  draws every row as before (no observer, no placeholders). */
export const BLOCK_SIZE = 50;
export const SMALL_TREE_ROWS = 300;

/** The height of one row, in px. Measured from a real row when the tree has
 *  layout; tests without layout set it by hand. */
export const [treeRowHeight, setTreeRowHeight] = createSignal(28);

/** The state a folder's row counts depend on. */
export interface TreeRowCountContext {
  visiblePaths: () => Set<string>;
  isExpanded: (path: string) => boolean;
  forceExpand: boolean;
}

export interface TreeRowsBlockData {
  /** Stable identity of the block across reads of the tree. */
  key: string;
  entries: FSEntry[];
  /** Rows this block shows: its entries plus the rows of open folders inside. */
  rowCount: number;
}

export interface TreeRowsController {
  virtualize: () => boolean;
  rowHeight: () => number;
  /** Register a block element with the tree's one IntersectionObserver. */
  observe: (el: HTMLElement, near: (visible: boolean) => void) => () => void;
  /** True when the block holds a row that must be on the page. */
  isPinned: (rootId: string, parentPath: string, entries: FSEntry[]) => boolean;
  /** Stable blocks of at most BLOCK_SIZE entries for one folder. */
  blocks: (
    rootId: string,
    parentPath: string,
    entries: FSEntry[],
    ctx: TreeRowCountContext,
  ) => TreeRowsBlockData[];
}

export const TreeRowsContext = createContext<TreeRowsController | null>(null);

/** True when the row's block is drawn (near the screen or pinned). */
export const NearRowsContext = createContext<Accessor<boolean>>(() => false);

/** Whether a folder shows its children (the same rule as FileTreeItem). */
export function isOpenFolder(
  entry: FSEntry,
  isExpanded: (path: string) => boolean,
  forceExpand: boolean,
): boolean {
  return entry.kind === "directory"
    && (isExpanded(entry.path) || (forceExpand && !entry.unread));
}

/** Rows one entry contributes: itself when the filter shows it, plus every
 *  visible row of an open folder inside it. */
export function countEntryRows(entry: FSEntry, ctx: TreeRowCountContext): number {
  if (!ctx.visiblePaths().has(entry.path)) return 0;
  let count = 1;
  if (isOpenFolder(entry, ctx.isExpanded, ctx.forceExpand)) {
    for (const child of entry.children ?? []) count += countEntryRows(child, ctx);
  }
  return count;
}

/** Rows the tree can show when the filter is clear — used to decide once
 *  whether the tree is big enough to virtualize, so narrowing a filter never
 *  mounts every hidden row. */
export function countAllRows(
  entries: FSEntry[],
  isExpanded: (path: string) => boolean,
  forceExpand: boolean,
): number {
  let count = 0;
  for (const entry of entries) {
    count += 1;
    if (isOpenFolder(entry, isExpanded, forceExpand)) {
      count += countAllRows(entry.children ?? [], isExpanded, forceExpand);
    }
  }
  return count;
}

/** Every row the data shows, in the order of the screen. */
export function collectRowKeys(
  entries: FSEntry[],
  rootId: string,
  ctx: TreeRowCountContext,
  out: Array<{ path: string; rootId: string; kind: FSEntry["kind"]; expanded: boolean; entry: FSEntry }>,
): void {
  for (const entry of entries) {
    if (!ctx.visiblePaths().has(entry.path)) continue;
    const expanded = isOpenFolder(entry, ctx.isExpanded, ctx.forceExpand);
    out.push({ path: entry.path, rootId, kind: entry.kind, expanded, entry });
    if (expanded) collectRowKeys(entry.children ?? [], rootId, ctx, out);
  }
}

/** Distance between two adjacent row tops in real layout; null when there are
 *  not two rows to measure. */
export function measureTreeRowHeight(list: HTMLElement): number | null {
  const tops: number[] = [];
  for (const el of list.querySelectorAll<HTMLElement>(".tree-item")) {
    const rect = el.getBoundingClientRect();
    if (rect.height > 0) tops.push(rect.top);
  }
  tops.sort((a, b) => a - b);
  let stride = Infinity;
  for (let i = 1; i < tops.length; i++) {
    const delta = tops[i] - tops[i - 1];
    if (delta > 1 && delta < stride) stride = delta;
  }
  return stride < Infinity ? stride : null;
}

/** Plain chunking used when there is no controller (standalone rows). */
function plainBlocks(
  rootId: string,
  parentPath: string,
  entries: FSEntry[],
  ctx: TreeRowCountContext,
): TreeRowsBlockData[] {
  const blocks: TreeRowsBlockData[] = [];
  for (let start = 0; start < entries.length; start += BLOCK_SIZE) {
    const slice = entries.slice(start, start + BLOCK_SIZE);
    let rowCount = 0;
    for (const entry of slice) rowCount += countEntryRows(entry, ctx);
    blocks.push({ key: `${rootId}\0${parentPath}\0${slice[0]!.path}`, entries: slice, rowCount });
  }
  return blocks;
}

const standaloneController: TreeRowsController = {
  virtualize: () => false,
  rowHeight: treeRowHeight,
  observe: () => () => {},
  isPinned: () => false,
  blocks: plainBlocks,
};

export interface TreeRowsControllerOptions {
  /** The element that scrolls (.file-tree-list). */
  root: () => HTMLElement | null;
  virtualize: () => boolean;
  /** `${rootId}\0${path}` keys of rows whose blocks must stay drawn. */
  pinned: () => Set<string>;
}

/** One IntersectionObserver for the whole tree, plus the anchor-stable blocks
 *  of each folder and the measurement of one row's height. */
export function createTreeRowsController(options: TreeRowsControllerOptions): TreeRowsController {
  const registrations = new Map<Element, (visible: boolean) => void>();
  let observer: IntersectionObserver | null = null;
  let observerRoot: HTMLElement | null = null;
  let observerMargin = -1;
  /** Anchors (first entry path of each block) of the last read, per folder. */
  const anchors = new Map<string, string[]>();
  /** Height of the scrolling element, tracked so a hidden tree draws as today. */
  const [screenHeight, setScreenHeight] = createSignal(0);
  const virtualize = () =>
    options.virtualize() && Math.max(options.root()?.clientHeight ?? 0, screenHeight()) > 0;

  // Watching a real row catches font and density changes even when the scroll
  // container keeps its own size.
  let watchedRow: Element | null = null;
  const rowResize = typeof ResizeObserver !== "undefined"
    ? new ResizeObserver(() => measure())
    : null;
  function measure() {
    const list = options.root();
    if (!list) return;
    setScreenHeight(list.clientHeight);
    const height = measureTreeRowHeight(list);
    if (height !== null) setTreeRowHeight(height);
    const row = list.querySelector(".tree-item");
    if (row && row !== watchedRow) {
      rowResize?.disconnect();
      watchedRow = row;
      if (rowResize) rowResize.observe(row);
    }
  }
  onCleanup(() => rowResize?.disconnect());

  function syncObserver() {
    const list = options.root();
    const margin = list ? Math.max(list.clientHeight, 0) : 0;
    if (!virtualize() || !list || typeof IntersectionObserver === "undefined") {
      observer?.disconnect();
      observer = null;
      observerRoot = null;
      observerMargin = -1;
      return;
    }
    if (observer && observerRoot === list && observerMargin === margin) return;
    observer?.disconnect();
    observerRoot = list;
    observerMargin = margin;
    observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        registrations.get(entry.target)?.(entry.isIntersecting);
      }
    }, { root: list, rootMargin: `${margin}px 0px ${margin}px 0px`, threshold: 0 });
    for (const el of registrations.keys()) observer.observe(el);
  }

  createEffect(
    () => ({ virtual: virtualize(), root: options.root() }),
    () => syncObserver(),
  );

  // Measure once the rows are there, and again when the font or the density
  // changes the height of a row.
  if (typeof ResizeObserver !== "undefined") {
    const ro = new ResizeObserver(() => measure());
    createEffect(
      () => options.root(),
      (list) => {
        if (!list) return;
        ro.disconnect();
        ro.observe(list);
        queueMicrotask(measure);
        onCleanup(() => ro.disconnect());
      },
    );
  }
  if (typeof window !== "undefined") {
    window.addEventListener("resize", measure);
    onCleanup(() => window.removeEventListener("resize", measure));
  }
  if (typeof document !== "undefined" && document.fonts?.ready) {
    void document.fonts.ready.then(measure);
  }

  onCleanup(() => observer?.disconnect());

  return {
    virtualize,
    rowHeight: treeRowHeight,
    observe(el, near) {
      registrations.set(el, near);
      observer?.observe(el);
      return () => {
        registrations.delete(el);
        observer?.unobserve(el);
      };
    },
    isPinned(rootId, parentPath, entries) {
      const pinned = options.pinned();
      if (pinned.size === 0) return false;
      const key = `${rootId}\0${parentPath}`;
      for (const entry of entries) {
        const prefix = `${rootId}\0${entry.path}`;
        for (const target of pinned) {
          if (target === prefix || target.startsWith(`${prefix}/`) || target.startsWith(`${prefix}\0`)) return true;
        }
      }
      return false;
    },
    blocks(rootId, parentPath, entries, ctx) {
      const key = `${rootId}\0${parentPath}`;
      if (entries.length === 0) {
        anchors.delete(key);
        return [];
      }
      const previous = anchors.get(key);
      const starts: number[] = [0];
      if (previous) {
        let from = 1;
        for (const anchor of previous) {
          if (anchor === entries[0]!.path) continue;
          // Anchors are in ascending order: start the search where the last
          // one landed, so a list of thousands is scanned once per read.
          const at = entries.findIndex((entry, i) => i >= from && entry.path === anchor);
          if (at >= 0) {
            starts.push(at);
            from = at + 1;
          }
        }
      }
      const result: TreeRowsBlockData[] = [];
      const nextAnchors: string[] = [];
      for (let b = 0; b < starts.length; b++) {
        const start = starts[b]!;
        const end = b + 1 < starts.length ? starts[b + 1]! : entries.length;
        for (let at = start; at < end; at += BLOCK_SIZE) {
          const slice = entries.slice(at, Math.min(at + BLOCK_SIZE, end));
          let rowCount = 0;
          for (const entry of slice) rowCount += countEntryRows(entry, ctx);
          nextAnchors.push(slice[0]!.path);
          // A block whose entries are all hidden by the filter shows no rows
          // and takes no height: render no element for it.
          if (rowCount > 0) result.push({ key: `${key}\0${slice[0]!.path}`, entries: slice, rowCount });
        }
      }
      anchors.set(key, nextAnchors);
      return result;
    },
  };
}

export interface TreeRowsProps {
  entries: FSEntry[];
  depth: number;
  rootId: string;
  parentPath: string;
  visiblePaths: () => Set<string>;
  isExpanded: (path: string) => boolean;
  forceExpand?: boolean;
  renderItem: (entry: FSEntry) => JSX.Element;
}

/** The rows of one folder: all of them in a small tree, otherwise blocks of
 *  at most BLOCK_SIZE entries, with a height-holding placeholder for the far
 *  ones. */
export function TreeRows(props: TreeRowsProps): JSX.Element {
  const controller = () => useContext(TreeRowsContext) ?? standaloneController;
  const blocks = createMemo(() => controller().blocks(
    props.rootId,
    props.parentPath,
    props.entries,
    {
      visiblePaths: props.visiblePaths,
      isExpanded: props.isExpanded,
      forceExpand: props.forceExpand === true,
    },
  ));

  return (
    <Show
      when={controller().virtualize()}
      fallback={
        <For each={props.entries}>
          {(entry) => props.renderItem(entry)}
        </For>
      }
    >
      <For each={blocks()} keyed={(block) => block.key}>
        {(block) => (
          <TreeRowsBlock
            block={block}
            rootId={props.rootId}
            parentPath={props.parentPath}
            controller={controller}
            renderItem={props.renderItem}
          />
        )}
      </For>
    </Show>
  );
}

/** Calls of `props.renderItem` happen once per key, so the entry is handed as
 *  a proxy over the keyed accessor: any field read stays reactive to a new
 *  object for the same path, without remounting the row. */
function reactiveEntry(item: Accessor<FSEntry>): FSEntry {
  return {
    get name() { return item().name; },
    get path() { return item().path; },
    get kind() { return item().kind; },
    get unread() { return item().unread; },
    get onDemand() { return item().onDemand; },
    get children() { return item().children; },
    get handle() { return item().handle; },
    get file() { return item().file; },
  };
}

function TreeRowsBlock(props: {
  block: Accessor<TreeRowsBlockData>;
  rootId: string;
  parentPath: string;
  controller: () => TreeRowsController;
  renderItem: (entry: FSEntry) => JSX.Element;
}): JSX.Element {
  const [near, setNear] = createSignal(false);
  let unobserve: (() => void) | undefined;
  onCleanup(() => unobserve?.());
  const drawn = createMemo(() => {
    const controller = props.controller();
    if (!controller.virtualize()) return true;
    return near()
      || controller.isPinned(props.rootId, props.parentPath, props.block().entries);
  });
  const height = () => props.block().rowCount * props.controller().rowHeight();

  return (
    <div
      class="tree-rows-block"
      ref={(node) => {
        unobserve = props.controller().observe(node, setNear);
      }}
      aria-hidden={drawn() ? undefined : "true"}
    >
      <Show
        when={drawn()}
        fallback={<div class="tree-rows-gap" style={{ height: `${height()}px` }} aria-hidden="true" />}
      >
        <NearRowsContext value={drawn}>
          {/* Keyed by path: a new read of the tree keeps the row elements of
              blocks whose entries did not change. The proxy reads the current
              entry through Solid's accessor, so a changed entry still updates. */}
          <For each={props.block().entries} keyed={(entry) => entry.path}>
            {(entry) => props.renderItem(reactiveEntry(entry))}
          </For>
        </NearRowsContext>
      </Show>
    </div>
  );
}
