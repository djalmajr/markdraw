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

/** The height of one row, in px, with the space above it (`.tree-item` in index.css).
 *  Measured from the real rows when the tree has a layout. */
export const [treeRowHeight, setTreeRowHeight] = createSignal(29);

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

/** Told whether a block is near the screen, or undefined when nobody watches it. */
type Near = (visible: boolean | undefined) => void;

export interface TreeRowsController {
  virtualize: () => boolean;
  rowHeight: () => number;
  /** Register a block element with the tree's one IntersectionObserver. */
  observe: (el: HTMLElement, near: Near) => () => void;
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
  const registrations = new Map<Element, Near>();
  let observer: IntersectionObserver | null = null;
  let observerRoot: HTMLElement | null = null;
  let observerMargin = -1;
  /** The blocks of the last read of each folder: the path of the first entry, and the key. */
  const anchors = new Map<string, Map<string, string>>();
  let made = 0;
  /** Height of the list, for the margin of the observer. */
  const [screenHeight, setScreenHeight] = createSignal(0);
  const { virtualize } = options;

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
      for (const near of registrations.values()) near(undefined);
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
    () => ({ virtual: virtualize(), root: options.root(), height: screenHeight() }),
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
      const folder = `${rootId}\0${parentPath}`;
      const previous = anchors.get(folder);
      const starts: { at: number; key?: string }[] = [];
      /** The next block starts at `at`. The two before it become one when they fit in one:
       *  entries that come and go would leave more and more small blocks. The key of the
       *  bigger one stays, and its rows with it. */
      const joinBefore = (at: number) => {
        const [first, second] = starts.slice(-2);
        if (!first || !second || at - first.at > BLOCK_SIZE) return;
        starts.pop();
        if (!first.key || (second.key && at - second.at > second.at - first.at)) first.key = second.key;
      };
      const endAt = (at: number) => {
        const from = starts.at(-1)?.at ?? 0;
        for (let cut = from + BLOCK_SIZE; cut < at; cut += BLOCK_SIZE) {
          joinBefore(cut);
          starts.push({ at: cut });
        }
        joinBefore(at);
      };
      entries.forEach(({ path }, at) => {
        const key = previous?.get(path);
        if (at > 0 && !key) return;
        endAt(at);
        starts.push({ at, key });
      });
      endAt(entries.length);

      const next = new Map<string, string>();
      const result = starts.map(({ at, key = `${folder}\0${++made}` }, i): TreeRowsBlockData => {
        const slice = entries.slice(at, starts[i + 1]?.at);
        let rowCount = 0;
        for (const entry of slice) rowCount += countEntryRows(entry, ctx);
        next.set(slice[0]!.path, key);
        return { key, entries: slice, rowCount };
      });
      if (next.size > 0) anchors.set(folder, next);
      else anchors.delete(folder);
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
  renderItem: (entry: Accessor<FSEntry>) => JSX.Element;
}

/** The rows of one folder, in blocks of at most BLOCK_SIZE entries. In a small tree all of
 *  them have their rows; in a big one, a far block is an empty space of the same height.
 *  A tree that grows from one to the other keeps the elements that it has. */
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
  );
}

function TreeRowsBlock(props: {
  block: Accessor<TreeRowsBlockData>;
  rootId: string;
  parentPath: string;
  controller: () => TreeRowsController;
  renderItem: (entry: Accessor<FSEntry>) => JSX.Element;
}): JSX.Element {
  const [near, setNear] = createSignal<boolean | undefined>(undefined);
  let unobserve: (() => void) | undefined;
  onCleanup(() => unobserve?.());
  // Until the observer answers, a block stays as it is.
  const isNear = createMemo<boolean>((was) => !props.controller().virtualize() || (near() ?? was ?? false));
  // The blocks that the filter empties have no height and all are in one place, near or not.
  const drawn = createMemo(() =>
    !props.controller().virtualize()
    || (isNear() && props.block().rowCount > 0)
    || props.controller().isPinned(props.rootId, props.parentPath, props.block().entries));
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
          {/* A new read of the disk gives new entries: the row of the same path stays,
              and reads the new one. */}
          <For each={props.block().entries} keyed={(entry) => entry.path}>
            {(entry) => props.renderItem(entry)}
          </For>
        </NearRowsContext>
      </Show>
    </div>
  );
}
