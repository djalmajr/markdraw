import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSignal, flush, Show } from "solid-js";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import type { FSEntry, QualifiedPath, WorkspaceRoot } from "@markdraw/core/types.ts";
import { AppProvider } from "../context/app-context.tsx";
import type { AppState } from "../composables/create-app-state.ts";
import { createFileTreeExpansion } from "../composables/create-file-tree-expansion.ts";
import { FileTree } from "./file-tree.tsx";
import { setActiveDragItem, setSiblingDropParent } from "./tree-dnd.ts";
import {
  BLOCK_SIZE,
  createTreeRowsController,
  setTreeRowHeight,
  TreeRows,
  TreeRowsContext,
} from "./tree-rows.tsx";

const ROW = 28;
setTreeRowHeight(ROW);

class FakeObserver implements IntersectionObserver {
  static instances: FakeObserver[] = [];
  readonly root: Element | Document | null;
  readonly rootMargin: string;
  readonly thresholds = [0];
  readonly elements = new Set<Element>();
  constructor(private readonly callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
    this.root = options?.root ?? null;
    this.rootMargin = options?.rootMargin ?? "0px";
    FakeObserver.instances.push(this);
  }
  observe(el: Element) { this.elements.add(el); }
  unobserve(el: Element) { this.elements.delete(el); }
  disconnect() { this.elements.clear(); }
  takeRecords(): IntersectionObserverEntry[] { return []; }
  report(predicate: (el: Element) => boolean, isIntersecting: boolean): void {
    const entries = [...this.elements].filter(predicate)
      .map((target) => ({ isIntersecting, target } as IntersectionObserverEntry));
    if (entries.length > 0) this.callback(entries, this);
    flush();
  }
}

function activeObserver(): FakeObserver {
  const observer = FakeObserver.instances.filter((o) => o.elements.size > 0).at(-1);
  if (!observer) throw new Error("no observer with elements");
  return observer;
}

const clientHeightDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");

beforeEach(() => {
  FakeObserver.instances.length = 0;
  setTreeRowHeight(ROW);
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList.contains("file-tree-list") ? 600 : 0;
    },
  });
  vi.stubGlobal("IntersectionObserver", FakeObserver);
});

afterEach(() => {
  cleanup();
  if (clientHeightDescriptor) Object.defineProperty(HTMLElement.prototype, "clientHeight", clientHeightDescriptor);
  else Reflect.deleteProperty(HTMLElement.prototype, "clientHeight");
  setActiveDragItem(null);
  setSiblingDropParent(null);
  vi.unstubAllGlobals();
});

function file(name: string, path = name): FSEntry {
  return { name, path, kind: "file" };
}
function dir(name: string, children: FSEntry[], path = name): FSEntry {
  return { name, path, kind: "directory", children };
}
function makeRoot(id: string, name: string, entries: FSEntry[]): WorkspaceRoot {
  return { id, name, entries, collapsed: false };
}

function makeAppStub(): AppState {
  const [editingPath, setEditingPath] = createSignal<QualifiedPath | null>(null);
  const [creatingAt, setCreatingAt] = createSignal<null>(null);
  const [moveClipboard, setMoveClipboard] = createSignal<null>(null);
  const [folderToShow, setFolderToShow] = createSignal<QualifiedPath | null>(null);
  return {
    editingPath, setEditingPath, creatingAt, setCreatingAt,
    moveClipboard, setMoveClipboard, folderToShow, setFolderToShow,
    selectedFile: () => null, setSelectedFile: vi.fn(),
    isDirty: () => false, isPathDirty: () => false,
  } as unknown as AppState;
}

function manyFiles(folders: number, perFolder: number): FSEntry[] {
  const out: FSEntry[] = [];
  for (let f = 0; f < folders; f++) {
    const children: FSEntry[] = [];
    for (let i = 0; i < perFolder; i++) children.push(file(`f${f}-${i}.md`, `d${f}/f${f}-${i}.md`));
    out.push(dir(`d${f}`, children, `d${f}`));
  }
  return out;
}

function mountTree(host: {
  roots?: () => WorkspaceRoot[];
  expansion?: ReturnType<typeof createFileTreeExpansion>;
  app?: AppState;
  selectedPath?: string | null;
  selectedRootId?: string | null;
  onMove?: () => void;
  onDelete?: () => Promise<void>;
  onRename?: () => Promise<void>;
} = {}) {
  const roots = host.roots ?? (() => [makeRoot("r1", "vault", manyFiles(10, 40))]);
  const expansion = host.expansion ?? createFileTreeExpansion();
  const app = host.app ?? makeAppStub();
  const view = render(() => (
    <AppProvider state={app}>
      <FileTree
        roots={roots()}
        expansion={expansion}
        selectedPath={host.selectedPath ?? null}
        selectedRootId={host.selectedRootId ?? null}
        onSelect={() => {}}
        onMove={host.onMove ?? vi.fn()}
        onCopy={vi.fn()}
        onDelete={host.onDelete ?? vi.fn(async () => {})}
        onRename={host.onRename ?? vi.fn(async () => {})}
      />
    </AppProvider>
  ));
  const nav = () => view.container.querySelector<HTMLElement>("nav.file-tree")!;
  const row = (path: string, rootId?: string) =>
    view.container.querySelector<HTMLElement>(
      `.tree-item[data-path="${path}"]${rootId ? `[data-root-id="${rootId}"]` : ""}`,
    );
  const press = (key: string, more: Record<string, unknown> = {}) => {
    fireEvent.keyDown(document.activeElement ?? nav(), { key, ...more });
    flush();
  };
  return { ...view, app, expansion, nav, row, press };
}

describe("a big tree that comes to the screen", () => {
  it("draws no far row, also before anybody can measure the list", () => {
    // As in the browser: an element that is not on the page yet has no height.
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get(this: HTMLElement) { return this.isConnected && this.classList.contains("file-tree-list") ? 600 : 0; },
    });
    const drawn = new Set<string>();
    const write = Element.prototype.setAttribute;
    vi.spyOn(Element.prototype, "setAttribute").mockImplementation(function (this: Element, name, value) {
      if (name === "data-path") drawn.add(value);
      write.call(this, name, value);
    });
    const expansion = createFileTreeExpansion();
    const roots = [makeRoot("r1", "vault", manyFiles(10, 200))];
    expansion.expandPaths("r1", roots[0]!.entries.map((entry) => entry.path));
    mountTree({ roots: () => roots, expansion });
    flush();
    expect(drawn.size).toBeLessThan(100);
  });
});

describe("the blocks of a folder that changes", () => {
  it("are its entries in order, never too many nor too small, and the same for the same entries", () => {
    const visible = new Set<string>();
    const controller = createTreeRowsController({ root: () => null, virtualize: () => true, pinned: () => new Set() });
    const blocksOf = (entries: FSEntry[]) => controller.blocks("r1", "", entries, {
      visiblePaths: () => visible, isExpanded: () => false, forceExpand: false,
    });
    let seed = 7;
    const random = (below: number) => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) % below;
    let made = 0;
    const fresh = () => file(`f${made++}.md`);
    let entries = Array.from({ length: 200 }, fresh);
    const wrong: string[] = [];
    for (let step = 0; step < 3000; step += 1) {
      const at = random(entries.length + 1);
      const change = random(6);
      if (change === 0) entries = entries.toSpliced(at, 0, fresh());
      else if (change === 1) entries = entries.toSpliced(at, 1 + random(3));
      else if (change === 2) entries = entries.toSpliced(at, 1, fresh());
      else if (change === 3) entries = [...entries.slice(at), ...entries.slice(0, at)];
      else if (change === 4) entries = entries.toSpliced(at, 0, ...Array.from({ length: random(entries.length > 1500 ? 2 : 120) }, fresh));
      else if (random(60) === 0) entries = Array.from({ length: random(300) }, fresh);
      const blocks = blocksOf(entries);
      const sizes = blocks.map((block) => block.entries.length);
      if (blocks.flatMap((block) => block.entries).some((entry, i) => entry !== entries[i]) || sizes.reduce((a, b) => a + b, 0) !== entries.length) wrong.push(`${step}: entries`);
      if (sizes.some((size) => size < 1 || size > BLOCK_SIZE)) wrong.push(`${step}: size ${sizes}`);
      if (sizes.some((size, i) => i > 0 && size + sizes[i - 1]! <= BLOCK_SIZE)) wrong.push(`${step}: neighbours ${sizes}`);
      const keys = blocks.map((block) => block.key);
      if (new Set(keys).size !== keys.length) wrong.push(`${step}: key twice`);
      if (blocksOf([...entries]).some((block, i) => block.key !== keys[i])) wrong.push(`${step}: other keys`);
    }
    expect(wrong).toEqual([]);
  });
});

describe("TreeRows — blocks of one folder", () => {
  function mountBlocks(entries: FSEntry[], pinned: () => Set<string> = () => new Set(), expanded: (p: string) => boolean = () => false) {
    let scroll: HTMLElement | undefined;
    const controller = createTreeRowsController({
      root: () => scroll ?? null,
      virtualize: () => true,
      pinned,
    });
    const paths = new Set<string>();
    const visit = (list: FSEntry[]) => {
      for (const entry of list) {
        paths.add(entry.path);
        visit(entry.children ?? []);
      }
    };
    visit(entries);
    const view = render(() => (
      <div class="file-tree-list" ref={(el) => (scroll = el)}>
        <TreeRowsContext value={controller}>
          <TreeRows
            entries={entries}
            depth={1}
            rootId="r1"
            parentPath=""
            visiblePaths={() => paths}
            isExpanded={expanded}
            renderItem={(entry) => (
              <div class="tree-item" data-path={entry().path} data-root-id="r1">{entry().name}</div>
            )}
          />
        </TreeRowsContext>
      </div>
    ));
    flush();
    const blocks = () => Array.from(view.container.querySelectorAll<HTMLElement>(".tree-rows-block"));
    return { ...view, controller, blocks };
  }

  it("splits 120 entries into blocks of at most 50 with the measured height and no rows far away", () => {
    const entries = Array.from({ length: 120 }, (_, i) => file(`f${i}.md`));
    const { blocks } = mountBlocks(entries);
    expect(blocks()).toHaveLength(3);
    const gaps = blocks().map((b) => b.querySelector<HTMLElement>(".tree-rows-gap"));
    expect(gaps.map((g) => Number(g?.style.height.replace("px", "")))).toEqual([
      50 * ROW, 50 * ROW, 20 * ROW,
    ]);
    expect(blocks().every((b) => b.querySelectorAll(".tree-item").length === 0)).toBe(true);
    expect(BLOCK_SIZE).toBe(50);
  });

  it("gives a block its rows near the screen and takes them back when it leaves", () => {
    const entries = Array.from({ length: 120 }, (_, i) => file(`f${i}.md`));
    const { blocks } = mountBlocks(entries);
    const middle = blocks()[1]!;
    activeObserver().report((el) => el === middle, true);
    expect(middle.querySelectorAll(".tree-item")).toHaveLength(50);
    expect(middle.querySelector(".tree-rows-gap")).toBeNull();
    activeObserver().report((el) => el === middle, false);
    expect(middle.querySelectorAll(".tree-item")).toHaveLength(0);
    expect(middle.querySelector(".tree-rows-gap")?.style.height).toBe(`${50 * ROW}px`);
  });

  it("counts the open folders inside a block in its height", () => {
    const entries = [dir("open", [file("a.md", "open/a.md"), file("b.md", "open/b.md")], "open")];
    const { blocks } = mountBlocks(entries, () => new Set(), () => true);
    expect(blocks()[0]!.querySelector<HTMLElement>(".tree-rows-gap")?.style.height).toBe(`${3 * ROW}px`);
  });

  it("draws the block of a pinned row, of a name field, and of an ancestor of a pinned path", () => {
    const entries = Array.from({ length: 120 }, (_, i) => file(`f${i}.md`));
    const [pinned, setPinned] = createSignal(new Set([`r1\0f77.md`]));
    const { blocks } = mountBlocks(entries, pinned);
    expect(blocks()[1]!.querySelectorAll(".tree-item")).toHaveLength(50);
    expect(blocks()[0]!.querySelectorAll(".tree-item")).toHaveLength(0);
    setPinned(new Set([`r1\0f110.md`]));
    flush();
    expect(blocks()[1]!.querySelectorAll(".tree-item")).toHaveLength(0);
    expect(blocks()[2]!.querySelectorAll(".tree-item")).toHaveLength(20);
  });

  it("marks only far placeholders aria-hidden, with no role or focusable content", () => {
    const entries = Array.from({ length: 120 }, (_, i) => file(`f${i}.md`));
    const { blocks } = mountBlocks(entries);
    for (const block of blocks()) {
      expect(block.getAttribute("aria-hidden")).toBe("true");
      expect(block.querySelectorAll("[tabindex], [role], button, input")).toHaveLength(0);
    }
    activeObserver().report((el) => el === blocks()[0], true);
    expect(blocks()[0]!.getAttribute("aria-hidden")).toBeNull();
    expect(blocks()[1]!.getAttribute("aria-hidden")).toBe("true");
  });
});

describe("FileTree with more than 300 rows", () => {
  it("observes one observer on .file-tree-list with one screen above and below", () => {
    const tree = mountTree();
    tree.expansion.expandPaths("r1", Array.from({ length: 10 }, (_, i) => `d${i}`));
    flush();
    // The ten rows from before the tree was big have their own ones still.
    const observers = FakeObserver.instances.filter((o) => [...o.elements].some((el) => el.matches(".tree-rows-block")));
    expect(observers).toHaveLength(1);
    expect(observers[0]!.root).toBe(tree.nav().querySelector(".file-tree-list"));
    expect(observers[0]!.rootMargin).toMatch(/^\d+px 0px \d+px 0px$/);
    expect(tree.nav().querySelectorAll(".tree-item").length).toBeLessThan(400);
  });

  it("[R3] navigates by data from Home to End and across rows with no element, and marks the focused row", () => {
    const tree = mountTree();
    tree.expansion.expandPaths("r1", Array.from({ length: 10 }, (_, i) => `d${i}`));
    flush();
    tree.nav().focus();
    tree.press("End");
    expect(tree.nav().querySelector<HTMLElement>(".tree-item.focused")?.dataset.path).toBe("d9/f9-39.md");
    tree.press("Home");
    // MRK-418/S3: the first row on the screen is the workspace's header.
    expect(tree.nav().querySelector(".workspace-root-header.focused")).not.toBeNull();
    // Down through 1,000 rows: each key lands on the next row in data order,
    // even though almost none of them are on the page.
    for (let i = 0; i < 1000; i++) tree.press("ArrowDown");
    expect(tree.nav().querySelector<HTMLElement>(".tree-item.focused")?.dataset.path).toBe("d9/f9-39.md");
    tree.press("ArrowLeft");
    expect(tree.nav().querySelector<HTMLElement>(".tree-item.focused")?.dataset.path).toBe("d9");
    tree.press("ArrowUp");
    expect(tree.nav().querySelector<HTMLElement>(".tree-item.focused")?.dataset.path).toBe("d8/f8-39.md");
  });

  it("[R3] F2, Delete, copy, cut and paste act on a row that had no element", () => {
    const editing = vi.fn(async () => {});
    const trashed = vi.fn(async () => {});
    const tree = mountTree({ onRename: editing, onDelete: trashed });
    tree.expansion.expandPaths("r1", Array.from({ length: 10 }, (_, i) => `d${i}`));
    flush();
    tree.nav().focus();
    tree.press("End");
    expect(tree.row("d9/f9-39.md")).not.toBeNull();
    tree.press("F2");
    expect(tree.app.editingPath()).toMatchObject({ path: "d9/f9-39.md" });
    tree.app.setEditingPath(null);
    flush();
    tree.press("c", { ctrlKey: true });
    expect(tree.app.moveClipboard()).toMatchObject({ mode: "copy", entry: { path: "d9/f9-39.md" } });
    tree.press("x", { ctrlKey: true });
    expect(tree.app.moveClipboard()).toMatchObject({ mode: "cut", entry: { path: "d9/f9-39.md" } });
    tree.press("Delete");
    expect(trashed).toHaveBeenCalledWith(expect.objectContaining({ path: "d9/f9-39.md" }), "r1");
    tree.press("Home");
    tree.press("v", { ctrlKey: true });
    expect(tree.app.moveClipboard()).toBeNull();
  });

  it("[R4] brings a far selected row onto the page and scrolls to it", async () => {
    const spy = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
    try {
      const expansion = createFileTreeExpansion();
      expansion.expandPaths("r1", Array.from({ length: 10 }, (_, i) => `d${i}`));
      const tree = mountTree({ expansion, selectedPath: "d9/f9-39.md", selectedRootId: "r1" });
      flush();
      await new Promise((resolve) => queueMicrotask(resolve));
      flush();
      const el = tree.row("d9/f9-39.md", "r1");
      expect(el?.classList.contains("focused")).toBe(true);
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("[R4] a folder link expands and reveals a row that had no element", async () => {
    const spy = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
    try {
      const [roots] = createSignal([makeRoot("r1", "vault", manyFiles(10, 40))]);
      const app = makeAppStub();
      const tree = mountTree({ roots, app });
      expect(tree.row("d8/f8-10.md", "r1")).toBeNull();
      app.setFolderToShow?.({ path: "d8/f8-10.md", rootId: "r1" });
      flush();
      await new Promise((resolve) => queueMicrotask(resolve));
      flush();
      expect(tree.expansion.isPathExpanded("r1", "d8")).toBe(true);
      expect(tree.row("d8/f8-10.md", "r1")?.classList.contains("focused")).toBe(true);
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("[R4] scrolls when a far row arrives from an async read", async () => {
    const scrolled: string[] = [];
    const spy = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) {
      scrolled.push(this.dataset.path ?? this.className);
    });
    try {
      const [roots, setRoots] = createSignal([
        makeRoot("r1", "vault", [dir("d8", [], "d8"), ...manyFiles(8, 40)]),
      ]);
      const app = makeAppStub();
      const tree = mountTree({ roots, app });
      app.setFolderToShow?.({ path: "d8/f8-10.md", rootId: "r1" });
      flush();
      await new Promise((resolve) => queueMicrotask(resolve));
      flush();
      expect(scrolled).toEqual([]);
      const fresh = roots().map((root) => ({
        ...root,
        entries: root.entries.map((e) => e.path === "d8"
          ? dir("d8", [file("f8-10.md", "d8/f8-10.md")], "d8")
          : e),
      }));
      setRoots(fresh);
      flush();
      await new Promise((resolve) => queueMicrotask(resolve));
      flush();
      expect(tree.row("d8/f8-10.md", "r1")).not.toBeNull();
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("[R5] keeps the rows of the dragged entry and of the drop folder even far from the screen", () => {
    const tree = mountTree();
    tree.expansion.expandPaths("r1", Array.from({ length: 10 }, (_, i) => `d${i}`));
    flush();
    expect(tree.row("d1/f1-0.md")).toBeNull();
    setActiveDragItem({ path: "d1/f1-0.md", rootId: "r1", name: "f1-0.md", kind: "file" });
    setSiblingDropParent({ path: "d8", rootId: "r1" });
    flush();
    expect(tree.row("d1/f1-0.md")).not.toBeNull();
    expect(tree.row("d8")).not.toBeNull();
    expect(tree.row("d8")?.closest(".tree-item-wrapper")?.classList.contains("drop-into")).toBe(true);
  });

  it("[R6] a new read keeps the blocks that did not change, including after an entry is made above", () => {
    const [roots, setRoots] = createSignal([makeRoot("r1", "vault", manyFiles(10, 40))]);
    const tree = mountTree({ roots });
    tree.expansion.expandPaths("r1", Array.from({ length: 10 }, (_, i) => `d${i}`));
    flush();
    // Pin a far block so its rows exist and can be compared by identity.
    setActiveDragItem({ path: "d8/f8-10.md", rootId: "r1", name: "f8-10.md", kind: "file" });
    flush();
    const before = tree.row("d8/f8-10.md");
    const blockBefore = before?.closest(".tree-rows-block");
    expect(blockBefore).not.toBeNull();
    setRoots([makeRoot("r1", "vault", manyFiles(10, 40))]);
    flush();
    expect(tree.row("d8/f8-10.md")).toBe(before);
    expect(tree.row("d8/f8-10.md")?.closest(".tree-rows-block")).toBe(blockBefore);
    // A made file in an earlier folder shifts the data; the unchanged block stays.
    const grown = manyFiles(10, 40);
    grown[0]!.children = [file("new.md", "d0/new.md"), ...grown[0]!.children];
    setRoots([makeRoot("r1", "vault", grown)]);
    flush();
    expect(tree.row("d8/f8-10.md")).toBe(before);
    expect(tree.row("d8/f8-10.md")?.closest(".tree-rows-block")).toBe(blockBefore);
  });

  it("keeps the keyboard focus when blocks lose their rows and handles two roots and a hidden tree", () => {
    const [roots, setRoots] = createSignal([
      makeRoot("r1", "vault", manyFiles(6, 40)),
      makeRoot("r2", "other", manyFiles(6, 40)),
    ]);
    const [shown, setShown] = createSignal(true);
    const view = render(() => (
      <AppProvider state={makeAppStub()}>
        <Show when={shown()}>
          <FileTree roots={roots()} selectedPath={null} selectedRootId={null} onSelect={() => {}} />
        </Show>
      </AppProvider>
    ));
    const nav = view.container.querySelector<HTMLElement>("nav.file-tree")!;
    nav.focus();
    setShown(false);
    flush();
    setRoots([
      makeRoot("r1", "vault", manyFiles(6, 40)),
      makeRoot("r2", "other", manyFiles(6, 40)),
    ]);
    setShown(true);
    flush();
    const active = document.activeElement;
    expect(active === document.body || view.container.contains(active)).toBe(true);
    expect(view.container.querySelectorAll(".workspace-root-header")).toHaveLength(2);
  });

  const D = Array.from({ length: 10 }, (_, i) => `d${i}`);
  /** The rows of the block that has this one, or all blocks, are near or far. */
  const report = (isNear: boolean, path?: string) => {
    for (const observer of FakeObserver.instances) {
      observer.report((el) => el.matches(".tree-rows-block") && (!path || !!el.querySelector(`[data-path="${path}"]`)), isNear);
    }
  };

  it("many files that come one by one at the start leave no small blocks, and the rows on the screen stay", () => {
    const old = Array.from({ length: 400 }, (_, i) => file(`m${String(i).padStart(4, "0")}.md`));
    const [entries, setEntries] = createSignal(old);
    const tree = mountTree({ roots: () => [makeRoot("r1", "vault", entries())] });
    setActiveDragItem({ path: "m0120.md", rootId: "r1", name: "m0120.md", kind: "file" });
    flush();
    const row = tree.row("m0120.md")!;
    expect(row).not.toBeNull();
    let first: HTMLElement | null = null;
    for (let i = 199; i >= 0; i -= 1) {
      setEntries([file(`a${String(i).padStart(4, "0")}.md`), ...entries()]);
      flush();
      if (i === 199) setSiblingDropParent({ path: "a0199.md", rootId: "r1" });
      flush();
      first ??= tree.row("a0199.md");
    }
    expect(first).not.toBeNull();
    // Its block is joined with each new one.
    expect(tree.row("a0199.md")).toBe(first);
    expect(tree.row("m0120.md")).toBe(row);
    report(true);
    const sizes = [...tree.nav().querySelectorAll(".tree-rows-block")].map((block) => block.querySelectorAll(".tree-item").length);
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(600);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(BLOCK_SIZE);
    // Two neighbours that fit in one block are one block.
    expect(sizes.slice(1).filter((size, i) => size + sizes[i]! <= BLOCK_SIZE)).toEqual([]);
    expect([...tree.nav().querySelectorAll<HTMLElement>(".tree-item")].map((el) => el.dataset.path)).toEqual(entries().map((entry) => entry.path));
  });

  it("the menu of a row stays open when the row goes far, also in a folder of Windows", () => {
    const tree = mountTree({ roots: () => [makeRoot("C:\\vault", "vault", manyFiles(1, 400)[0]!.children!.map((one) => file(one.name)))] });
    report(true, "f0-10.md");
    const first = [...tree.nav().querySelectorAll(".tree-rows-block")][0]!;
    for (const observer of FakeObserver.instances) observer.report((el) => el === first, true);
    fireEvent.contextMenu(tree.row("f0-10.md")!, { clientX: 5, clientY: 5 });
    flush();
    const more = () => tree.row("f0-10.md")?.querySelector('[aria-expanded="true"]') ?? null;
    expect(more()).not.toBeNull();
    for (const observer of FakeObserver.instances) observer.report((el) => el === first, false);
    expect(more()).not.toBeNull();
  });

  it.each(["wheel", "nothing"])("a row that comes late does not take the person from where they went: %s", async (event) => {
    const scrolled: string[] = [];
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) { scrolled.push(this.dataset.path ?? ""); });
    const [roots, setRoots] = createSignal([makeRoot("r1", "vault", [dir("late", []), ...manyFiles(8, 40)])]);
    const app = makeAppStub();
    const tree = mountTree({ roots, app });
    app.setFolderToShow?.({ path: "late/x.md", rootId: "r1" });
    flush();
    await Promise.resolve();
    flush();
    if (event === "wheel") fireEvent.wheel(tree.nav().querySelector(".file-tree-list")!);
    setRoots([makeRoot("r1", "vault", [dir("late", [file("x.md", "late/x.md")]), ...manyFiles(8, 40)])]);
    flush();
    await new Promise((done) => setTimeout(done, 0));
    expect(scrolled).toEqual(event === "wheel" ? [] : ["late/x.md"]);
  });

  it("a tree that gets big, small and big again keeps the rows that it has", () => {
    const tree = mountTree();
    const rows = () => D.map((path) => tree.row(path));
    const before = rows();
    expect(before.every(Boolean)).toBe(true);
    for (const isOpen of [true, false, true]) {
      if (isOpen) tree.expansion.expandPaths("r1", D);
      else for (const path of D) tree.expansion.setPathExpanded("r1", path, false);
      flush();
      expect(rows()).toEqual(before);
      expect(rows().every((row, i) => row === before[i])).toBe(true);
      // The observer tells it when the block goes, and not the change of size.
      if (isOpen) {
        report(false, "d0");
        expect(tree.row("d5")).toBeNull();
        report(true);
        before.splice(0, before.length, ...rows());
      }
    }
  });

  it("a filter that hides thousands of rows does not bring them to the page, and keeps the name that the person writes", async () => {
    const tree = mountTree();
    tree.expansion.expandPaths("r1", D);
    flush();
    report(true);
    tree.app.setEditingPath({ path: "d3/f3-7.md", rootId: "r1" });
    flush();
    const field = () => tree.row("d3/f3-7.md")?.querySelector<HTMLElement>("[contenteditable]");
    field()!.textContent = "other.md";
    fireEvent.input(field()!);
    fireEvent.input(tree.container.querySelector(".file-tree-search")!, { target: { value: "f9-1.md" } });
    await new Promise((done) => setTimeout(done, 300));
    flush();
    // The empty blocks have no height: the observer says that all of them are near.
    report(true);
    const files = [...tree.nav().querySelectorAll<HTMLElement>(".tree-item.file")].map((el) => el.dataset.path!);
    expect(files).toContain("d9/f9-1.md");
    expect(files.filter((path) => !/^d[39]\//.test(path))).toEqual([]);
    expect(field()?.textContent).toBe("other.md");
  });
});
