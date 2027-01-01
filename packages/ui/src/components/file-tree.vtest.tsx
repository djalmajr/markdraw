import { afterEach, beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";
import { createRoot, createSignal, flush } from "solid-js";
import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";

afterEach(cleanup);
import type { FSEntry, QualifiedPath, WorkspaceRoot } from "@markdraw/core/types.ts";
import { AppProvider } from "../context/app-context.tsx";
import { selectedCreatePlace } from "./file-tree-selection.ts";
import { computeVisiblePaths, createAppState, findEntryInTree, type AppState, type MoveClipboard } from "../composables/create-app-state.ts";
import {
  createFileTreeExpansion,
  type FileTreeExpansion,
} from "../composables/create-file-tree-expansion.ts";
import { createPaneManager } from "../composables/create-pane-manager.ts";
import { documentRootId } from "../composables/create-pane-store.ts";
import { createFileLoader } from "../../../../apps/desktop/src/lib/file-loader.ts";
import { createFolder } from "../../../../apps/desktop/src/lib/folder.ts";
import { createTabActions } from "../../../../apps/desktop/src/lib/tab-actions.ts";
import { createEntryHandler } from "../../../../apps/desktop/src/lib/create-entry.ts";
import { FileWatcher } from "../../../../apps/desktop/src/lib/watcher.ts";
import { FileTree } from "./file-tree.tsx";
import { AppShell } from "./app-shell.tsx";
import { Toaster } from "./ui/toast.tsx";
import { toast } from "@ui-sdk/solid/toast";
import { ConfirmDialog } from "./confirm-dialog.tsx";

// Minimal AppState stub — only the fields FileTreeItem actually reads.
function makeAppStub(): AppState {
  const [editingPath, setEditingPath] = createSignal<QualifiedPath | null>(null);
  const [creatingAt, setCreatingAt] = createSignal<null>(null);
  const [moveClipboard, setMoveClipboard] = createSignal<null>(null);
  const [selectedFile, setSelectedFile] = createSignal<FSEntry | null>(null);
  const [folderToShow, setFolderToShow] = createSignal<QualifiedPath | null>(null);
  return {
    editingPath,
    setEditingPath,
    creatingAt,
    setCreatingAt,
    folderToShow,
    setFolderToShow,
    moveClipboard,
    setMoveClipboard,
    selectedFile,
    setSelectedFile,
    isDirty: () => false,
  } as unknown as AppState;
}

function file(name: string, path = name): FSEntry {
  return { name, path, kind: "file" };
}
function dir(name: string, children: FSEntry[], path = name): FSEntry {
  return { name, path, kind: "directory", children };
}
function makeRoot(id: string, name: string, entries: FSEntry[]): WorkspaceRoot {
  return { id, name, entries, collapsed: false };
}

function mockVisibleOffsetParent(): () => void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetParent");
  Object.defineProperty(HTMLElement.prototype, "offsetParent", {
    configurable: true,
    get(this: HTMLElement) {
      // As in a browser: code that walks up the offset parents ends here.
      if (this === document.body) return null;
      const wrapper = this.closest<HTMLElement>(".tree-item-wrapper");
      return wrapper?.style.display === "none" ? null : document.body;
    },
  });
  return () => {
    if (descriptor) {
      Object.defineProperty(HTMLElement.prototype, "offsetParent", descriptor);
    } else {
      delete (HTMLElement.prototype as { offsetParent?: unknown }).offsetParent;
    }
  };
}

const SINGLE_ROOT: WorkspaceRoot[] = [
  makeRoot("r1", "vault", [
    dir("notes", [file("a.md", "notes/a.md"), file("b.md", "notes/b.md")], "notes"),
    file("README.md"),
  ]),
];

/** happy-dom has no `showPopover`, and ui-sdk then moves every popup to the end
 *  of the body. With it, as in the app, a popup stays where it is written. */
function keepPopupsInPlace(): () => void {
  const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
  proto.showPopover = proto.hidePopover = () => {};
  return () => {
    delete proto.showPopover;
    delete proto.hidePopover;
  };
}

describe("FileTree", () => {
  it("reveals a selected descendant without untracked-read warnings and names row menus", () => {
    const warn = vi.spyOn(console, "warn");
    try {
      const [selected, setSelected] = createSignal<string | null>(null);
      const { container, getByText } = render(() => (
        <AppProvider state={makeAppStub()}>
          <FileTree roots={SINGLE_ROOT} selectedPath={selected()} selectedRootId="r1" onSelect={() => {}} />
        </AppProvider>
      ));
      setSelected("notes/a.md");
      flush();
      expect(getByText("a.md")).toBeTruthy();
      const menus = [...container.querySelectorAll("button.tree-item-more")];
      expect(menus.length).toBeGreaterThan(0);
      expect(menus.every((button) => !!button.getAttribute("aria-label"))).toBe(true);
      expect(warn.mock.calls.flat().join(" ")).not.toContain("[STRICT_READ_UNTRACKED] Reactive value read directly in an effect callback");
    } finally {
      warn.mockRestore();
    }
  });
  it("renders the workspace root header and visible entries", () => {
    const { getByText } = render(() => (
      <AppProvider state={makeAppStub()}>
        <FileTree
          roots={SINGLE_ROOT}
          selectedPath={null}
          selectedRootId={null}
          onSelect={() => {}}
        />
      </AppProvider>
    ));
    expect(getByText("README.md")).not.toBeNull();
    expect(getByText("notes")).not.toBeNull();
  });

  it("clicking a file dispatches onSelect with the entry and rootId", () => {
    const onSelect = vi.fn();
    const { getByText } = render(() => (
      <AppProvider state={makeAppStub()}>
        <FileTree
          roots={SINGLE_ROOT}
          selectedPath={null}
          selectedRootId={null}
          onSelect={onSelect}
        />
      </AppProvider>
    ));
    fireEvent.click(getByText("README.md"));
    flush();
    expect(onSelect).toHaveBeenCalledTimes(1);
    const [entry, rootId] = onSelect.mock.calls[0]!;
    expect(entry.name).toBe("README.md");
    expect(rootId).toBe("r1");
  });

  it("filter input narrows visible entries by substring match", () => {
    const { container, getByPlaceholderText } = render(() => (
      <AppProvider state={makeAppStub()}>
        <FileTree
          roots={SINGLE_ROOT}
          selectedPath={null}
          selectedRootId={null}
          onSelect={() => {}}
        />
      </AppProvider>
    ));
    const input = getByPlaceholderText(/Filter files/i) as HTMLInputElement;
    fireEvent.input(input, { target: { value: "READ" } });
    flush();

    // tree-item-wrapper sets display:none when invisible, so we filter
    // by visibility on the wrapper before reading the name.
    const visibleNames = Array.from(
      container.querySelectorAll<HTMLElement>(".tree-item-wrapper"),
    )
      .filter((el) => el.style.display !== "none")
      .map((el) => el.querySelector(".tree-name")?.textContent?.trim());
    expect(visibleNames).toContain("README.md");
    expect(visibleNames).not.toContain("a.md");
    expect(visibleNames).not.toContain("b.md");
  });

  // MRK-98 (Q16): the sidebar filter matches the workspace-relative PATH
  // as well as the name, so a query containing "/" finds the file and its
  // ancestor folders stay visible (bugbash QO2).
  describe("filter matches the full relative path", () => {
    const PATH_ROOT: WorkspaceRoot[] = [
      makeRoot("r1", "vault", [
        dir("media", [file("sample.png", "media/sample.png")], "media"),
        dir("notes", [file("guide.md", "notes/guide.md")], "notes"),
      ]),
    ];

    function visibleNames(container: HTMLElement): string[] {
      return Array.from(
        container.querySelectorAll<HTMLElement>(".tree-item-wrapper"),
      )
        .filter((el) => el.style.display !== "none")
        .map((el) => el.querySelector(".tree-name")?.textContent?.trim() ?? "");
    }

    function renderPathTree() {
      return render(() => (
        <AppProvider state={makeAppStub()}>
          <FileTree
            roots={PATH_ROOT}
            selectedPath={null}
            selectedRootId={null}
            showAllFiles
            onSelect={() => {}}
          />
        </AppProvider>
      ));
    }

    it("a full-path query keeps the file and its ancestor folders visible", () => {
      const { container, getByPlaceholderText } = renderPathTree();
      const input = getByPlaceholderText(/Filter files/i) as HTMLInputElement;
      fireEvent.input(input, { target: { value: "media/sample.png" } });
      flush();

      const visible = visibleNames(container);
      expect(visible).toContain("sample.png");
      // The ancestor folder stays visible, exactly as it does for name
      // matches (childrenVisible propagation in computeVisiblePaths).
      expect(visible).toContain("media");
      expect(visible).not.toContain("guide.md");
      expect(visible).not.toContain("notes");
    });

    it("a partial path query matches, case-insensitively", () => {
      const { container, getByPlaceholderText } = renderPathTree();
      const input = getByPlaceholderText(/Filter files/i) as HTMLInputElement;
      fireEvent.input(input, { target: { value: "MEDIA/Samp" } });
      flush();

      const visible = visibleNames(container);
      expect(visible).toContain("sample.png");
      expect(visible).not.toContain("guide.md");
    });

    it("a path query that matches nothing hides every entry (empty state)", () => {
      const { container, getByPlaceholderText, getByText } = renderPathTree();
      const input = getByPlaceholderText(/Filter files/i) as HTMLInputElement;
      fireEvent.input(input, { target: { value: "notes/none" } });
      flush();

      expect(visibleNames(container)).toEqual([]);
      // MRK-415: with text in the filter, the tree names the reason — the
      // text itself matches nothing here.
      expect(getByText(/No file matches the filter/i)).not.toBeNull();
    });

    it("clearing the filter restores the unfiltered tree", () => {
      const { container, getByPlaceholderText } = renderPathTree();
      const input = getByPlaceholderText(/Filter files/i) as HTMLInputElement;
      fireEvent.input(input, { target: { value: "media/sample.png" } });
      flush();
      // While filtering, only the matched branch shows (children are
      // force-expanded during a filter).
      let visible = visibleNames(container);
      expect(visible).toContain("sample.png");
      expect(visible).not.toContain("notes");

      fireEvent.input(input, { target: { value: "" } });
      flush();
      // Back to the unfiltered tree: both top-level folders render again,
      // children collapsed exactly as before the filter.
      visible = visibleNames(container);
      expect(visible).toContain("media");
      expect(visible).toContain("notes");
      expect(visible).not.toContain("sample.png");
    });
  });

  it("renders the empty state when no roots have visible entries", () => {
    const empty: WorkspaceRoot[] = [makeRoot("r1", "empty", [])];
    const { getByText } = render(() => (
      <AppProvider state={makeAppStub()}>
        <FileTree
          roots={empty}
          selectedPath={null}
          selectedRootId={null}
          onSelect={() => {}}
        />
      </AppProvider>
    ));
    expect(getByText(/No supported files found/i)).not.toBeNull();
  });

  it("ArrowDown does not crash on a populated tree (smoke)", () => {
    const { container } = render(() => (
      <AppProvider state={makeAppStub()}>
        <FileTree
          roots={SINGLE_ROOT}
          selectedPath={null}
          selectedRootId={null}
          onSelect={() => {}}
        />
      </AppProvider>
    ));
    const nav = container.querySelector(".file-tree") as HTMLElement;
    nav.focus();
    fireEvent.keyDown(nav, { key: "ArrowDown" });
    flush();
    expect(container.querySelector(".file-tree")).not.toBeNull();
  });

  it("folder row click does not expand; only the chevron toggles", () => {
    const { container } = render(() => (
      <AppProvider state={makeAppStub()}>
        <FileTree roots={SINGLE_ROOT} selectedPath={null} selectedRootId={null} onSelect={() => {}} />
      </AppProvider>
    ));
    const item = container.querySelector<HTMLElement>('.tree-item.directory[data-path="notes"]')!;
    expect(item.dataset.expanded).toBe("false");
    // Clicking the row must NOT expand (it selects/focuses the folder).
    fireEvent.click(item);
    flush();
    expect(item.dataset.expanded).toBe("false");
    // Clicking the chevron expands.
    fireEvent.click(item.querySelector<HTMLElement>(".tree-chevron")!);
    flush();
    expect(item.dataset.expanded).toBe("true");
  });

  it("the row of an unread folder says that it is closed, and the expansion is set before the host reads it", async () => {
    const expansion = createFileTreeExpansion();
    let expandedWhenHostRead: boolean | undefined;
    const onOpenUnreadFolder = vi.fn(() => { expandedWhenHostRead = expansion.isPathExpanded("r1", "huge"); });
    const unread: FSEntry = { kind: "directory", name: "huge", path: "huge", unread: true };
    const root = makeRoot("r1", "vault", [unread, file("README.md")]);
    const { container } = render(() => (
      <AppProvider state={makeAppStub()}>
        <FileTree roots={[root]} selectedPath={null} selectedRootId={null} onSelect={() => {}}
          expansion={expansion} onOpenUnreadFolder={onOpenUnreadFolder} />
      </AppProvider>
    ));
    const item = container.querySelector<HTMLElement>('.tree-item[data-path="huge"]')!;
    // In the app the drag gives the row the role of a button, and a screen reader stops there.
    expect(item.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(item.querySelector(".tree-chevron")!);
    await waitFor(() => expect(onOpenUnreadFolder).toHaveBeenCalledTimes(1));
    expect(expandedWhenHostRead).toBe(true);
    expect(item.getAttribute("aria-expanded")).toBe("true");
    expect(item.dataset.expanded).toBe("true");
  });

  it("closing a folder keeps what was open inside, and says to the host only which one closed", async () => {
    const expansion = createFileTreeExpansion();
    const onCollapseOnDemand = vi.fn();
    const root = makeRoot("r1", "vault", [dir("notes", [dir("notes/deep", [file("a.md", "notes/deep/a.md")])])]);
    const { container } = render(() => (
      <AppProvider state={makeAppStub()}>
        <FileTree roots={[root]} selectedPath={null} selectedRootId={null} onSelect={() => {}}
          expansion={expansion} onCollapseOnDemand={onCollapseOnDemand} />
      </AppProvider>
    ));
    const press = (path: string) => { fireEvent.click(container.querySelector(`.tree-item[data-path="${path}"] .tree-chevron`)!); flush(); };
    press("notes");
    press("notes/deep");
    press("notes");
    expect(onCollapseOnDemand.mock.calls).toEqual([["r1", "notes"]]);
    press("notes");
    expect(container.querySelector('.tree-item[data-path="notes/deep/a.md"]')).not.toBeNull();
  });

  it("expand-then-read: revealing a document, a folder link and a new entry all send the ready list", async () => {
    const unread: FSEntry = { kind: "directory", name: "huge", path: "huge", unread: true };
    const root = makeRoot("r1", "vault", [unread, file("README.md")]);
    const expansion = createFileTreeExpansion();
    const seen: string[][] = [];
    const onOpenUnreadFolder = vi.fn(() => { seen.push(expansion.openPaths("r1")); });
    const [selected, setSelected] = createSignal<string | null>(null);
    let appStub: ReturnType<typeof makeAppStub> | undefined;
    render(() => (
      <AppProvider state={(appStub = makeAppStub())}>
        <FileTree roots={[root]} selectedPath={selected()} selectedRootId="r1" onSelect={() => {}}
          expansion={expansion} onOpenUnreadFolder={onOpenUnreadFolder} />
      </AppProvider>
    ));
    // 1. The document reveals: the unread folder on the way is read.
    setSelected("huge/inner.md");
    await waitFor(() => expect(seen.some((paths) => paths.includes("huge"))).toBe(true));
    // 2. A folder link (showFolder) reads the same way.
    expansion.setPathExpanded("r1", "huge", false);
    (appStub as unknown as { setFolderToShow: (v: QualifiedPath | null) => void }).setFolderToShow({ rootId: "r1", path: "huge" });
    await waitFor(() => expect(seen.filter((paths) => paths.includes("huge")).length).toBeGreaterThanOrEqual(2));
    // 3. A new entry under an unread folder expands it and reads it,
    //    and keeps the request until the read comes back.
    expansion.setPathExpanded("r1", "huge", false);
    appStub!.setCreatingAt({ parentPath: "huge", rootId: "r1", kind: "file" });
    await waitFor(() => expect(seen.filter((paths) => paths.includes("huge")).length).toBeGreaterThanOrEqual(3));
    expect(appStub!.creatingAt()).not.toBeNull();
  });

  it("an unread folder shows with Show All Folders off, .git does not", () => {
    const unread: FSEntry = { kind: "directory", name: "huge", path: "huge", unread: true };
    const git: FSEntry = { kind: "directory", name: ".git", path: ".git", unread: true };
    const entries = [unread, git, dir("notes", [file("a.md", "notes/a.md")])];
    const visible = computeVisiblePaths(entries, false, true, "");
    expect(visible.has("huge")).toBe(true);
    expect(visible.has(".git")).toBe(false);
    expect(visible.has("notes")).toBe(true);
    expect(computeVisiblePaths(entries, false, true, "huge").has("huge")).toBe(true);
    expect(computeVisiblePaths(entries, false, true, "inside-only").has("huge")).toBe(false);
  });

  it("an unread folder is a closed folder: aria-expanded false, chevron reads it, filter matches only its own name", async () => {
    const onOpenUnreadFolder = vi.fn();
    const unread: FSEntry = { kind: "directory", name: "huge", path: "huge", unread: true };
    const root = makeRoot("r1", "vault", [unread, dir("notes", [file("a.md", "notes/a.md")]), file("README.md")]);
    const { container, getByPlaceholderText } = render(() => (
      <AppProvider state={makeAppStub()}>
        <FileTree roots={[root]} selectedPath={null} selectedRootId={null} onSelect={() => {}}
          onOpenUnreadFolder={onOpenUnreadFolder} />
      </AppProvider>
    ));
    const item = container.querySelector<HTMLElement>('.tree-item[data-path="huge"]')!;
    const chevron = item.querySelector<HTMLElement>(".tree-chevron")!;
    expect(item.getAttribute("aria-expanded")).toBe("false");
    expect(item.dataset.expanded).toBe("false");
    fireEvent.click(chevron);
    await waitFor(() => expect(onOpenUnreadFolder).toHaveBeenCalledWith("r1", "huge"));
    expect(item.dataset.expanded).toBe("true");
    // Filter by a name only inside the unread folder: no false match.
    const input = getByPlaceholderText(/Filter files/i) as HTMLInputElement;
    // A filter matching nothing says so (MRK-415) over the list, which stays
    // with its headers (MRK-418): the unread row hides, so the tree says
    // nothing false about it.
    fireEvent.input(input, { target: { value: "inside-only" } });
    await waitFor(() => expect(
      (container.querySelector('.tree-item[data-path="huge"]')!.closest(".tree-item-wrapper") as HTMLElement).style.display,
    ).toBe("none"));
    expect(container.querySelector(".file-tree-empty")).not.toBeNull();
    // Filter by its own name: it shows.
    fireEvent.input(input, { target: { value: "huge" } });
    await waitFor(() => expect(container.querySelector('.tree-item[data-path="huge"]')).not.toBeNull());
  });

  it("under a filter an unread folder stays closed: arrow closed, no children", async () => {
    // A folder flipped back to unread can still carry stale children
    // until the next read; the filter's force-expand must not open it.
    const stale: FSEntry = {
      kind: "directory", name: "huge", path: "huge", unread: true,
      children: [file("inner.md", "huge/inner.md")],
    };
    const root = makeRoot("r1", "vault", [stale, file("README.md")]);
    const { container, getByPlaceholderText } = render(() => (
      <AppProvider state={makeAppStub()}>
        <FileTree roots={[root]} selectedPath={null} selectedRootId={null} onSelect={() => {}} />
      </AppProvider>
    ));
    const input = getByPlaceholderText(/Filter files/i) as HTMLInputElement;
    fireEvent.input(input, { target: { value: "huge" } });
    await waitFor(() => expect(container.querySelector('.tree-item[data-path="huge"]')).not.toBeNull());
    const row = container.querySelector<HTMLElement>('.tree-item[data-path="huge"]')!;
    expect(row.getAttribute("aria-expanded")).toBe("false");
    expect(row.querySelector(".tree-chevron svg")?.classList.contains("chevron-collapsed")).toBe(true);
    expect(container.querySelector('.tree-item[data-path="huge/inner.md"]')).toBeNull();
  });

  describe("showItemMenu prop", () => {
    // The bug this guards against: `FileTreeItem` renders its children
    // recursively through itself, and the prop list passed to that inner
    // `<FileTreeItem>` was missing `showItemMenu`. Result: setting
    // showItemMenu={false} hid the dropdown trigger on root-level rows
    // but left it on every nested row. The browser extension shipped
    // that regression — we never want it back.
    //
    // Mutation-survival contract:
    //   - Removing `showItemMenu={props.showItemMenu}` from the
    //     recursive `<FileTreeItem>` call must fail the
    //     "hides menu on nested rows" test below.
    //   - Replacing it with `showItemMenu={true}` must fail it too.
    //   - Removing the `<Show when={!isEditing() && menuEnabled()}>`
    //     gate must fail the root-level test.

    function expandDir(container: HTMLElement, name: string) {
      const wrapper = Array.from(
        container.querySelectorAll<HTMLElement>(".tree-item-wrapper"),
      ).find((el) => el.querySelector(".tree-name")?.textContent?.trim() === name);
      const item = wrapper?.querySelector<HTMLElement>(".tree-item.directory");
      if (!item) throw new Error(`directory '${name}' not found`);
      // The folder row no longer toggles on click — expansion is the chevron's
      // job, so click the chevron to expand.
      const chevron = item.querySelector<HTMLElement>(".tree-chevron");
      if (!chevron) throw new Error(`chevron for '${name}' not found`);
      fireEvent.click(chevron);
      flush();
    }

    it("renders the three-dot trigger on every row by default", () => {
      const { container } = render(() => (
        <AppProvider state={makeAppStub()}>
          <FileTree
            roots={SINGLE_ROOT}
            selectedPath={null}
            selectedRootId={null}
            onSelect={() => {}}
          />
        </AppProvider>
      ));
      expandDir(container, "notes");
      // `notes/` (directory) + a.md + b.md + README.md — 4 rows, all
      // with the dropdown trigger.
      const triggers = container.querySelectorAll(".tree-item-more");
      expect(triggers.length).toBe(4);
    });

    function openFileMenu(container: HTMLElement, name: string) {
      const row = Array.from(container.querySelectorAll<HTMLElement>(".tree-item-wrapper")).find(
        (el) => el.querySelector(".tree-name")?.textContent?.trim() === name,
      );
      const item = row!.querySelector<HTMLElement>(".tree-item") ?? row!;
      // The row's Kobalte ContextMenu opens on a right-click (contextmenu event).
      fireEvent.contextMenu(item);
      flush();
    }

    it("offers 'Add to chat' in a file's menu when onAddToChat is provided", () => {
      const { container } = render(() => (
        <AppProvider state={makeAppStub()}>
          <FileTree
            roots={SINGLE_ROOT}
            selectedPath={null}
            selectedRootId={null}
            onSelect={() => {}}
            onAddToChat={() => {}}
          />
        </AppProvider>
      ));
      openFileMenu(container, "README.md");
      // The menu portals to document.body — use the global `screen` query.
      expect(screen.getByText(/add to chat|adicionar ao chat|añadir al chat/i)).not.toBeNull();
    });

    it("omits 'Add to chat' when onAddToChat is not provided", () => {
      const { container } = render(() => (
        <AppProvider state={makeAppStub()}>
          <FileTree roots={SINGLE_ROOT} selectedPath={null} selectedRootId={null} onSelect={() => {}} />
        </AppProvider>
      ));
      openFileMenu(container, "README.md");
      expect(screen.queryByText(/add to chat|adicionar ao chat|añadir al chat/i)).toBeNull();
    });

    it("offers 'Add to chat' in a DIRECTORY's menu (folder mention)", () => {
      const onAddToChat = vi.fn();
      const { container } = render(() => (
        <AppProvider state={makeAppStub()}>
          <FileTree
            roots={SINGLE_ROOT}
            selectedPath={null}
            selectedRootId={null}
            onSelect={() => {}}
            onAddToChat={onAddToChat}
          />
        </AppProvider>
      ));
      openFileMenu(container, "notes");
      const item = screen.getByText(/add to chat|adicionar ao chat|añadir al chat/i);
      fireEvent.pointerDown(item, { button: 0, pointerType: "mouse" });
      flush();
      fireEvent.pointerUp(item, { button: 0, pointerType: "mouse" });
      flush();
      fireEvent.click(item);
      flush();
      expect(onAddToChat).toHaveBeenCalledTimes(1);
      expect(onAddToChat.mock.calls[0]![0].kind).toBe("directory");
    });

    it("offers 'Add to chat' in nested file and folder menus", () => {
      const onAddToChat = vi.fn();
      const roots = [
        makeRoot("r1", "vault", [
          dir(
            "notes",
            [
              file("a.md", "notes/a.md"),
              dir("deep", [file("z.md", "notes/deep/z.md")], "notes/deep"),
            ],
            "notes",
          ),
        ]),
      ];
      const { container } = render(() => (
        <AppProvider state={makeAppStub()}>
          <FileTree
            roots={roots}
            selectedPath={null}
            selectedRootId={null}
            onSelect={() => {}}
            onAddToChat={onAddToChat}
          />
        </AppProvider>
      ));

      expandDir(container, "notes");
      openFileMenu(container, "a.md");
      let item = screen.getByText(/add to chat|adicionar ao chat|añadir al chat/i);
      fireEvent.pointerDown(item, { button: 0, pointerType: "mouse" });
      flush();
      fireEvent.pointerUp(item, { button: 0, pointerType: "mouse" });
      flush();
      fireEvent.click(item);
      flush();

      openFileMenu(container, "deep");
      item = screen.getAllByText(/add to chat|adicionar ao chat|añadir al chat/i).at(-1)!;
      fireEvent.pointerDown(item, { button: 0, pointerType: "mouse" });
      flush();
      fireEvent.pointerUp(item, { button: 0, pointerType: "mouse" });
      flush();
      fireEvent.click(item);
      flush();

      expect(onAddToChat).toHaveBeenCalledTimes(2);
      expect(onAddToChat.mock.calls[0]![0]).toMatchObject({ kind: "file", path: "notes/a.md" });
      expect(onAddToChat.mock.calls[1]![0]).toMatchObject({ kind: "directory", path: "notes/deep" });
    });

    it("offers 'Add to chat' in the workspace-root menu with a path:'' pseudo-entry", async () => {
      const onAddToChat = vi.fn();
      const { container } = render(() => (
        <AppProvider state={makeAppStub()}>
          <FileTree
            roots={SINGLE_ROOT}
            selectedPath={null}
            selectedRootId={null}
            onSelect={() => {}}
            onAddToChat={onAddToChat}
          />
        </AppProvider>
      ));
      const trigger = container.querySelector<HTMLElement>(".workspace-root-btn");
      expect(trigger).not.toBeNull();
      fireEvent.pointerDown(trigger!, { button: 0, pointerType: "mouse" });
      flush();
      fireEvent.pointerUp(trigger!, { button: 0, pointerType: "mouse" });
      flush();
      fireEvent.click(trigger!);
      flush();
      const item = screen.getByText(/add to chat|adicionar ao chat|añadir al chat/i);
      fireEvent.pointerDown(item, { button: 0, pointerType: "mouse" });
      flush();
      fireEvent.pointerUp(item, { button: 0, pointerType: "mouse" });
      flush();
      fireEvent.click(item);
      flush();
      expect(onAddToChat).toHaveBeenCalledTimes(1);
      const [entry, rootId] = onAddToChat.mock.calls[0]!;
      expect(entry).toMatchObject({ kind: "directory", path: "" });
      expect(rootId).toBe(SINGLE_ROOT[0]!.id);
    });

    it("attaches the focused entry to chat with Ctrl+Shift+A", () => {
      const restoreOffsetParent = mockVisibleOffsetParent();
      try {
        const onAddToChat = vi.fn();
        const { container } = render(() => (
          <AppProvider state={makeAppStub()}>
            <FileTree
              roots={SINGLE_ROOT}
              selectedPath="README.md"
              selectedRootId="r1"
              onSelect={() => {}}
              onAddToChat={onAddToChat}
            />
          </AppProvider>
        ));
        const nav = container.querySelector(".file-tree") as HTMLElement;
        nav.focus();
        fireEvent.keyDown(nav, { key: "A", ctrlKey: true, shiftKey: true });
        flush();
        expect(onAddToChat).toHaveBeenCalledTimes(1);
        const [entry, rootId] = onAddToChat.mock.calls[0]!;
        expect(entry).toMatchObject({ path: "README.md" });
        expect(rootId).toBe("r1");
      } finally {
        restoreOffsetParent();
      }
    });

    it("reveals the focused entry with Ctrl+Shift+R", () => {
      const restoreOffsetParent = mockVisibleOffsetParent();
      try {
        const onRevealInFileManager = vi.fn();
        const { container } = render(() => (
          <AppProvider state={makeAppStub()}>
            <FileTree
              roots={SINGLE_ROOT}
              selectedPath="README.md"
              selectedRootId="r1"
              onSelect={() => {}}
              onRevealInFileManager={onRevealInFileManager}
            />
          </AppProvider>
        ));
        const nav = container.querySelector(".file-tree") as HTMLElement;
        nav.focus();
        fireEvent.keyDown(nav, { key: "R", ctrlKey: true, shiftKey: true });
        flush();
        expect(onRevealInFileManager).toHaveBeenCalledTimes(1);
        const [entry, rootId] = onRevealInFileManager.mock.calls[0]!;
        expect(entry).toMatchObject({ path: "README.md" });
        expect(rootId).toBe("r1");
      } finally {
        restoreOffsetParent();
      }
    });

    it("hides the menu on root-level rows when showItemMenu={false}", () => {
      const { container } = render(() => (
        <AppProvider state={makeAppStub()}>
          <FileTree
            roots={SINGLE_ROOT}
            selectedPath={null}
            selectedRootId={null}
            onSelect={() => {}}
            showItemMenu={false}
          />
        </AppProvider>
      ));
      const triggers = container.querySelectorAll(".tree-item-more");
      expect(triggers.length).toBe(0);
    });

    it("hides the menu on NESTED rows too when showItemMenu={false}", () => {
      // The regression: nested rows kept their menu because the prop
      // was not forwarded to the recursive child. Expanding a directory
      // surfaces the children — none of them should have the trigger.
      const { container } = render(() => (
        <AppProvider state={makeAppStub()}>
          <FileTree
            roots={SINGLE_ROOT}
            selectedPath={null}
            selectedRootId={null}
            onSelect={() => {}}
            showItemMenu={false}
          />
        </AppProvider>
      ));
      expandDir(container, "notes");
      // After expanding, the DOM contains rows for notes, a.md, b.md,
      // README.md. None of them must render `.tree-item-more`.
      const triggers = container.querySelectorAll(".tree-item-more");
      expect(triggers.length).toBe(0);

      // Sanity — the rows themselves did render (otherwise the
      // assertion above would pass trivially with an empty tree).
      const visibleNames = Array.from(
        container.querySelectorAll<HTMLElement>(".tree-item-wrapper"),
      )
        .filter((el) => el.style.display !== "none")
        .map((el) => el.querySelector(".tree-name")?.textContent?.trim());
      expect(visibleNames).toContain("a.md");
      expect(visibleNames).toContain("b.md");
    });
  });

  it("marks the cut entry with .cut-pending when it is on the move clipboard", () => {
    const [editingPath] = createSignal<QualifiedPath | null>(null);
    const [creatingAt] = createSignal<null>(null);
    const [selectedFile] = createSignal<FSEntry | null>(null);
    const [moveClipboard] = createSignal({ entry: file("README.md"), rootId: "r1", mode: "cut" as const });
    const stub = {
      editingPath,
      setEditingPath: () => {},
      creatingAt,
      setCreatingAt: () => {},
      moveClipboard,
      setMoveClipboard: () => {},
      selectedFile,
      setSelectedFile: () => {},
      isDirty: () => false,
    } as unknown as AppState;
    const { container } = render(() => (
      <AppProvider state={stub}>
        <FileTree roots={SINGLE_ROOT} selectedPath={null} selectedRootId={null} onSelect={() => {}} onMove={() => {}} />
      </AppProvider>
    ));
    const cut = container.querySelector<HTMLElement>('.tree-item[data-path="README.md"]');
    expect(cut?.classList.contains("cut-pending")).toBe(true);
    // a sibling that is NOT on the clipboard must not be marked.
    const other = container.querySelector<HTMLElement>('.tree-item[data-path="notes"]');
    expect(other?.classList.contains("cut-pending")).toBe(false);
  });

  it("Escape clears a pending Cut (move clipboard)", () => {
    const [editingPath] = createSignal<QualifiedPath | null>(null);
    const [creatingAt] = createSignal<null>(null);
    const [selectedFile] = createSignal<FSEntry | null>(null);
    const [moveClipboard, setMoveClipboard] = createSignal<
      { entry: FSEntry; rootId: string; mode: "cut" | "copy" } | null
    >({
      entry: file("README.md"),
      rootId: "r1",
      mode: "cut",
    });
    const stub = {
      editingPath,
      setEditingPath: () => {},
      creatingAt,
      setCreatingAt: () => {},
      moveClipboard,
      setMoveClipboard,
      selectedFile,
      setSelectedFile: () => {},
      isDirty: () => false,
    } as unknown as AppState;
    const { container } = render(() => (
      <AppProvider state={stub}>
        <FileTree roots={SINGLE_ROOT} selectedPath={null} selectedRootId={null} onSelect={() => {}} onMove={() => {}} />
      </AppProvider>
    ));
    expect(moveClipboard()).not.toBeNull();
    const nav = container.querySelector(".file-tree") as HTMLElement;
    fireEvent.keyDown(nav, { key: "Escape" });
    flush();
    expect(moveClipboard()).toBeNull();
  });

  describe("move (onMove) — drag affordance", () => {
    // Drag & drop is powered by @dnd-kit (same provider as workspace-root
    // reordering); the move dispatch + numbering live in folder.handleMove /
    // handleCopy, covered by the desktop bun suite. Here we only smoke-test
    // that the tree still renders with onMove wired (the dnd hooks mount).
    it("renders with onMove wired without crashing", () => {
      const { getByText } = render(() => (
        <AppProvider state={makeAppStub()}>
          <FileTree
            roots={SINGLE_ROOT}
            selectedPath={null}
            selectedRootId={null}
            onSelect={() => {}}
            onMove={() => {}}
            onCopy={() => {}}
          />
        </AppProvider>
      ));
      expect(getByText("README.md")).not.toBeNull();
    });

  });

  // MRK-216: a click leaves the focus on the clicked row while the arrows move
  // the marked one. The rows get a real box each (happy-dom has no layout), so
  // a drag that starts can also find a folder and drop there.
  describe("keys on a row after a click", () => {
    const ROOTS: WorkspaceRoot[] = [
      makeRoot("r1", "vault", [
        dir("notes", [file("a.md", "notes/a.md")], "notes"),
        file("README.md"),
        file("todo.md"),
      ]),
      makeRoot("r2", "second", [file("other.md")]),
    ];
    /** The lines of the tree from top to bottom, ROW px each. */
    const LINES = ["vault", "notes", "README.md", "todo.md", "second", "other.md", "archive"];
    const ROW = 20;
    let restore: (() => void)[] = [];

    beforeEach(() => {
      const animations = Object.getOwnPropertyDescriptor(document, "getAnimations");
      Object.defineProperty(document, "getAnimations", { configurable: true, value: () => [] });
      const box = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
        const line = LINES.indexOf(
          this.closest<HTMLElement>(".tree-item")?.dataset.path
            ?? this.closest(".workspace-root-header")?.querySelector(".workspace-root-name")?.textContent
            ?? "",
        );
        if (line >= 0) return new DOMRect(0, line * ROW, 200, ROW);
        // The dragged label follows the operation, as its CSS makes it do.
        const moved = this instanceof HTMLElement && this.style.getPropertyValue("--dnd-translate");
        return moved ? new DOMRect(0, parseFloat(moved.split(" ")[1] ?? "0"), 200, ROW) : new DOMRect(0, 0, 200, 600);
      });
      // Every row is on the screen. The one of happy-dom never tells anything.
      const Silent = globalThis.IntersectionObserver;
      vi.stubGlobal("IntersectionObserver", class extends Silent {
        constructor(private readonly tell: IntersectionObserverCallback, options?: IntersectionObserverInit) { super(tell, options); }
        override observe(row: Element) {
          if (row.matches(".tree-item-wrapper")) this.tell([{ isIntersecting: true, target: row } as IntersectionObserverEntry], this);
        }
      });
      restore = [
        () => vi.unstubAllGlobals(),
        mockVisibleOffsetParent(),
        () => box.mockRestore(),
        () => {
          if (animations) Object.defineProperty(document, "getAnimations", animations);
          else Reflect.deleteProperty(document, "getAnimations");
        },
      ];
    });
    afterEach(() => {
      cleanup();
      for (const undo of restore) undo();
    });

    const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

    function mountTree(host: { roots?: () => WorkspaceRoot[]; expansion?: FileTreeExpansion; onRename?: () => Promise<void> } = {}) {
      const onSelect = vi.fn((_entry: FSEntry, _rootId: string) => {});
      const onMove = vi.fn();
      const onReorderRoots = vi.fn();
      const view = render(() => (
        <AppProvider state={makeAppStub()}>
          <FileTree
            roots={host.roots?.() ?? ROOTS}
            expansion={host.expansion}
            onRename={host.onRename}
            selectedPath={null}
            selectedRootId={null}
            onSelect={onSelect}
            onMove={onMove}
            onReorderRoots={onReorderRoots}
          />
        </AppProvider>
      ));
      const row = (path: string) => view.container.querySelector<HTMLElement>(`.tree-item[data-path="${path}"]`)!;
      return {
        onMove,
        onReorderRoots,
        row,
        opened: () => onSelect.mock.calls.map(([entry, rootId]) => `${rootId}:${entry.path}`),
        marked: () => view.container.querySelector<HTMLElement>(".tree-item.focused, .workspace-root-header.focused")?.dataset.path,
        overlay: () => view.container.querySelector(".workspace-root-overlay")?.textContent ?? null,
        status: () => [...document.querySelectorAll("[role=status]")].map((el) => el.textContent).join(""),
        handle: () => view.container.querySelector<HTMLElement>(".workspace-root-drag-handle")!,
        /** What a real click does: the row takes the focus, then the click. */
        click(path: string) {
          row(path).focus();
          fireEvent.click(row(path));
          flush();
        },
        async press(...codes: string[]) {
          for (const code of codes) {
            fireEvent.keyDown(document.activeElement!, { key: code === "Space" ? " " : code, code });
            flush();
            await settle();
          }
        },
      };
    }

    it.each(["Enter", "Space"])("%s, two arrows and the same key again never move the clicked file into a folder", async (code) => {
      const tree = mountTree();
      await settle();
      tree.click("README.md");
      await tree.press(code, "ArrowUp", "ArrowUp", code);
      expect(tree.onMove).not.toHaveBeenCalled();
      expect(tree.overlay()).toBeNull();
      expect(tree.status()).toBe("");
    });

    it.each(["Enter", "Space"])("%s opens the marked file, not the clicked one", async (code) => {
      const tree = mountTree();
      await settle();
      tree.click("README.md");
      expect(tree.opened()).toEqual(["r1:README.md"]);
      await tree.press("ArrowDown");
      expect(document.activeElement).toBe(tree.row("README.md"));
      expect(tree.marked()).toBe("todo.md");
      await tree.press(code);
      expect(tree.opened()).toEqual(["r1:README.md", "r1:todo.md"]);
      expect(tree.overlay()).toBeNull();
      expect(tree.onMove).not.toHaveBeenCalled();
    });

    // MRK-46: a drag starts on the row, and not on what is in its menu.
    it.each([
      ["the menu of a row", () => screen.getByRole("menuitem", { name: /^Cut/ })],
      ["the menu of the workspace", () => screen.getByRole("menuitem", { name: /^(Collapse|Expand) all/i })],
      ["the row", () => document.querySelector<HTMLElement>('.tree-item[data-path="README.md"] .tree-name')!],
    ] as const)("a drag from %s", async (from, find) => {
      restore.push(keepPopupsInPlace());
      const tree = mountTree();
      await settle();
      if (from !== "the row") {
        const button = from === "the menu of a row"
          ? tree.row("README.md").querySelector<HTMLElement>(".tree-item-more")!
          : document.querySelector<HTMLElement>(".workspace-root-btn")!;
        fireEvent.click(button, { detail: 1 });
        flush();
        await screen.findByRole("menu");
      }
      const mouse = { button: 0, buttons: 1, isPrimary: true, pointerId: 1, pointerType: "mouse" };
      fireEvent.pointerDown(find(), { ...mouse, clientX: 10, clientY: 10 });
      for (const y of [30, 60]) {
        fireEvent.pointerMove(document, { ...mouse, clientX: 10, clientY: y });
        await settle();
      }
      flush();
      expect(tree.overlay()).toBe(from === "the row" ? "README.md" : null);
      fireEvent.pointerUp(document, { ...mouse, clientX: 10, clientY: 60 });
      await settle();
    });

    // MRK-191: the same keys, on the row of a folder.
    it.each(["Enter", "Space"])("%s on a marked folder opens it, the same key closes it, and the arrows go on", async (code) => {
      const tree = mountTree();
      await settle();
      tree.click("README.md");
      await tree.press("ArrowUp");
      expect(tree.marked()).toBe("notes");
      expect(tree.row("notes").dataset.expanded).toBe("false");
      await tree.press(code);
      expect(tree.row("notes").dataset.expanded).toBe("true");
      expect(tree.row("notes/a.md")).not.toBeNull();
      await tree.press("ArrowDown");
      expect(tree.marked()).toBe("notes/a.md");
      await tree.press("ArrowUp", code);
      expect(tree.row("notes").dataset.expanded).toBe("false");
      expect(tree.row("notes/a.md")).toBeNull();
      await tree.press("ArrowDown");
      expect(tree.marked()).toBe("README.md");
      expect(tree.opened()).toEqual(["r1:README.md"]);
      expect(tree.overlay()).toBeNull();
      expect(tree.status()).toBe("");
      expect(tree.onMove).not.toHaveBeenCalled();
    });

    it.each(["Enter", "Space"])("%s opens a folder after a click on its row", async (code) => {
      const tree = mountTree();
      await settle();
      tree.click("notes");
      expect(tree.row("notes").dataset.expanded).toBe("false");
      await tree.press(code);
      expect(tree.row("notes").dataset.expanded).toBe("true");
      expect(tree.marked()).toBe("notes");
      expect(tree.overlay()).toBeNull();
    });

    // MRK-216 (review F1): the focused row can leave the page. Without a new
    // place the focus falls to `body`, and the tree gets no key at all.
    describe("when the focused row leaves the page", () => {
      const NESTED: WorkspaceRoot[] = [
        makeRoot("r1", "vault", [
          dir("notes", [
            dir("deep", [file("x.md", "notes/deep/x.md")], "notes/deep"),
            file("a.md", "notes/a.md"),
          ], "notes"),
          file("README.md"),
        ]),
      ];
      const inTree = () => document.activeElement?.classList.contains("file-tree") ?? false;

      function mountNested() {
        const [roots, setRoots] = createSignal(NESTED);
        const expansion = createFileTreeExpansion();
        expansion.expandPaths("r1", ["notes", "notes/deep"]);
        const onRename = vi.fn(async () => {});
        const tree = mountTree({ roots, expansion, onRename });
        return {
          ...tree,
          onRename,
          refresh(entries: FSEntry[]) {
            setRoots([makeRoot("r1", "vault", entries)]);
            flush();
          },
          collapse(path: string) {
            expansion.setPathExpanded("r1", path, false);
            flush();
          },
        };
      }

      it.each([
        ["Enter", "notes/a.md", "notes"],
        ["Space", "notes/a.md", "notes"],
        ["ArrowLeft", "notes/a.md", "notes"],
        ["Enter", "notes/deep/x.md", "notes/deep"],
        ["Enter", "notes/deep/x.md", "notes"],
        ["Space", "notes/deep/x.md", "notes"],
        ["ArrowLeft", "notes/deep/x.md", "notes"],
      ] as const)("%s after a click on %s closes %s and the arrows go on from it", async (code, clicked, folder) => {
        const tree = mountNested();
        await settle();
        tree.click(clicked);
        expect(document.activeElement).toBe(tree.row(clicked));
        while (tree.marked() !== folder) await tree.press("ArrowUp");
        await tree.press(code);
        expect(tree.row(folder).dataset.expanded).toBe("false");
        expect(tree.row(clicked)).toBeNull();
        expect(inTree()).toBe(true);
        expect(tree.marked()).toBe(folder);
        await tree.press("ArrowDown");
        expect(tree.marked()).toBe(folder === "notes" ? "README.md" : "notes/a.md");
        await tree.press("ArrowUp", "Enter");
        expect(tree.row(folder).dataset.expanded).toBe("true");
      });

      it("a refresh that reads the folder again keeps the focus in the tree and the marked file", async () => {
        const tree = mountNested();
        await settle();
        tree.click("notes/a.md");
        tree.refresh([
          dir("notes", [file("a.md", "notes/a.md"), file("new.md", "notes/new.md")], "notes"),
          file("README.md"),
        ]);
        expect(inTree() || document.activeElement === tree.row("notes/a.md")).toBe(true);
        expect(tree.marked()).toBe("notes/a.md");
        await tree.press("ArrowDown");
        expect(tree.marked()).toBe("notes/new.md");
      });

      it("a deleted file leaves the focus in the tree", async () => {
        const tree = mountNested();
        await settle();
        tree.click("README.md");
        tree.refresh([dir("notes", [file("a.md", "notes/a.md")], "notes")]);
        expect(tree.row("README.md")).toBeNull();
        expect(inTree()).toBe(true);
        await tree.press("ArrowDown");
        // MRK-418: the first row of the list is the workspace's header.
        expect(tree.marked()).toBe("");
        await tree.press("ArrowDown");
        expect(tree.marked()).toBe("notes");
      });

      it("the menu button of a row that leaves passes its focus on too", async () => {
        const tree = mountNested();
        await settle();
        tree.row("notes/a.md").querySelector<HTMLElement>(".tree-item-more")!.focus();
        tree.collapse("notes");
        expect(inTree()).toBe(true);
      });

      it("a row that leaves while its name is being edited does not commit the name", async () => {
        const tree = mountNested();
        await settle();
        tree.click("README.md");
        await tree.press("F2");
        const name = tree.row("README.md").querySelector<HTMLElement>(".tree-name")!;
        expect(document.activeElement).toBe(name);
        name.textContent = "half a na";
        tree.refresh([dir("notes", [file("a.md", "notes/a.md")], "notes")]);
        await settle();
        expect(tree.row("README.md")).toBeNull();
        expect(tree.onRename).not.toHaveBeenCalled();
      });

      it("takes no focus from the filter, nor from a field outside the tree", async () => {
        const tree = mountNested();
        await settle();
        const outside = document.createElement("textarea");
        document.body.append(outside);
        try {
          const filter = document.querySelector<HTMLElement>(".file-tree-search")!;
          for (const field of [filter, outside]) {
            tree.click("notes/a.md");
            field.focus();
            tree.collapse("notes");
            expect(tree.row("notes/a.md")).toBeNull();
            expect(document.activeElement).toBe(field);
            fireEvent.click(tree.row("notes").querySelector(".tree-chevron")!);
            flush();
            tree.refresh([dir("notes", [file("a.md", "notes/a.md")], "notes")]);
            expect(document.activeElement).toBe(field);
          }
        } finally {
          outside.remove();
        }
      });
    });

    it("the mouse still drags a file into a folder, and the status names both without a path", async () => {
      const tree = mountTree();
      await settle();
      const pointer = { pointerId: 1, pointerType: "mouse", isPrimary: true, button: 0, clientX: 20 };
      const center = (path: string) => tree.row(path).getBoundingClientRect().top + ROW / 2;
      const from = center("README.md");
      const to = center("notes");
      fireEvent.pointerDown(tree.row("README.md"), { ...pointer, buttons: 1, clientY: from });
      await new Promise((resolve) => setTimeout(resolve, 260));
      fireEvent.pointerMove(document, { ...pointer, buttons: 1, clientY: from - 8 });
      await waitFor(() => expect(tree.overlay()).toBe("README.md"));
      await waitFor(() => expect(tree.status()).toBe("README.md picked up."));
      fireEvent.pointerMove(document, { ...pointer, buttons: 1, clientY: to });
      await settle();
      fireEvent.pointerUp(document, { ...pointer, buttons: 0, clientY: to });
      await waitFor(() => expect(tree.onMove).toHaveBeenCalledTimes(1));
      expect(tree.onMove).toHaveBeenCalledWith(
        { name: "README.md", path: "README.md", kind: "file" }, "notes", "r1", "r1",
      );
      await waitFor(() => expect(tree.status()).toBe("README.md dropped on notes."));
    });

    it("an open folder dragged onto another stays open, and the one inside it stays closed", async () => {
      const notes = (parent: string) =>
        dir("notes", [dir("in", [file("a.md", `${parent}notes/in/a.md`)], `${parent}notes/in`)], `${parent}notes`);
      const [roots, setRoots] = createSignal([makeRoot("r1", "vault", [notes(""), dir("archive", [])])]);
      const expansion = createFileTreeExpansion();
      expansion.expandPaths("r1", ["notes"]);
      const tree = mountTree({ roots: () => roots(), expansion });
      // The host moves the folder, and reads the tree again.
      tree.onMove.mockImplementation(async () => {
        setRoots([makeRoot("r1", "vault", [dir("archive", [notes("archive/")])])]);
        flush();
      });
      await settle();
      const pointer = { pointerId: 1, pointerType: "mouse", isPrimary: true, button: 0, clientX: 20 };
      const center = (path: string) => tree.row(path).getBoundingClientRect().top + ROW / 2;
      const from = center("notes");
      const to = center("archive");
      fireEvent.pointerDown(tree.row("notes"), { ...pointer, buttons: 1, clientY: from });
      await new Promise((resolve) => setTimeout(resolve, 260));
      fireEvent.pointerMove(document, { ...pointer, buttons: 1, clientY: from + 8 });
      await waitFor(() => expect(tree.overlay()).toBe("notes"));
      fireEvent.pointerMove(document, { ...pointer, buttons: 1, clientY: to });
      await settle();
      fireEvent.pointerUp(document, { ...pointer, buttons: 0, clientY: to });
      await waitFor(() => expect(tree.onMove).toHaveBeenCalledTimes(1));
      expect(tree.onMove).toHaveBeenCalledWith({ name: "notes", path: "notes", kind: "directory" }, "archive", "r1", "r1");
      await settle();
      const open = ["notes", "archive/notes", "archive/notes/in"].filter((path) => expansion.isPathExpanded("r1", path));
      expect(open).toEqual(["archive/notes"]);
      fireEvent.click(tree.row("archive").querySelector(".tree-chevron")!);
      flush();
      expect(tree.row("archive/notes").dataset.expanded).toBe("true");
      expect(tree.row("archive/notes/in").dataset.expanded).toBe("false");
    });

    it("the reorder handle of an open folder keeps its keyboard drag, and its keys stay there", async () => {
      const tree = mountTree();
      await settle();
      tree.click("README.md");
      tree.handle().focus();
      expect(document.activeElement).toBe(tree.handle());
      await tree.press("Space");
      await waitFor(() => expect(tree.overlay()).toBe("vault"));
      expect(tree.status()).toBe("vault picked up.");
      // Header r1 is line 0 and header r2 is line 4: 80 px below, 10 per press.
      await tree.press(...Array.from({ length: 8 }, () => "ArrowDown"));
      expect(tree.marked()).toBe("README.md");
      await tree.press("Space");
      await waitFor(() => expect(tree.onReorderRoots).toHaveBeenCalledWith(["r2", "r1"]));
      expect(tree.opened()).toEqual(["r1:README.md"]);
      expect(tree.onMove).not.toHaveBeenCalled();
      await waitFor(() => expect(tree.status()).toBe("vault dropped on second."));
      const hint = document.getElementById(tree.handle().getAttribute("aria-describedby")!);
      expect(hint?.textContent).toMatch(/^To reorder/);
      expect(hint?.contains(tree.row("README.md"))).toBe(false);
      expect(tree.row("README.md").getAttribute("aria-describedby")).not.toBe(hint!.id);
    });
  });

  it("multiple roots render side by side and selection scopes by rootId", () => {
    const TWO: WorkspaceRoot[] = [
      ...SINGLE_ROOT,
      makeRoot("r2", "second-root", [file("other.md")]),
    ];
    const { getByText } = render(() => (
      <AppProvider state={makeAppStub()}>
        <FileTree
          roots={TWO}
          selectedPath="other.md"
          selectedRootId="r2"
          onSelect={() => {}}
        />
      </AppProvider>
    ));
    expect(getByText("README.md")).not.toBeNull();
    expect(getByText("other.md")).not.toBeNull();
  });
});

// MRK-106 — the file tree's free-area context menu: right-click outside
// every row and root header opens Open Folder… and (with a workspace open)
// Close All Workspaces behind a confirmation dialog.
describe("FileTree free-area context menu", () => {
  // happy-dom has no native context-menu positioning; the tests dispatch
  // `contextmenu` on the free area and assert the menu items (the brief's
  // [test-env] note). Real right-click placement is left to the e2e run.
  const OPEN_FOLDER_RE = /open folder|abrir pasta|abrir carpeta/i;
  const CLOSE_ALL_RE = /close all workspaces|fechar todos os workspaces|cerrar todos los espacios/i;

  function renderTree(opts: {
    roots?: WorkspaceRoot[];
    onOpenFolder?: () => void;
    onCloseAllWorkspaces?: () => void | Promise<void>;
  } = {}) {
    return render(() => (
      <AppProvider state={makeAppStub()}>
        <FileTree
          roots={opts.roots ?? SINGLE_ROOT}
          selectedPath={null}
          selectedRootId={null}
          onSelect={() => {}}
          onOpenFolder={opts.onOpenFolder}
          onCloseAllWorkspaces={opts.onCloseAllWorkspaces}
        />
        {/* Mounted as the app shell does, so imperative confirm() calls
            render a real in-DOM dialog. */}
        <ConfirmDialog />
      </AppProvider>
    ));
  }

  function freeArea(container: HTMLElement): HTMLElement {
    const list = container.querySelector<HTMLElement>(".file-tree-list");
    expect(list, "the tree list fills the sidebar and hosts the free area").not.toBeNull();
    return list!;
  }

  function openFreeAreaMenu(container: HTMLElement) {
    fireEvent.contextMenu(freeArea(container));
    flush();
  }

  function clickMenuItem(label: RegExp) {
    const item = screen.getByText(label);
    fireEvent.pointerDown(item, { button: 0, pointerType: "mouse" });
    flush();
    fireEvent.pointerUp(item, { button: 0, pointerType: "mouse" });
    flush();
    fireEvent.click(item);
    flush();
  }

  function alertDialog(baseElement: HTMLElement): HTMLElement | null {
    return (
      [...baseElement.querySelectorAll('[data-slot="alert-dialog-content"]')].find(
        (el) => CLOSE_ALL_RE.test(el.textContent ?? ""),
      ) ?? null
    );
  }

  it("offers Open Folder… and Close All Workspaces on the free area when a workspace is open", () => {
    const { container } = renderTree({ onOpenFolder: () => {}, onCloseAllWorkspaces: () => {} });
    openFreeAreaMenu(container);
    expect(screen.getByText(OPEN_FOLDER_RE)).not.toBeNull();
    expect(screen.getByText(CLOSE_ALL_RE)).not.toBeNull();
  });

  it("shows only Open Folder… on the free area when no workspace is open", () => {
    const { container } = renderTree({ roots: [], onOpenFolder: () => {}, onCloseAllWorkspaces: () => {} });
    openFreeAreaMenu(container);
    expect(screen.getByText(OPEN_FOLDER_RE)).not.toBeNull();
    expect(screen.queryByText(CLOSE_ALL_RE)).toBeNull();
  });

  it("hides Close All Workspaces when the host passes no close-all handler", () => {
    const { container } = renderTree({ onOpenFolder: () => {} });
    openFreeAreaMenu(container);
    expect(screen.getByText(OPEN_FOLDER_RE)).not.toBeNull();
    expect(screen.queryByText(CLOSE_ALL_RE)).toBeNull();
  });

  it("opens the free-area menu from the keyboard: Shift+F10 with the tree focused", () => {
    const { container } = renderTree({ onOpenFolder: () => {}, onCloseAllWorkspaces: () => {} });
    const nav = container.querySelector<HTMLElement>("nav.file-tree")!;
    fireEvent.keyDown(nav, { key: "F10", shiftKey: true });
    flush();
    expect(screen.getByText(OPEN_FOLDER_RE)).not.toBeNull();
    expect(screen.getByText(CLOSE_ALL_RE)).not.toBeNull();
  });

  it("opens the free-area menu from the keyboard: the Menu key with the tree focused", () => {
    const { container } = renderTree({ onOpenFolder: () => {}, onCloseAllWorkspaces: () => {} });
    const nav = container.querySelector<HTMLElement>("nav.file-tree")!;
    fireEvent.keyDown(nav, { key: "ContextMenu" });
    flush();
    expect(screen.getByText(OPEN_FOLDER_RE)).not.toBeNull();
  });

  it("Open Folder… on the free area runs the existing command", () => {
    const onOpenFolder = vi.fn();
    const { container } = renderTree({ onOpenFolder, onCloseAllWorkspaces: () => {} });
    openFreeAreaMenu(container);
    clickMenuItem(OPEN_FOLDER_RE);
    expect(onOpenFolder).toHaveBeenCalledTimes(1);
  });

  it("Close All Workspaces asks for confirmation; Cancel changes nothing", () => {
    const onCloseAllWorkspaces = vi.fn();
    const { container, baseElement } = renderTree({
      onOpenFolder: () => {},
      onCloseAllWorkspaces,
    });
    openFreeAreaMenu(container);
    clickMenuItem(CLOSE_ALL_RE);

    const dialog = alertDialog(baseElement);
    expect(dialog, "the confirmation dialog opened").not.toBeNull();
    // The body states how many workspaces close (plural for two… here one
    // root is open in SINGLE_ROOT; the plural form is asserted separately).
    expect(dialog!.textContent).toMatch(/1 workspace will be closed|1 workspace será fechado|1 espacio de trabajo se cerrará/);

    const cancel = [...dialog!.querySelectorAll("button")].find((b) =>
      /cancel|cancelar/i.test(b.textContent ?? ""),
    );
    expect(cancel, "the dialog has a Cancel button").toBeTruthy();
    fireEvent.click(cancel!);
    flush();

    expect(onCloseAllWorkspaces).not.toHaveBeenCalled();
    expect(alertDialog(baseElement)).toBeNull();
  });

  it("confirming Close All Workspaces closes every root, with the count pluralised", async () => {
    const onCloseAllWorkspaces = vi.fn();
    const TWO_ROOTS: WorkspaceRoot[] = [
      ...SINGLE_ROOT,
      makeRoot("r2", "second", [file("other.md")]),
    ];
    const { container, baseElement } = renderTree({
      roots: TWO_ROOTS,
      onOpenFolder: () => {},
      onCloseAllWorkspaces,
    });
    openFreeAreaMenu(container);
    clickMenuItem(CLOSE_ALL_RE);

    const dialog = alertDialog(baseElement);
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toMatch(/2 workspaces will be closed|2 workspaces serão fechados|2 espacios de trabajo se cerrarán/);

    const confirmBtn = [...dialog!.querySelectorAll("button")].find((b) =>
      /close all|fechar todos|cerrar todos/i.test(b.textContent ?? ""),
    );
    expect(confirmBtn, "the dialog has a destructive confirm button").toBeTruthy();
    fireEvent.click(confirmBtn!);
    // confirm() settles through a promise chain; wait for the continuation.
    await waitFor(() => {
      expect(onCloseAllWorkspaces).toHaveBeenCalledTimes(1);
    });
    flush();
    expect(alertDialog(baseElement)).toBeNull();
  });

  it("right-click on a row opens the row menu, not the free-area menu", () => {
    const { container } = renderTree({ onOpenFolder: () => {}, onCloseAllWorkspaces: () => {} });
    const row = container.querySelector<HTMLElement>(".tree-item")!;
    expect(row).not.toBeNull();
    fireEvent.contextMenu(row);
    flush();
    // The row's own menu opened…
    expect(screen.getByText(/copy path|copiar caminho|copiar ruta/i)).not.toBeNull();
    // …and not the free-area one.
    expect(screen.queryByText(CLOSE_ALL_RE)).toBeNull();
    expect(screen.queryByText(OPEN_FOLDER_RE)).toBeNull();
  });

  it("right-click on a root header does not open the free-area menu", () => {
    const { container } = renderTree({ onOpenFolder: () => {}, onCloseAllWorkspaces: () => {} });
    const header = container.querySelector<HTMLElement>(".workspace-root-header")!;
    expect(header).not.toBeNull();
    fireEvent.contextMenu(header);
    flush();
    expect(screen.queryByText(CLOSE_ALL_RE)).toBeNull();
    expect(screen.queryByText(OPEN_FOLDER_RE)).toBeNull();
  });
});

// MRK-116 — hiding the sidebar unmounts FileTree (the sidebar is a
// <Show when={showSidebar}> in app-shell.tsx). The expanded-folders state
// now lives in a host-owned store passed in as `expansion`, so a remount
// with the same store comes back expanded. Pruning a closed root's entry is
// the HOST's job now (AppShell — MRK-116 review F1: a tree-owned prune dies
// with the unmounted tree), so at this level the prune is applied straight
// to the store; the full lifecycle through the mounted host lives in
// app-shell.vtest.ts. Root ids are the folder path, so a reopen reuses the
// id and must start collapsed — no stale expansion, no leak.
describe("FileTree host-owned expansion store (MRK-116)", () => {
  function renderWith(expansion: FileTreeExpansion, roots: () => WorkspaceRoot[]) {
    return render(() => (
      <AppProvider state={makeAppStub()}>
        <FileTree
          roots={roots()}
          selectedPath={null}
          selectedRootId={null}
          onSelect={() => {}}
          expansion={expansion}
        />
      </AppProvider>
    ));
  }

  function expandNotes(container: HTMLElement): HTMLElement {
    const item = container.querySelector<HTMLElement>('.tree-item.directory[data-path="notes"]')!;
    expect(item, "the notes directory renders").toBeTruthy();
    // Expansion is the chevron's job (a row click only selects).
    fireEvent.click(item.querySelector<HTMLElement>(".tree-chevron")!);
    flush();
    return item;
  }

  it("keeps a folder expanded across unmount and remount with the same host store", () => {
    const expansion = createFileTreeExpansion();
    const first = renderWith(expansion, () => SINGLE_ROOT);
    const notes = expandNotes(first.container);
    expect(notes.dataset.expanded).toBe("true");
    expect(first.container.querySelector('.tree-item[data-path="notes/a.md"]')).not.toBeNull();
    first.unmount();

    // The defect (MRK-116): the remounted tree came back fully collapsed,
    // because the expanded map died with the component instance.
    const second = renderWith(expansion, () => SINGLE_ROOT);
    flush();
    const notes2 = second.container.querySelector<HTMLElement>('.tree-item.directory[data-path="notes"]')!;
    expect(notes2.dataset.expanded).toBe("true");
    expect(second.container.querySelector('.tree-item[data-path="notes/a.md"]')).not.toBeNull();
    expect(second.container.querySelector('.tree-item[data-path="notes/b.md"]')).not.toBeNull();
  });

  it("renders a reopened root collapsed once the host dropped its entry", () => {
    const expansion = createFileTreeExpansion();
    const [roots, setRoots] = createSignal<WorkspaceRoot[]>(SINGLE_ROOT);
    const view = renderWith(expansion, roots);
    expandNotes(view.container);
    expect(expansion.isPathExpanded("r1", "notes")).toBe(true);
    expect(expansion.hasRoot("r1")).toBe(true);

    // Closing the root is the host's prune now (app-shell.tsx prunes
    // whenever its roots list changes — the tree may already be unmounted,
    // which is the MRK-116 review F1 defect). The store stays the tree's
    // single source of truth. flush() commits the staged signal write
    // before reading it back (Solid 2 stages writes to the flush pass).
    expansion.retainRoots([]);
    flush();
    expect(expansion.hasRoot("r1")).toBe(false);

    // Reopen the SAME folder — root ids are the folder path
    // (apps/desktop/src/lib/folder.ts, `id: path`), so the id is reused.
    // The tree must come back collapsed, not with the previous visit's
    // expansion.
    setRoots(SINGLE_ROOT);
    flush();
    const notes = view.container.querySelector<HTMLElement>('.tree-item.directory[data-path="notes"]')!;
    expect(notes.dataset.expanded).toBe("false");
    expect(view.container.querySelector('.tree-item[data-path="notes/a.md"]')).toBeNull();
  });
});

// MRK-173 — two open folders can hold entries with the same relative path, so
// the folder is part of what identifies the row being renamed. These tests run
// on the real app state: what it keeps is half of the behaviour.
describe("FileTree inline rename with the same name in two folders", () => {
  let restoreOffsetParent: () => void;
  let disposeState: () => void;

  beforeEach(() => {
    restoreOffsetParent = mockVisibleOffsetParent();
  });
  afterEach(() => {
    disposeState();
    restoreOffsetParent();
  });

  // `inner` is `vault/inner` opened on its own as well: the same file is
  // `inner/README.md` in one folder and `README.md` in the other.
  const vault = () =>
    makeRoot("vault", "vault", [
      dir("docs", [file("page.md", "docs/page.md")]),
      dir("inner", [dir("docs", [], "inner/docs"), file("README.md", "inner/README.md")]),
      file("README.md"),
    ]);
  const inner = () =>
    makeRoot("inner", "inner", [
      dir("docs", [file("page.md", "docs/page.md")]),
      file("README.md"),
    ]);

  function mountTwoFolders(openFile?: { path: string; rootId: string }) {
    const state = createRoot((dispose) => {
      disposeState = dispose;
      return createAppState({ getStoredTheme: () => "light", applyTheme: () => {} } as never);
    });
    if (openFile) state.setSelectedFile(file(openFile.path));
    const [roots, setRoots] = createSignal([vault(), inner()]);
    // Stands in for the host: the renamed entry comes back in the tree.
    const onRename = vi.fn(async (entry: FSEntry, rootId: string, name: string) => {
      setRoots((all) =>
        all.map((root) =>
          root.id !== rootId
            ? root
            : { ...root, entries: root.entries.map((e) => (e.path === entry.path ? { ...e, name, path: name } : e)) },
        ),
      );
    });
    const { container } = render(() => (
      <AppProvider state={state}>
        <FileTree
          roots={roots()}
          selectedPath={openFile?.path ?? null}
          selectedRootId={openFile?.rootId ?? null}
          onSelect={() => {}}
          onRename={onRename}
        />
      </AppProvider>
    ));
    flush();
    const row = (rootId: string, path: string): HTMLElement => {
      const found = container.querySelectorAll<HTMLElement>(
        `.tree-item[data-root-id="${rootId}"][data-path="${path}"]`,
      );
      if (found.length !== 1) throw new Error(`expected one row ${rootId}:${path}, found ${found.length}`);
      return found[0]!;
    };
    /** `folder:path` of every row in edit mode. */
    const editing = () =>
      Array.from(container.querySelectorAll<HTMLElement>('.tree-name[contenteditable]:not([contenteditable="false"])')).map((el) => {
        const item = el.closest<HTMLElement>(".tree-item")!;
        return `${item.dataset.rootId}:${item.dataset.path}`;
      });
    const names = (rootId: string) =>
      Array.from(container.querySelectorAll<HTMLElement>(`.tree-item[data-root-id="${rootId}"] .tree-name`)).map(
        (el) => el.textContent,
      );
    const nav = container.querySelector<HTMLElement>("nav.file-tree")!;
    return { container, editing, names, nav, onRename, row };
  }

  type Tree = ReturnType<typeof mountTwoFolders>;

  const startRename = {
    F2: (tree: Tree, item: HTMLElement) => {
      fireEvent.click(item);
      flush();
      fireEvent.keyDown(tree.nav, { key: "F2" });
      flush();
    },
    "the menu": (_tree: Tree, item: HTMLElement) => {
      fireEvent.contextMenu(item);
      flush();
      fireEvent.click(screen.getByRole("menuitem", { name: /rename|renomear|renombrar/i }));
      flush();
    },
  };

  /** Lets the deferred focus of the row run. */
  async function settle() {
    await new Promise((resolve) => setTimeout(resolve, 0));
    flush();
  }

  /** Types over the row that really has the focus, as the keyboard does. */
  function typeName(name: string): HTMLElement {
    const target = document.activeElement as HTMLElement;
    if (!target.classList.contains("tree-name")) throw new Error("no row has the focus");
    target.textContent = name;
    return target;
  }

  const CASES = (["F2", "the menu"] as const).flatMap((way) =>
    (["vault", "inner"] as const).flatMap((rootId) =>
      ([["README.md", "file", "README"], ["docs", "folder", "docs"]] as const).map(
        ([path, kind, base]) => ({ way, rootId, path, kind, base }),
      ),
    ),
  );

  it.each(CASES)("$way on the $kind $path of $rootId edits and renames only that row", async ({ way, rootId, path, base }) => {
    const tree = mountTwoFolders();
    const other = rootId === "vault" ? "inner" : "vault";
    const otherNames = tree.names(other);
    startRename[way](tree, tree.row(rootId, path));
    expect(tree.editing()).toEqual([`${rootId}:${path}`]);
    await settle();
    expect(tree.editing()).toEqual([`${rootId}:${path}`]);
    expect(document.activeElement).toBe(tree.row(rootId, path).querySelector(".tree-name"));
    expect(window.getSelection()?.toString()).toBe(base);

    fireEvent.keyDown(typeName("renamed"), { key: "Enter" });
    await settle();
    expect(tree.onRename.mock.calls.map(([entry, root, name]) => [root, entry.path, name])).toEqual([
      [rootId, path, "renamed"],
    ]);
    expect(tree.editing()).toEqual([]);
    expect(tree.names(rootId)).toContain("renamed");
    expect(tree.names(other)).toEqual(otherNames);
  });

  it("edits the file inside the folder, not the same file of the folder opened alone", async () => {
    const tree = mountTwoFolders();
    fireEvent.click(tree.row("vault", "inner").querySelector(".tree-chevron")!);
    flush();
    startRename.F2(tree, tree.row("vault", "inner/README.md"));
    await settle();
    expect(tree.editing()).toEqual(["vault:inner/README.md"]);
  });

  it("edits the row of the second folder while the same path of the first one is open", async () => {
    const tree = mountTwoFolders({ path: "README.md", rootId: "vault" });
    startRename.F2(tree, tree.row("inner", "README.md"));
    await settle();
    expect(tree.editing()).toEqual(["inner:README.md"]);
  });

  it("Escape closes the edit and renames nothing", async () => {
    const tree = mountTwoFolders();
    startRename.F2(tree, tree.row("inner", "README.md"));
    await settle();
    fireEvent.keyDown(typeName("dropped.md"), { key: "Escape" });
    await settle();
    expect(tree.editing()).toEqual([]);
    expect(tree.onRename).not.toHaveBeenCalled();
    expect(tree.names("inner")).toEqual(["docs", "README.md"]);
    expect(document.activeElement).toBe(tree.nav);
  });

  it("the Enter and Escape of an input method do not end the name edit, the next Enter does (MRK-245)", async () => {
    const tree = mountTwoFolders();
    startRename.F2(tree, tree.row("inner", "README.md"));
    await settle();
    const name = typeName("かき");
    fireEvent.keyDown(name, { key: "Enter", isComposing: true });
    fireEvent.keyDown(name, { key: "Escape", isComposing: true });
    fireEvent.keyDown(name, { key: "Process", keyCode: 229 });
    await settle();
    // The word is still being written: the edit holds the row and the text.
    expect(tree.editing()).toEqual(["inner:README.md"]);
    expect(tree.onRename).not.toHaveBeenCalled();
    fireEvent.keyDown(name, { key: "Enter" });
    await settle();
    expect(tree.onRename.mock.calls.map(([, , renamed]) => renamed)).toEqual(["かき"]);
  });

  it("losing the focus renames only the edited file", async () => {
    const tree = mountTwoFolders();
    startRename.F2(tree, tree.row("inner", "README.md"));
    await settle();
    typeName("left.md").blur();
    await settle();
    expect(tree.onRename.mock.calls.map(([entry, root, name]) => [root, entry.path, name])).toEqual([
      ["inner", "README.md", "left.md"],
    ]);
    expect(tree.editing()).toEqual([]);
  });

  it("the window loses the focus with an unchanged name: the edit ends, and the arrows move in the tree", async () => {
    const tree = mountTwoFolders();
    startRename.F2(tree, tree.row("inner", "README.md"));
    await settle();
    const name = tree.row("inner", "README.md").querySelector<HTMLElement>(".tree-name")!;
    // Another window comes to the front: the name gets a `blur` and stays the
    // active element of the page. There is no second window here, so the test
    // sends the event. A browser would then move the focus to `body`, when the
    // name stops being editable; happy-dom leaves it on the name.
    expect(document.activeElement).toBe(name);
    fireEvent.blur(name);
    await settle();
    expect(tree.editing()).toEqual([]);
    expect(tree.onRename).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(tree.nav);

    fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
    flush();
    const marked = [...tree.container.querySelectorAll<HTMLElement>(".tree-item.focused")];
    expect(marked.map((el) => `${el.dataset.rootId}:${el.dataset.path}`)).toEqual(["inner:docs"]);
  });

  it.each([
    { left: true, where: "stays where the person went" },
    { left: false, where: "goes to the tree when it was in the name" },
  ])("a rename that ends late: the focus $where", async ({ left }) => {
    const tree = mountTwoFolders();
    const disk = Promise.withResolvers<void>();
    // The answer comes before the tree is read again, so the row is still there.
    tree.onRename.mockImplementation(() => disk.promise);
    startRename.F2(tree, tree.row("inner", "README.md"));
    await settle();
    fireEvent.keyDown(typeName("late.md"), { key: "Enter" });
    const editor = document.createElement("textarea");
    document.body.append(editor);
    try {
      if (left) editor.focus();
      await settle();
      disk.resolve();
      await settle();
      expect(tree.editing()).toEqual([]);
      expect(document.activeElement).toBe(left ? editor : tree.nav);
    } finally {
      editor.remove();
    }
  });

  it("ArrowLeft goes to the parent folder of the same open folder", () => {
    const tree = mountTwoFolders();
    fireEvent.click(tree.row("inner", "docs").querySelector(".tree-chevron")!);
    flush();
    fireEvent.click(tree.row("inner", "docs/page.md"));
    flush();
    fireEvent.keyDown(tree.nav, { key: "ArrowLeft" });
    flush();
    const focused = Array.from(tree.container.querySelectorAll<HTMLElement>(".tree-item.focused"));
    expect(focused.map((el) => `${el.dataset.rootId}:${el.dataset.path}`)).toEqual(["inner:docs"]);
  });

  it("scrolls to the open file in its own folder", async () => {
    const scrolled: string[] = [];
    const spy = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) {
      scrolled.push(`${this.dataset.rootId}:${this.dataset.path}`);
    });
    try {
      mountTwoFolders({ path: "README.md", rootId: "inner" });
      await settle();
      expect(scrolled).toEqual(["inner:README.md"]);
    } finally {
      spy.mockRestore();
    }
  });
});

// MRK-173, second part — an edit ends when the user moves to another document,
// not because one was already open. The real app state, tab actions, file loader
// and folder store run here; only the IPC is a double, over a disk in memory.
describe("FileTree inline rename while a document is open", () => {
  let disk: Map<string, string>;
  /** Commands that wait: `command path`, with the path the command reads. */
  let holds: Map<string, Promise<void>>;
  let restoreOffsetParent: () => void;
  let disposeApp: () => void;

  beforeEach(() => {
    localStorage.clear();
    restoreOffsetParent = mockVisibleOffsetParent();
    holds = new Map();
    disk = new Map(
      ["/a/docs/page.md", "/a/notes.md", "/a/other.md", "/b/docs/page.md", "/b/notes.md"].map((path) => [path, `text of ${path}`]),
    );
    const invoke = async (command: string, args: Record<string, string>) => {
      if (command === "read_dir") {
        await holds.get(`read_dir ${args.path}`);
        return readDir(args.path!);
      }
      if (command === "read_file") {
        await holds.get(`read_file ${args.path}`);
        return disk.get(args.path!);
      }
      if (command === "rename_file") {
        const from = `${args.root}/${args.oldRelative}`;
        await holds.get(`rename_file ${from}`);
        for (const [path, text] of [...disk]) {
          if (path !== from && !path.startsWith(`${from}/`)) continue;
          disk.delete(path);
          disk.set(`${args.root}/${args.newRelative}${path.slice(from.length)}`, text);
        }
      }
      if (command === "create_file") {
        const path = `${args.root}/${args.relative}`;
        await holds.get(`create_file ${path}`);
        if (disk.has(path)) throw "file already exists";
        disk.set(path, "");
      }
      return command === "plugin:event|listen" ? 1 : undefined;
    };
    vi.stubGlobal("__TAURI_INTERNALS__", { invoke, transformCallback: () => 1, convertFileSrc: (path: string) => path });
    vi.stubGlobal("__TAURI_EVENT_PLUGIN_INTERNALS__", { unregisterListener: () => {} });
  });
  afterEach(() => {
    cleanup();
    disposeApp();
    restoreOffsetParent();
    vi.unstubAllGlobals();
  });

  /** The files and folders under `root`; `parent` is where the paths start. */
  function readDir(root: string, parent = ""): FSEntry[] {
    const names = [...disk.keys()]
      .filter((path) => path.startsWith(`${root}/${parent}`))
      .map((path) => path.slice(root.length + 1 + parent.length));
    const folders = new Set(names.filter((name) => name.includes("/")).map((name) => name.split("/")[0]!));
    return [
      ...[...folders].sort().map((name) => dir(name, readDir(root, `${parent}${name}/`), parent + name)),
      ...names.filter((name) => !name.includes("/")).sort().map((name) => file(name, parent + name)),
    ];
  }

  function hold(command: string): (error?: Error) => void {
    const gate = Promise.withResolvers<void>();
    holds.set(command, gate.promise);
    return (error) => {
      holds.delete(command);
      if (error) gate.reject(error);
      else gate.resolve();
    };
  }

  /** Lets reads, conversions and the deferred focus of a row finish. */
  async function settle() {
    for (let i = 0; i < 4; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      flush();
    }
  }

  async function mountApp(...folders: string[]) {
    const app = createRoot((dispose) => {
      disposeApp = dispose;
      const paneManager: ReturnType<typeof createPaneManager> = createPaneManager({
        onTabSelected: (pane, tab) => { void actions.selectTab(pane, tab); },
      });
      const state = createAppState({
        paneManager,
        getStoredTheme: () => "light",
        applyTheme: () => {},
        convertAdoc: async () => { throw new Error("unexpected"); },
        convertMarkdown: async ({ fileContent }) => ({ html: `<p>${fileContent}</p>`, frontmatter: null, toc: null, meta: {} }),
      });
      const [rootPaths, setRootPaths] = createSignal(new Map<string, string>());
      const watcher = new FileWatcher(() => {});
      const loader = createFileLoader({ state, rootPaths, watcher });
      const actions: ReturnType<typeof createTabActions> = createTabActions({ state, rootPaths, ...loader });
      const folder = createFolder({
        state, rootPaths, setRootPaths, watcher,
        onRootClosed: actions.closeRootTabs, onFileRenamed: actions.renameOpenTab,
      });
      return { state, actions, folder };
    });
    for (const path of folders) await app.folder.openFolderPath(path);
    await settle();
    const { container } = render(() => (
      <AppProvider state={app.state}>
        <FileTree
          roots={app.state.rootsList()}
          selectedPath={app.state.selectedFile()?.path ?? null}
          selectedRootId={documentRootId(app.state.paneManager.activePane())}
          onSelect={(entry, rootId) => { void app.actions.openFile(entry, rootId); }}
          onRename={app.folder.handleRename}
          onCreate={createEntryHandler({
            folder: app.folder,
            findEntry: app.state.findEntryByPath,
            open: (entry, rootId) => app.actions.openFile(entry, rootId),
          })}
        />
      </AppProvider>
    ));
    flush();
    const pane = app.state.paneManager.activePane();
    const label = (el: Element) => {
      const item = el.closest<HTMLElement>(".tree-item, .workspace-root-header")!;
      return `${item.dataset.rootId}/${item.dataset.path ?? ""}`;
    };
    const row = (path: string): HTMLElement => {
      const found = Array.from(container.querySelectorAll<HTMLElement>(".tree-item")).filter((el) => label(el) === path);
      if (found.length !== 1) throw new Error(`expected one row ${path}, found ${found.length}`);
      return found[0]!;
    };
    return {
      ...app,
      row,
      name: (path: string) => row(path).querySelector<HTMLElement>(".tree-name")!,
      names: () => Array.from(container.querySelectorAll(".tree-name")).map((el) => el.textContent),
      editing: () =>
        Array.from(container.querySelectorAll('.tree-name[contenteditable]:not([contenteditable="false"])')).map(label),
      /** The document on screen: its tab, its file and its text. */
      document: () => {
        const tab = pane.tabs.getActiveTab();
        return [`${tab?.rootId}/${tab?.filePath}`, pane.selectedFile()?.path, pane.editorContent()];
      },
      async open(path: string) {
        const rootId = path.slice(0, 2);
        await app.actions.openFile(file(path.slice(path.lastIndexOf("/") + 1), path.slice(3)), rootId, true);
        await settle();
      },
      async showTab(path: string) {
        const tab = pane.tabs.findTabByFile(path.slice(3), path.slice(0, 2));
        if (!tab) throw new Error(`no tab for ${path}`);
        void app.actions.activateTab(pane, tab.id);
        await settle();
      },
      /** Moves the tree's cursor to the row, without a click: a click opens. */
      async pressF2(path: string) {
        const nav = container.querySelector<HTMLElement>("nav.file-tree")!;
        const focused = () => container.querySelector<HTMLElement>(".tree-item.focused, .workspace-root-header.focused")!;
        // MRK-418: Home lands on the workspace's header; the walk starts there.
        fireEvent.keyDown(nav, { key: "Home" });
        flush();
        for (let i = 0; i < 20 && label(focused()) !== path; i += 1) {
          fireEvent.keyDown(nav, { key: "ArrowDown" });
          flush();
        }
        expect(label(focused())).toBe(path);
        fireEvent.keyDown(nav, { key: "F2" });
        await settle();
      },
      async chooseRename(path: string) {
        fireEvent.contextMenu(row(path));
        flush();
        fireEvent.click(screen.getByRole("menuitem", { name: /rename|renomear|renombrar/i }));
        await settle();
      },
    };
  }

  /** Types over the row that really has the focus, as the keyboard does. */
  function typeName(name: string): HTMLElement {
    const target = document.activeElement as HTMLElement;
    if (!target.classList.contains("tree-name")) throw new Error("no row has the focus");
    target.textContent = name;
    return target;
  }

  it.each([
    ["F2", "folder", "/a/docs", "papers", "/a/papers/page.md", "text of /a/docs/page.md"],
    ["the menu", "folder", "/a/docs", "papers", "/a/papers/page.md", "text of /a/docs/page.md"],
    ["F2", "closed file", "/a/other.md", "moved.md", "/a/moved.md", "text of /a/other.md"],
    ["the menu", "closed file", "/a/other.md", "moved.md", "/a/moved.md", "text of /a/other.md"],
  ])("%s renames a %s and the open document stays", async (way, _kind, target, name, moved, text) => {
    const app = await mountApp("/a");
    await app.open("/a/notes.md");
    await (way === "F2" ? app.pressF2(target) : app.chooseRename(target));
    expect(app.editing()).toEqual([target]);
    fireEvent.keyDown(typeName(name), { key: "Enter" });
    await settle();
    expect(app.editing()).toEqual([]);
    expect(app.names()).toContain(name);
    expect(disk.get(moved)).toBe(text);
    expect([...disk.keys()].filter((path) => path === target || path.startsWith(`${target}/`))).toEqual([]);
    expect(app.document()).toEqual(["/a/notes.md", "notes.md", "text of /a/notes.md"]);
  });

  it("an open folder is open under its new name, over the host of the app", async () => {
    const app = await mountApp("/a");
    fireEvent.click(app.row("/a/docs").querySelector(".tree-chevron")!);
    flush();
    await app.pressF2("/a/docs");
    fireEvent.keyDown(typeName("papers"), { key: "Enter" });
    await settle();
    expect(app.row("/a/papers").dataset.expanded).toBe("true");
    expect(app.names()).toContain("page.md");
  });

  it("after a rename, a new entry with the old name is not in edit mode", async () => {
    const app = await mountApp("/a");
    await app.open("/a/notes.md");
    await app.chooseRename("/a/other.md");
    fireEvent.keyDown(typeName("moved.md"), { key: "Enter" });
    await settle();
    expect(app.names()).toContain("moved.md");
    disk.set("/a/other.md", "a new file under the old name");
    await app.folder.refreshAllRoots();
    await settle();
    expect(app.names()).toContain("other.md");
    expect(app.editing()).toEqual([]);
  });

  /** A place outside the tree with the focus, as the editor has it. */
  async function elsewhere(run: (editor: HTMLElement) => Promise<void>) {
    const editor = document.createElement("textarea");
    document.body.append(editor);
    try {
      editor.focus();
      await settle();
      expect(document.activeElement).toBe(editor);
      await run(editor);
    } finally {
      editor.remove();
    }
  }
  const told = () => [...document.querySelectorAll('[data-slot="toast-title"]')].map((el) => el.textContent);

  describe("a rename and another document", () => {
    beforeEach(() => {
      // The tests before this one can leave a notice in the store of the toasts.
      toast.dismiss();
      flush();
      render(() => <Toaster />);
      expect(told()).toEqual([]);
    });
    afterEach(() => {
      toast.dismiss();
      flush();
    });
    const DROPPED = "“a:b.md” was not saved: the name field closed.";

    async function refusedRename() {
      const app = await mountApp("/a");
      await app.open("/a/docs/page.md");
      await app.open("/a/notes.md");
      await app.chooseRename("/a/other.md");
      fireEvent.input(typeName("a:b.md"));
      fireEvent.keyDown(document.activeElement!, { key: "Enter" });
      await settle();
      expect(app.editing()).toEqual(["/a/other.md"]);
      return app;
    }

    it("ends a refused rename, tells the name, and leaves the focus where the person writes", async () => {
      const app = await refusedRename();
      await elsewhere(async (editor) => {
        await app.showTab("/a/docs/page.md");
        expect(app.editing()).toEqual([]);
        expect(told()).toEqual([DROPPED]);
        expect(document.activeElement).toBe(editor);
      });
    });

    it("ends a refused rename that has the focus, and the tree takes it", async () => {
      const app = await refusedRename();
      expect(document.activeElement).toBe(app.name("/a/other.md"));
      await app.showTab("/a/docs/page.md");
      expect(app.editing()).toEqual([]);
      expect(told()).toEqual([DROPPED]);
      expect(document.activeElement).toBe(app.row("/a/other.md").closest("nav"));
    });

    it("does not end a rename that is at work on the disk", async () => {
      const app = await mountApp("/a");
      await app.open("/a/docs/page.md");
      await app.open("/a/notes.md");
      await app.chooseRename("/a/other.md");
      const release = hold("rename_file /a/other.md");
      fireEvent.keyDown(typeName("moved.md"), { key: "Enter" });
      await settle();
      await app.showTab("/a/docs/page.md");
      expect(app.editing()).toEqual(["/a/other.md"]);
      expect(app.name("/a/other.md").textContent).toBe("moved.md");
      release();
      await settle();
      expect(app.editing()).toEqual([]);
      expect(app.names()).toContain("moved.md");
      expect(told()).toEqual([]);
    });
  });

  it("leaving a name that did not change ends the edit and leaves the focus where the person went", async () => {
    const app = await mountApp("/a");
    await app.chooseRename("/a/other.md");
    await elsewhere(async (editor) => {
      expect(app.editing()).toEqual([]);
      expect(document.activeElement).toBe(editor);
    });
  });

  it("a rename the disk refuses keeps the edit with the typed name, and Escape puts the old one back", async () => {
    const app = await mountApp("/a");
    await app.open("/a/notes.md");
    await app.chooseRename("/a/other.md");
    const release = hold("rename_file /a/other.md");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      fireEvent.keyDown(typeName("moved.md"), { key: "Enter" });
      // The names of the file are taken before the disk is told.
      await settle();
      release(new Error("Permission denied (os error 13)"));
      await settle();
      expect(app.editing()).toEqual(["/a/other.md"]);
      expect(app.name("/a/other.md").textContent).toBe("moved.md");
      expect(document.activeElement).toBe(app.name("/a/other.md"));
      expect(disk.has("/a/other.md")).toBe(true);
      fireEvent.keyDown(app.name("/a/other.md"), { key: "Escape" });
      await settle();
      expect(app.editing()).toEqual([]);
      expect(app.name("/a/other.md").textContent).toBe("other.md");
      expect(document.activeElement).toBe(app.row("/a/other.md").closest("nav"));
    } finally {
      errors.mockRestore();
    }
  });

  describe("a new file with a path", () => {
    async function typePath(app: Awaited<ReturnType<typeof mountApp>>, parentPath: string, path: string) {
      app.state.setCreatingAt({ parentPath, rootId: "/a", kind: "file" });
      await settle();
      fireEvent.input(document.activeElement!, { target: { value: path } });
      fireEvent.keyDown(document.activeElement!, { key: "Enter" });
      await settle();
    }
    const field = () => document.querySelector<HTMLInputElement>(".tree-create-input");

    it.each([
      ["", "notes/today.md", "notes/today.md"],
      ["", "x/y/z", "x/y/z.md"],
      ["docs", "notes/today.md", "docs/notes/today.md"],
    ])("parent «%s»: %s is created, shown and opened in folders that were not in the tree", async (parent, typed, created) => {
      const app = await mountApp("/a");
      await app.open("/a/notes.md");
      await typePath(app, parent, typed);
      expect(disk.get(`/a/${created}`)).toBe("");
      expect(field()).toBeNull();
      expect(app.row(`/a/${created}`).classList.contains("selected")).toBe(true);
      expect(app.document()).toEqual([`/a/${created}`, created, ""]);
    });

    it("the tree is read again while the disk works: the path stays, and the file opens after it", async () => {
      const app = await mountApp("/a");
      const release = hold("create_file /a/docs/notes/today.md");
      await typePath(app, "docs", "notes/today.md");
      const before = field();
      // The folder of the path is on the disk before its file.
      disk.set("/a/docs/notes/other.md", "other");
      await app.folder.refreshAllRoots();
      await settle();
      expect(app.names()).toContain("notes");
      expect(field()).toBe(before);
      expect(field()!.value).toBe("notes/today.md");
      expect(document.activeElement).toBe(field());
      release();
      await settle();
      expect(field()).toBeNull();
      expect(app.document()[0]).toBe("/a/docs/notes/today.md");
      expect(app.names()).toContain("today.md");
    });
  });

  it("keeps the edit when the same path is open in the other folder", async () => {
    const app = await mountApp("/a", "/b");
    await app.open("/b/notes.md");
    await app.chooseRename("/a/notes.md");
    expect(app.editing()).toEqual(["/a/notes.md"]);
  });

  it("keeps the edit of a file clicked just before F2 while it finishes opening", async () => {
    const app = await mountApp("/a");
    await app.open("/a/notes.md");
    const release = hold("read_file /a/other.md");
    fireEvent.click(app.row("/a/other.md"));
    flush();
    fireEvent.keyDown(app.row("/a/other.md").closest("nav")!, { key: "F2" });
    await settle();
    typeName("typed.md");
    release();
    await settle();
    expect(app.document()).toEqual(["/a/other.md", "other.md", "text of /a/other.md"]);
    expect(app.editing()).toEqual(["/a/other.md"]);
    expect(app.name("/a/other.md").textContent).toBe("typed.md");
  });

  it("keeps the edit when the document that opens is the edited file", async () => {
    const app = await mountApp("/a");
    await app.open("/a/notes.md");
    await app.chooseRename("/a/other.md");
    typeName("typed.md");
    await app.open("/a/other.md");
    expect(app.document()[0]).toBe("/a/other.md");
    expect(app.editing()).toEqual(["/a/other.md"]);
    expect(app.name("/a/other.md").textContent).toBe("typed.md");
  });

  it("keeps the edit when another folder opens and is selected in the tree", async () => {
    const app = await mountApp("/a");
    await app.open("/a/notes.md");
    await app.chooseRename("/a/docs");
    typeName("typed");
    await app.folder.openFolderPath("/b");
    await settle();
    expect(app.state.selectedRootId()).toBe("/b");
    expect(app.editing()).toEqual(["/a/docs"]);
    expect(app.name("/a/docs").textContent).toBe("typed");
  });

  type App = Awaited<ReturnType<typeof mountApp>>;
  it.each<[string, string, (app: App) => Promise<void>, string]>([
    ["another file opens", "/a/docs", (app) => app.open("/a/other.md"), "/a/other.md"],
    ["the tab of another file is shown", "/a/docs", (app) => app.showTab("/b/docs/page.md"), "/b/docs/page.md"],
    ["the tab of the same path in the other folder is shown", "/a/notes.md", (app) => app.showTab("/b/notes.md"), "/b/notes.md"],
  ])("ends the edit without renaming when %s", async (_what, edited, move, shown) => {
    const app = await mountApp("/a", "/b");
    for (const path of ["/b/docs/page.md", "/b/notes.md", "/a/notes.md"]) await app.open(path);
    const before = [...disk.keys()];
    await app.chooseRename(edited);
    expect(app.editing()).toEqual([edited]);
    typeName("dropped");
    await move(app);
    expect(app.document()[0]).toBe(shown);
    expect(app.editing()).toEqual([]);
    expect(app.names()).not.toContain("dropped");
    expect([...disk.keys()]).toEqual(before);
  });

  // The new file took the id that the tab of the first one had (MRK-181).
  it.each(["closes", "is behind"])("ends the edit when the tab of a new file with the old name of another %s", async (how) => {
    const app = await mountApp("/a");
    await app.open("/a/notes.md");
    await app.chooseRename("/a/notes.md");
    fireEvent.keyDown(typeName("moved.md"), { key: "Enter" });
    await settle();
    disk.set("/a/notes.md", "a new file under the old name");
    await app.folder.refreshAllRoots();
    await settle();
    await app.open("/a/notes.md");
    await app.chooseRename("/a/docs");
    typeName("dropped");
    expect(app.editing()).toEqual(["/a/docs"]);
    if (how === "closes") {
      const pane = app.state.paneManager.activePane();
      app.actions.closeTabs(pane, [pane.tabs.activeTabId()!]);
      await settle();
    } else await app.showTab("/a/moved.md");
    expect(app.document().slice(0, 2)).toEqual(["/a/moved.md", "moved.md"]);
    expect(app.editing()).toEqual([]);
    expect(app.names()).not.toContain("dropped");
    expect(disk.has("/a/docs/page.md")).toBe(true);
  });

  it("keeps the edit when the new file with the old name is renamed too", async () => {
    const app = await mountApp("/a");
    const pane = app.state.paneManager.activePane();
    await app.open("/a/notes.md");
    await app.folder.handleRename(file("notes.md"), "/a", "moved.md");
    disk.set("/a/notes.md", "a new file under the old name");
    await app.folder.refreshAllRoots();
    await settle();
    await app.open("/a/notes.md");
    await app.chooseRename("/a/docs");
    await app.folder.handleRename(file("notes.md"), "/a", "third.md");
    await settle();
    expect(pane.selectedFile()?.path).toBe("third.md");
    expect(app.editing()).toEqual(["/a/docs"]);
  });

  it("ends the edit without renaming when a first document opens", async () => {
    const app = await mountApp("/a");
    await app.chooseRename("/a/docs");
    typeName("dropped");
    await app.open("/a/notes.md");
    expect(app.editing()).toEqual([]);
    expect(app.names()).not.toContain("dropped");
    expect(disk.has("/a/docs/page.md")).toBe(true);
  });

  it("keeps the edit when the open document closes, and ends it when another opens", async () => {
    const app = await mountApp("/a");
    await app.open("/a/notes.md");
    await app.chooseRename("/a/docs");
    const pane = app.state.paneManager.activePane();
    app.actions.closeTabs(pane, [pane.tabs.activeTabId()!]);
    await settle();
    expect(pane.selectedFile()).toBeNull();
    expect(app.editing()).toEqual(["/a/docs"]);
    await app.open("/a/other.md");
    expect(app.editing()).toEqual([]);
  });

  it("ends the edit without renaming when the active pane changes to another document", async () => {
    const app = await mountApp("/a");
    await app.open("/a/notes.md");
    app.state.paneManager.splitFromActive();
    flush();
    app.state.paneManager.setActivePane(1);
    flush();
    await app.open("/a/other.md");
    await app.chooseRename("/a/docs");
    typeName("dropped");
    expect(app.editing()).toEqual(["/a/docs"]);
    app.state.paneManager.setActivePane(0);
    await settle();
    expect(app.state.selectedFile()?.path).toBe("notes.md");
    expect(app.editing()).toEqual([]);
    expect(app.names()).not.toContain("dropped");
    expect(disk.has("/a/docs/page.md")).toBe(true);
  });

  it("a slow rename closes the edit started again on its own row", async () => {
    const app = await mountApp("/a");
    await app.open("/a/notes.md");
    await app.chooseRename("/a/other.md");
    const release = hold("rename_file /a/other.md");
    fireEvent.keyDown(typeName("moved.md"), { key: "Enter" });
    await settle();
    await app.chooseRename("/a/other.md");
    release();
    await settle();
    expect(app.names()).toContain("moved.md");
    // A new file with the old name must not open in edit mode.
    disk.set("/a/other.md", "new");
    await app.folder.refreshAllRoots();
    await settle();
    expect(app.names()).toContain("other.md");
    expect(app.editing()).toEqual([]);
  });

  it.each(["ends", "fails"])("a slow rename that %s leaves the edit of the same path in the other folder", async (end) => {
    const app = await mountApp("/a", "/b");
    await app.chooseRename("/a/notes.md");
    const release = hold("rename_file /a/notes.md");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    fireEvent.keyDown(typeName("moved.md"), { key: "Enter" });
    await settle();
    await app.chooseRename("/b/notes.md");
    typeName("typed.md");
    release(end === "fails" ? new Error("denied") : undefined);
    await settle();
    errors.mockRestore();
    expect(app.editing()).toEqual(["/b/notes.md"]);
    expect(app.name("/b/notes.md").textContent).toBe("typed.md");
  });

  it.each([
    { end: "ends", left: null },
    { end: "fails", left: { path: "docs/page.md", rootId: "/a" } },
  ])("a slow rename of a folder that $end decides the edit of a file inside it", async ({ end, left }) => {
    const app = await mountApp("/a");
    fireEvent.click(app.row("/a/docs").querySelector(".tree-chevron")!);
    await settle();
    await app.chooseRename("/a/docs");
    const release = hold("rename_file /a/docs");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    fireEvent.keyDown(typeName("papers"), { key: "Enter" });
    await settle();
    await app.chooseRename("/a/docs/page.md");
    release(end === "fails" ? new Error("denied") : undefined);
    await settle();
    errors.mockRestore();
    expect(disk.has("/a/papers/page.md")).toBe(end === "ends");
    expect(app.state.editingPath()).toEqual(left);
  });

  it.each(["/a/docs-old/page.md", "/a/docs.md", "/b/docs/page.md"])("a slow rename of /a/docs leaves the edit of %s", async (target) => {
    disk.set("/a/docs-old/page.md", "old");
    disk.set("/a/docs.md", "file");
    const app = await mountApp("/a", "/b");
    const folder = target.split("/").slice(0, 3).join("/");
    if (folder !== target) {
      fireEvent.click(app.row(folder).querySelector(".tree-chevron")!);
      await settle();
    }
    await app.chooseRename("/a/docs");
    const release = hold("rename_file /a/docs");
    fireEvent.keyDown(typeName("papers"), { key: "Enter" });
    await settle();
    await app.chooseRename(target);
    typeName("typed.md");
    release();
    await settle();
    expect(disk.has("/a/papers/page.md")).toBe(true);
    expect(app.editing()).toEqual([target]);
    expect(app.name(target).textContent).toBe("typed.md");
  });

  it("ends the edit when the shown tab is a file renamed earlier, not the open one", async () => {
    const app = await mountApp("/a");
    await app.open("/a/notes.md");
    await app.folder.handleRename(file("notes.md"), "/a", "moved.md");
    disk.set("/a/notes.md", "a new file under the old name");
    await app.folder.refreshAllRoots();
    await app.open("/a/notes.md");
    await app.chooseRename("/a/docs");
    expect(app.editing()).toEqual(["/a/docs"]);
    await app.showTab("/a/moved.md");
    expect(app.editing()).toEqual([]);
  });

  it.each([
    ["the open file", "/a/notes.md", "renamed.md", "/a/renamed.md"],
    ["the folder of the open file", "/a/docs", "papers", "/a/papers/page.md"],
  ])("renaming %s keeps the typed name until the tree is read again", async (_what, target, name, moved) => {
    const app = await mountApp("/a");
    await app.open(target === "/a/docs" ? "/a/docs/page.md" : target);
    const text = app.document()[2];
    await app.chooseRename(target);
    const release = hold("read_dir /a");
    fireEvent.keyDown(typeName(name), { key: "Enter" });
    await settle();
    // Renamed on disk and in the tab; the tree still waits for its new list.
    expect(app.document()).toEqual([moved, moved.slice(3), text]);
    expect(app.name(target).textContent).toBe(name);
    release();
    await settle();
    expect(app.names()).toContain(name);
    expect(app.names()).not.toContain(target.slice(3));
    expect(app.editing()).toEqual([]);
    expect(disk.get(moved)).toBe(text);
    expect(app.document()).toEqual([moved, moved.slice(3), text]);
  });

  it.each([
    ["the open file", "ends", "/a/notes.md"],
    ["a closed file", "ends", "/a/other.md"],
    ["a closed file", "fails", "/a/other.md"],
  ])("a slow rename of %s that %s leaves the edit of another row alone", async (_what, end, slow) => {
    const app = await mountApp("/a");
    await app.open("/a/notes.md");
    await app.chooseRename(slow);
    const release = hold(`rename_file ${slow}`);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      fireEvent.keyDown(typeName("slow.md"), { key: "Enter" });
      await settle();
      await app.chooseRename("/a/docs");
      expect(app.editing()).toEqual(["/a/docs"]);
      typeName("typed");
      release(end === "fails" ? new Error("Permission denied") : undefined);
      await settle();
      expect(disk.has("/a/slow.md")).toBe(end === "ends");
      expect(app.editing()).toEqual(["/a/docs"]);
      expect(document.activeElement).toBe(app.name("/a/docs"));
      expect(app.name("/a/docs").textContent).toBe("typed");
    } finally {
      errors.mockRestore();
    }
  });
});

describe("FileTree controls by keyboard (MRK-201)", () => {
  function tree(props: Record<string, unknown> = {}) {
    const onSelect = vi.fn();
    const onWindowKey = vi.fn();
    const view = render(() => (
      <AppProvider state={makeAppStub()}>
        <FileTree
          roots={SINGLE_ROOT}
          selectedPath="README.md"
          selectedRootId="r1"
          onSelect={onSelect}
          onToggleShowAllFiles={() => {}}
          {...props}
        />
      </AppProvider>
    ));
    const listen = (e: Event) => onWindowKey((e as KeyboardEvent).key);
    window.addEventListener("keydown", listen);
    stop = () => window.removeEventListener("keydown", listen);
    onSelect.mockClear();
    const filter = view.container.querySelector(".file-tree-search") as HTMLInputElement;
    return { ...view, filter, onSelect, onWindowKey, nav: view.container.querySelector("nav") as HTMLElement };
  }
  let stop = () => {};
  let restore = () => {};
  beforeEach(() => { restore = mockVisibleOffsetParent(); });
  afterEach(() => {
    stop();
    restore();
  });
  /** False when something took the key from the control. */
  const press = (target: Element, key: string, init: KeyboardEventInit = {}) => {
    const kept = fireEvent.keyDown(target, { key, ...init });
    flush();
    return kept;
  };

  it("Enter and Space on a button act on the button, not on the row", () => {
    const { container, filter, onSelect, nav } = tree();
    fireEvent.input(filter, { target: { value: "md" } });
    flush();
    const row = container.querySelector('[data-path="README.md"] .tree-item-more')!;
    for (const button of [screen.getByRole("button", { name: "Tree options" }), screen.getByRole("button", { name: "Clear filter" }), row]) {
      for (const key of ["Enter", " "]) expect(press(button, key), key).toBe(true);
    }
    expect(onSelect).not.toHaveBeenCalled();
    press(nav, "Enter");
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it("Enter and Space in the menu of options change the option and open no file; Escape goes back", async () => {
    const onToggleShowAllFiles = vi.fn();
    const { onSelect } = tree({ onToggleShowAllFiles });
    const button = screen.getByRole("button", { name: "Tree options" });
    button.focus();
    fireEvent.click(button, { detail: 0 });
    flush();
    const item = await screen.findByRole("menuitemcheckbox");
    item.focus();
    press(item, "Enter");
    press(item, " ");
    fireEvent.keyUp(item, { key: " " });
    flush();
    expect(onToggleShowAllFiles).toHaveBeenCalledTimes(2);
    expect(onSelect).not.toHaveBeenCalled();
    press(item, "Escape");
    await waitFor(() => expect(document.activeElement).toBe(button));
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("Tab reaches the buttons, and Clear filter leaves the focus in the field", () => {
    const { container, filter } = tree();
    fireEvent.input(filter, { target: { value: "md" } });
    flush();
    const clear = screen.getByRole("button", { name: "Clear filter" });
    for (const button of [clear, screen.getByRole("button", { name: "Tree options" }), container.querySelector<HTMLElement>(".tree-item-more")!]) {
      expect(button.tabIndex).toBe(0);
    }
    clear.focus();
    fireEvent.click(clear, { detail: 0 });
    flush();
    expect(filter.value).toBe("");
    expect(document.activeElement).toBe(filter);
  });

  it("the shortcuts of the app leave the filter, with text in it too", () => {
    const { filter, onWindowKey, onSelect } = tree();
    fireEvent.input(filter, { target: { value: "md" } });
    flush();
    for (const [key, init] of [
      ["P", { ctrlKey: true, shiftKey: true }], ["p", { ctrlKey: true }], ["s", { ctrlKey: true }],
      ["p", { metaKey: true }], ["Tab", { ctrlKey: true }], ["o", { ctrlKey: true, altKey: true }], ["v", { ctrlKey: true, altKey: true }], ["F11", {}],
    ] as const) {
      press(filter, key, init);
      expect(onWindowKey, key).toHaveBeenLastCalledWith(key);
    }
    expect(onWindowKey).toHaveBeenCalledTimes(8);
    expect(filter.value).toBe("md");
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("the keys of text stay in the filter and do not move the tree", () => {
    const { container, filter, onWindowKey, onSelect } = tree();
    const focused = () => container.querySelector(".tree-item.focused")?.getAttribute("data-path");
    const before = focused();
    for (const [key, init] of [
      ["a", { ctrlKey: true }], ["z", { ctrlKey: true }], ["Z", { ctrlKey: true, shiftKey: true }], ["c", { ctrlKey: true }],
      ["v", { metaKey: true }], ["x", { ctrlKey: true }], ["ArrowUp", {}], ["ArrowLeft", { ctrlKey: true }], ["Home", {}],
      ["End", {}], ["Enter", {}], [" ", {}], ["r", {}],
    ] as const) {
      expect(press(filter, key, init), key).toBe(true);
    }
    expect(onWindowKey).not.toHaveBeenCalled();
    expect(focused()).toBe(before);
    expect(onSelect).not.toHaveBeenCalled();
  });
});

describe("FileTree after the menu of a row (MRK-201)", () => {
  let restore = () => {};
  beforeEach(() => {
    const layout = mockVisibleOffsetParent();
    const popups = keepPopupsInPlace();
    restore = () => {
      popups();
      layout();
    };
  });
  afterEach(() => {
    cleanup();
    restore();
  });

  const LIST = [file("a.md"), file("b.md"), file("c.md"), dir("notes", [file("n.md", "notes/n.md")])];

  function mount(props: Record<string, unknown> = {}) {
    const [entries, setEntries] = createSignal(LIST);
    const [showAllFiles, setShowAllFiles] = createSignal(true);
    const onCopy = vi.fn();
    const onMove = vi.fn();
    const onDelete = vi.fn(async () => {});
    const view = render(() => (
      <AppProvider state={makeAppStub()}>
        <button type="button">Elsewhere</button>
        <FileTree
          roots={[makeRoot("r1", "vault", entries())]}
          selectedPath="a.md"
          selectedRootId="r1"
          showAllFiles={showAllFiles()}
          onSelect={() => {}}
          onCreate={() => {}}
          onRename={async () => {}}
          onCopy={onCopy}
          onMove={onMove}
          onDelete={onDelete}
          {...props}
        />
      </AppProvider>
    ));
    flush();
    const row = (path: string) => view.container.querySelector<HTMLElement>(`.tree-item[data-path="${path}"]`)!;
    return {
      onCopy, onDelete, onMove, row, setEntries, setShowAllFiles,
      nav: view.container.querySelector("nav") as HTMLElement,
      current: () => view.container.querySelector<HTMLElement>(".tree-item.focused")?.dataset.path,
      more: (path: string) => row(path).querySelector<HTMLElement>(".tree-item-more")!,
    };
  }
  const press = (key: string, init: KeyboardEventInit = {}) => {
    fireEvent.keyDown(document.activeElement!, { key, ...init });
    flush();
  };
  /** Told when the tree takes the focus, even for a moment. */
  const focusOf = (nav: HTMLElement) => {
    const told = vi.fn();
    nav.addEventListener("focus", told);
    return told;
  };
  async function openMenu(find: () => HTMLElement): Promise<void> {
    const button = find();
    button.focus();
    fireEvent.click(button, { detail: 0 });
    flush();
    await screen.findByRole("menu");
  }
  const item = (name: string) => screen.getByRole("menuitem", { name: new RegExp(`^${name}(?! Path)\\b`, "i") });
  const choose = {
    mouse(name: string) {
      const target = item(name);
      target.focus();
      fireEvent.pointerDown(target, { button: 0, pointerType: "mouse" });
      fireEvent.pointerUp(target, { button: 0, pointerType: "mouse" });
      fireEvent.click(target, { detail: 1 });
      flush();
    },
    keyboard(name: string) {
      item(name).focus();
      press("Enter");
    },
  };

  it.each(["mouse", "keyboard"] as const)("Copy then Ctrl+V pastes, and the arrows go on from the row: %s", async (how) => {
    const { current, more, nav, onCopy } = mount();
    expect(current()).toBe("a.md");
    await openMenu(() => more("b.md"));
    choose[how]("Copy");
    await waitFor(() => expect(document.activeElement).toBe(nav));
    expect(current()).toBe("b.md");
    press("v", { ctrlKey: true });
    expect(onCopy.mock.calls.map(([entry, target]) => [entry.path, target])).toEqual([["b.md", ""]]);
    press("ArrowDown");
    expect(current()).toBe("c.md");
  });

  it("Cut then Ctrl+V on a folder moves the entry", async () => {
    const { more, nav, onMove, current } = mount();
    await openMenu(() => more("b.md"));
    choose.keyboard("Cut");
    await waitFor(() => expect(document.activeElement).toBe(nav));
    press("End");
    expect(current()).toBe("notes");
    press("v", { ctrlKey: true });
    expect(onMove.mock.calls.map(([entry, target]) => [entry.path, target])).toEqual([["b.md", "notes"]]);
  });

  it("Escape goes to the tree, on the row of the menu", async () => {
    const { current, more, nav } = mount();
    await openMenu(() => more("c.md"));
    press("Escape");
    await waitFor(() => expect(document.activeElement).toBe(nav));
    expect(current()).toBe("c.md");
  });

  it("the menu of the right button does the same", async () => {
    const { current, nav, row } = mount();
    nav.focus();
    fireEvent.contextMenu(row("b.md"));
    flush();
    await screen.findByRole("menu");
    choose.keyboard("Copy");
    await waitFor(() => expect(document.activeElement).toBe(nav));
    expect(current()).toBe("b.md");
  });

  it("the menu of the workspace goes to the tree, on the workspace", async () => {
    const { current, nav } = mount();
    await openMenu(() => screen.getByRole("button", { name: "Workspace actions" }));
    press("Escape");
    await waitFor(() => expect(document.activeElement).toBe(nav));
    expect(current()).toBeUndefined();
    expect(document.querySelector(".workspace-root-active")).not.toBeNull();
  });

  it("Rename keeps the focus in the name, and the tree has it when a slow rename ends", async () => {
    let finish = () => {};
    const onRename = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const { more, nav, row } = mount({ onRename });
    await openMenu(() => more("b.md"));
    const passed = focusOf(nav);
    choose.keyboard("Rename");
    const name = () => row("b.md").querySelector<HTMLElement>(".tree-name")!;
    await waitFor(() => expect(document.activeElement).toBe(name()));
    // The menu ends its exit animation after the field is open.
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(document.activeElement).toBe(name());
    expect(passed).not.toHaveBeenCalled();
    name().textContent = "z.md";
    fireEvent.input(name());
    press("Enter");
    expect(onRename).toHaveBeenCalledTimes(1);
    finish();
    await waitFor(() => expect(document.activeElement).toBe(nav));
  });

  it.each(["the row", "the workspace"])("New File keeps the focus in its field: menu of %s", async (menu) => {
    const { more, nav } = mount();
    await openMenu(() => menu === "the row" ? more("b.md") : screen.getByRole("button", { name: "Workspace actions" }));
    const passed = focusOf(nav);
    choose.keyboard("New File");
    const field = await waitFor(() => {
      const input = document.querySelector<HTMLElement>(".tree-create-input");
      expect(input).not.toBeNull();
      return input!;
    });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(document.activeElement).toBe(field);
    expect(passed).not.toHaveBeenCalled();
  });

  it("a name given up does not keep the next menu from going to the tree", async () => {
    const { current, more, nav, row } = mount();
    await openMenu(() => more("b.md"));
    choose.keyboard("Rename");
    await waitFor(() => expect(document.activeElement).toBe(row("b.md").querySelector(".tree-name")));
    press("Escape");
    await openMenu(() => more("b.md"));
    press("Escape");
    await waitFor(() => expect(document.activeElement).toBe(nav));
    expect(current()).toBe("b.md");
  });

  it("Rename from the menu of the right button keeps the focus in the name", async () => {
    const { nav, row } = mount();
    nav.focus();
    fireEvent.contextMenu(row("b.md"));
    flush();
    await screen.findByRole("menu");
    choose.keyboard("Rename");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(document.activeElement).toBe(row("b.md").querySelector(".tree-name"));
  });

  it("a row deleted with its menu open leaves the focus on the tree", async () => {
    const { more, nav, setEntries } = mount();
    await openMenu(() => more("b.md"));
    item("Copy").focus();
    setEntries(LIST.filter((e) => e.path !== "b.md"));
    flush();
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(document.activeElement).toBe(nav);
  });

  it("a row filtered out with its menu open leaves the focus on the tree when it closes", async () => {
    const { more, nav, setEntries, setShowAllFiles, current } = mount();
    setEntries([...LIST, file("data.bin")]);
    flush();
    await openMenu(() => more("data.bin"));
    item("Copy").focus();
    setShowAllFiles(false);
    flush();
    press("Escape");
    await waitFor(() => expect(document.activeElement).toBe(nav));
    // The row is not on the screen: the arrows start from the top — MRK-418
    // makes that top the workspace's header, then the first entry.
    press("ArrowDown");
    press("ArrowDown");
    expect(current()).toBe("a.md");
  });

  /** Opens one of the two menus of a row, and says where it is in the page. */
  async function openFrom(which: "button" | "right click", tree: ReturnType<typeof mount>, path: string) {
    if (which === "button") await openMenu(() => tree.more(path));
    else {
      fireEvent.contextMenu(tree.row(path), { button: 2 });
      flush();
    }
    const menu = await screen.findByRole("menu");
    // In the page of the app the menu is in the tree, and not in the row.
    expect(tree.nav.contains(menu)).toBe(true);
    expect(tree.row(path).contains(menu)).toBe(false);
    return menu;
  }

  describe.each(["button", "right click"] as const)("the menu of the %s", (which) => {
    it.each(["mouse", "keyboard"] as const)("a command does not reach the row: %s", async (how) => {
      const calls: string[] = [];
      const told = (name: string) => (entry: FSEntry) => void calls.push(`${name} ${entry.path}`);
      const tree = mount({
        onSelect: told("open"),
        onDoubleClickFile: told("pin"),
        onOpenInNewTab: told("tab"),
        onAddToChat: told("chat"),
        onDelete: told("trash"),
      });
      for (const [name, call] of [
        ["Copy", null], ["Cut", null], ["Open in New Tab", "tab b.md"], ["Add to chat", "chat b.md"], ["Move to Trash", "trash b.md"],
      ] as const) {
        calls.length = 0;
        const menu = await openFrom(which, tree, "b.md");
        const target = item(name);
        fireEvent.mouseDown(target, { button: 1 });
        fireEvent.dblClick(target);
        fireEvent.contextMenu(target, { button: 2 });
        flush();
        expect(calls, name).toEqual([]);
        // The right click inside it opens no other menu.
        expect(screen.getAllByRole("menu"), name).toEqual([menu]);
        choose[how](name);
        expect(calls, name).toEqual(call ? [call] : []);
        await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      }
      // The row itself still opens the file.
      fireEvent.click(tree.row("b.md").querySelector(".tree-name")!);
      fireEvent.dblClick(tree.row("b.md"));
      flush();
      expect(calls).toEqual([`trash b.md`, "open b.md", "pin b.md"]);
    });

    it("its keys stay in it: the arrows, Home and End do not move the mark of the tree", async () => {
      const tree = mount();
      await openFrom(which, tree, "b.md");
      const before = tree.current();
      for (const key of ["ArrowDown", "ArrowUp", "End", "Home", "x"]) press(key);
      expect(tree.current()).toBe(before);
      expect(screen.getAllByRole("menu")).toHaveLength(1);
    });

    it.each(["Escape", "a press outside"])("%s closes it and opens nothing", async (how) => {
      const onSelect = vi.fn();
      const tree = mount({ onSelect });
      await openFrom(which, tree, "b.md");
      if (how === "Escape") press("Escape");
      else {
        const outside = tree.row("c.md");
        fireEvent.pointerDown(outside, { button: 0, pointerType: "mouse" });
        fireEvent.pointerUp(outside, { button: 0, pointerType: "mouse" });
        flush();
      }
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      expect(onSelect).not.toHaveBeenCalled();
    });
  });

  it("a deleted row does not become the current one", async () => {
    const { current, more, nav, setEntries } = mount();
    await openMenu(() => more("b.md"));
    setEntries(LIST.filter((e) => e.path !== "b.md"));
    flush();
    await waitFor(() => expect(document.activeElement).toBe(nav));
    expect(current()).toBe("a.md");
    press("ArrowDown");
    expect(current()).toBe("c.md");
  });
});

describe("FileTree when a workspace closes (MRK-201)", () => {
  let restore = () => {};
  beforeEach(() => {
    const layout = mockVisibleOffsetParent();
    const popups = keepPopupsInPlace();
    restore = () => {
      popups();
      layout();
    };
  });
  afterEach(() => {
    cleanup();
    restore();
  });

  /** Two workspaces, with a file of the first one open. The host closes one
   *  when the test says, as the app does after it asks about unsaved text. */
  function two() {
    const [roots, setRoots] = createSignal([
      makeRoot("r1", "one", [file("a.md"), file("b.md"), file("c.md")]),
      makeRoot("r2", "two", [file("other.md")]),
    ]);
    const onCloseRoot = vi.fn();
    const onToggleRootCollapsed = vi.fn();
    const view = render(() => (
      <AppProvider state={makeAppStub()}>
        <FileTree
          roots={roots()}
          selectedPath="b.md"
          selectedRootId="r1"
          onSelect={() => {}}
          onCloseRoot={onCloseRoot}
          onToggleRootCollapsed={onToggleRootCollapsed}
        />
      </AppProvider>
    ));
    flush();
    return {
      onCloseRoot,
      onToggleRootCollapsed,
      row: (path: string) => view.container.querySelector<HTMLElement>(`.tree-item[data-path="${path}"]`)!,
      nav: view.container.querySelector("nav") as HTMLElement,
      current: () => view.container.querySelector<HTMLElement>(".tree-item.focused")?.dataset.path,
      closeSecond() {
        setRoots((all) => all.filter((r) => r.id !== "r2"));
        flush();
      },
    };
  }
  async function openMenu() {
    const button = screen.getAllByRole("button", { name: "Workspace actions" })[1]!;
    button.focus();
    fireEvent.click(button, { detail: 0 });
    flush();
    await screen.findByRole("menu");
    return screen.getByRole("menuitem", { name: /^Close/ });
  }
  function goesOn(tree: ReturnType<typeof two>) {
    expect(tree.current()).toBe("b.md");
    expect(document.activeElement).toBe(tree.nav);
    fireEvent.keyDown(tree.nav, { key: "ArrowDown" });
    flush();
    expect(tree.current()).toBe("c.md");
  }

  it.each(["mouse", "keyboard"])("Close in its menu keeps the open file marked, before and after it closes: %s", async (how) => {
    const tree = two();
    const close = await openMenu();
    close.focus();
    if (how === "mouse") fireEvent.click(close, { detail: 1 });
    else fireEvent.keyDown(close, { key: "Enter" });
    flush();
    expect(tree.onCloseRoot.mock.calls).toEqual([["r2"]]);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    flush();
    expect(document.activeElement).toBe(tree.nav);
    expect(tree.current()).toBe("b.md");
    tree.closeSecond();
    expect(screen.queryByText("two")).toBeNull();
    goesOn(tree);
  });

  it("a workspace that closes with its menu open leaves the open file marked", async () => {
    const tree = two();
    (await openMenu()).focus();
    tree.closeSecond();
    await waitFor(() => expect(document.activeElement).toBe(tree.nav));
    goesOn(tree);
  });

  it("a workspace that closes with the current row in it gives the mark back to the open file", () => {
    const tree = two();
    tree.nav.focus();
    fireEvent.keyDown(tree.nav, { key: "End" });
    flush();
    expect(tree.current()).toBe("other.md");
    tree.closeSecond();
    goesOn(tree);
  });

  it("a click or a double click in the menu does not fold the workspace, which is the current row since the menu opened", async () => {
    const tree = two();
    const close = await openMenu();
    const header = screen.getByText("two").closest(".workspace-root-header")!;
    expect(tree.nav.contains(close)).toBe(true);
    expect(header.contains(close)).toBe(false);
    // The edge of the menu, where no command is.
    fireEvent.click(screen.getByRole("menu"), { detail: 1 });
    fireEvent.dblClick(close);
    flush();
    expect(document.querySelector(".workspace-root-active")).toBe(header);
    expect(tree.onToggleRootCollapsed).not.toHaveBeenCalled();
    fireEvent.dblClick(screen.getByText("two"));
    expect(tree.onToggleRootCollapsed.mock.calls).toEqual([["r2"]]);
  });

  it("after a close that the person cancelled, the menu makes the workspace current again", async () => {
    const tree = two();
    const close = await openMenu();
    close.focus();
    fireEvent.click(close, { detail: 1 });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    flush();
    expect(document.querySelector(".workspace-root-active")).toBeNull();
    // The workspace is still there: "Cancel" was the answer.
    (await openMenu()).focus();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(tree.nav));
    flush();
    expect(document.querySelector(".workspace-root-active")?.textContent).toContain("two");
  });

  it("with no file open, nothing is pasted into a workspace that closed while current", () => {
    const [clip, setClip] = createSignal<unknown>({ entry: file("a.md"), rootId: "r1", mode: "copy" });
    const onCopy = vi.fn();
    const [roots, setRoots] = createSignal([
      makeRoot("r1", "one", [file("a.md")]),
      makeRoot("r2", "two", [file("other.md")]),
    ]);
    const stub = { ...makeAppStub(), moveClipboard: clip, setMoveClipboard: setClip } as unknown as AppState;
    const view = render(() => (
      <AppProvider state={stub}>
        <FileTree roots={roots()} selectedPath={null} selectedRootId={null} onSelect={() => {}} onCopy={onCopy} />
      </AppProvider>
    ));
    const nav = view.container.querySelector("nav") as HTMLElement;
    const paste = () => {
      fireEvent.keyDown(nav, { key: "v", ctrlKey: true });
      flush();
    };
    fireEvent.click(screen.getByText("two"));
    flush();
    setRoots((all) => all.filter((r) => r.id !== "r2"));
    flush();
    paste();
    expect(onCopy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("one"));
    flush();
    paste();
    expect(onCopy.mock.calls.map((call) => call[3])).toEqual(["r1"]);
  });
});

// MRK-391: a drag-only refusal must not mark the row's descendants
// `aria-disabled="true"`. The Accessibility plugin writes that from the
// entity's `disabled` flag, so the adapter gates the sensors instead.
describe("FileTree drag-disabled aria", () => {
  // The plugin writes the attribute through a scheduled task, so a
  // test waits for that task before it reads the attribute. On the old
  // code the attribute becomes "true" and this times out.
  async function expectAriaFalse(el: HTMLElement) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    await waitFor(() => expect(el.getAttribute("aria-disabled")).toBe("false"), { timeout: 2000 });
  }

  it("one folder open: the Workspace actions button is not told disabled", async () => {
    const { container } = render(() => (
      <AppProvider state={makeAppStub()}>
        <FileTree roots={SINGLE_ROOT} selectedPath={null} selectedRootId={null} onSelect={() => {}} />
      </AppProvider>
    ));
    const header = container.querySelector<HTMLElement>(".workspace-root-header")!;
    const button = container.querySelector<HTMLElement>('[aria-label="Workspace actions"]')!;
    expect(button).toBeTruthy();
    await expectAriaFalse(header);
    expect(header.getAttribute("aria-disabled")).not.toBe("true");
    expect(button.closest('[aria-disabled="true"]')).toBeNull();
  });

  it("while a row is renamed, the name field is not told disabled", async () => {
    let disposeState: () => void = () => {};
    const state = createRoot((dispose) => {
      disposeState = dispose;
      return createAppState({ getStoredTheme: () => "light", applyTheme: () => {} } as never);
    });
    try {
      const { container } = render(() => (
        <AppProvider state={state}>
          <FileTree
            roots={[makeRoot("r1", "vault", [file("README.md")])]}
            selectedPath={null}
            selectedRootId={null}
            onSelect={() => {}}
            onMove={() => {}}
          />
        </AppProvider>
      ));
      flush();
      state.setEditingPath({ path: "README.md", rootId: "r1" });
      flush();
      const row = container.querySelector<HTMLElement>('.tree-item[data-root-id="r1"][data-path="README.md"]')!;
      const nameField = row.querySelector<HTMLElement>('.tree-name[contenteditable]:not([contenteditable="false"])');
      expect(nameField).toBeTruthy();
      await expectAriaFalse(row);
      expect(row.getAttribute("aria-disabled")).not.toBe("true");
      expect(nameField!.closest('[aria-disabled="true"]')).toBeNull();
    } finally {
      disposeState();
    }
  });
});

describe("FileTree light rows (MRK-272)", () => {
  // Here no row is ever near the screen: the `IntersectionObserver` of happy-dom tells
  // nothing. That is the row that "Expand All" makes.
  function manyFiles(n: number): WorkspaceRoot[] {
    const files: FSEntry[] = [];
    for (let i = 0; i < n; i++) files.push(file(`f${i}.md`, `big/f${i}.md`));
    return [makeRoot("r1", "vault", [dir("big", files, "big"), file("README.md")])];
  }

  function mountMany(n: number, extra: Record<string, unknown> = {}) {
    const expansion = createFileTreeExpansion();
    const view = render(() => (
      <AppProvider state={makeAppStub()}>
        <FileTree
          roots={manyFiles(n)}
          expansion={expansion}
          selectedPath={null}
          selectedRootId={null}
          onSelect={() => {}}
          onMove={vi.fn()}
          onCopy={vi.fn()}
          onDelete={vi.fn(async () => {})}
          onRename={async () => {}}
          onCreate={() => {}}
          {...extra}
        />
      </AppProvider>
    ));
    const row = (path: string) => view.container.querySelector<HTMLElement>(`.tree-item[data-path="${path}"]`);
    return { ...view, expansion, row };
  }

  it("expands a folder of many files with every row present, named and with an icon", () => {
    const tree = mountMany(200);
    tree.expansion.expandPaths("r1", ["big"]);
    flush();
    expect(tree.container.querySelectorAll(".tree-item")).toHaveLength(202);
    for (const el of Array.from(tree.container.querySelectorAll<HTMLElement>(".tree-item"))) {
      expect(el.querySelector(".tree-icon svg")).not.toBeNull();
      expect(el.querySelector(".tree-name")?.textContent).toBeTruthy();
      expect(el.title).toBe(el.dataset.path);
    }
    expect(tree.row("big/f199.md")).not.toBeNull();
  });

  it("opens the menu of a light row by the right button and by its ⋮ button", async () => {
    const tree = mountMany(20);
    tree.expansion.expandPaths("r1", ["big"]);
    flush();
    fireEvent.contextMenu(tree.row("big/f3.md")!);
    flush();
    await screen.findByRole("menu");
    expect(screen.getAllByRole("menuitem").length).toBeGreaterThan(0);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    flush();
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    fireEvent.click(tree.row("big/f4.md")!.querySelector<HTMLElement>(".tree-item-more")!);
    flush();
    await screen.findByRole("menu");
    expect(screen.getAllByRole("menuitem").length).toBeGreaterThan(0);
  });

  it("answers to the keyboard on a light row: F2 renames, Ctrl+C and Ctrl+X mark the clipboard, Delete trashes", () => {
    const [editingPath, setEditingPath] = createSignal<QualifiedPath | null>(null);
    const [creatingAt, setCreatingAt] = createSignal<null>(null);
    const [moveClipboard, setMoveClipboard] = createSignal<null>(null);
    const app = {
      editingPath, setEditingPath, creatingAt, setCreatingAt, moveClipboard, setMoveClipboard,
      selectedFile: () => null, setSelectedFile: vi.fn(), isDirty: () => false, isPathDirty: () => false,
    } as unknown as AppState;
    const onRename = vi.fn(async () => {});
    const onDelete = vi.fn(async () => {});
    const view = render(() => (
      <AppProvider state={app}>
        <FileTree
          roots={manyFiles(10)}
          selectedPath={null}
          selectedRootId={null}
          onSelect={() => {}}
          onRename={onRename}
          onDelete={onDelete}
          onMove={() => {}}
          onCopy={() => {}}
        />
      </AppProvider>
    ));
    flush();
    const nav = view.container.querySelector<HTMLElement>("nav.file-tree")!;
    // Open the folder, then move from it to its first file.
    const row = view.container.querySelector<HTMLElement>('.tree-item[data-path="big"]')!;
    fireEvent.click(row.querySelector<HTMLElement>(".tree-chevron")!);
    flush();
    nav.focus();
    // MRK-418: the first ArrowDown marks the workspace's header.
    for (const _ of ["", "big", "big/f0.md"]) {
      fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
      flush();
    }
    expect(view.container.querySelector<HTMLElement>(".tree-item.focused")?.dataset.path).toBe("big/f0.md");
    fireEvent.keyDown(document.activeElement!, { key: "F2" });
    flush();
    expect(app.editingPath()).toMatchObject({ path: "big/f0.md" });
    app.setEditingPath(null);
    flush();
    fireEvent.keyDown(document.activeElement!, { key: "c", ctrlKey: true });
    flush();
    expect(app.moveClipboard()).toMatchObject({ mode: "copy", entry: { path: "big/f0.md" } });
    app.setMoveClipboard(null);
    fireEvent.keyDown(document.activeElement!, { key: "x", ctrlKey: true });
    flush();
    expect(app.moveClipboard()).toMatchObject({ mode: "cut", entry: { path: "big/f0.md" } });
    app.setMoveClipboard(null);
    fireEvent.keyDown(document.activeElement!, { key: "Delete" });
    flush();
    expect(onDelete).toHaveBeenCalledWith(expect.objectContaining({ path: "big/f0.md" }), "r1");
  });

  it("starts a drag from a light row on the first press", async () => {
    // happy-dom has no getAnimations; the drag feedback asks for it.
    (document as unknown as Record<string, unknown>).getAnimations = () => [];
    const tree = mountMany(10);
    tree.expansion.expandPaths("r1", ["big"]);
    flush();
    const pointer = { pointerId: 1, pointerType: "mouse", isPrimary: true, button: 0, clientX: 20, clientY: 20 };
    fireEvent.pointerDown(tree.row("big/f0.md")!, { ...pointer, buttons: 1 });
    await new Promise((resolve) => setTimeout(resolve, 260));
    fireEvent.pointerMove(document, { ...pointer, buttons: 1, clientY: 28 });
    await waitFor(() => expect(tree.container.querySelector(".workspace-root-overlay")?.textContent).toBe("f0.md"));
    fireEvent.pointerUp(document, { ...pointer, buttons: 0, clientY: 28 });
    await new Promise((resolve) => setTimeout(resolve, 60));
  });

  // The time to open a folder is mostly the one of the drag of its rows. The time itself
  // is measured in the app: `expand-all.e2e.ts`.
  it("only the row that the person presses gets its drag, and stays the same element", async () => {
    const tree = mountMany(200);
    tree.expansion.expandPaths("r1", ["big"]);
    flush();
    const withDrag = () => Array.from(tree.container.querySelectorAll<HTMLElement>(".tree-item[aria-roledescription]"), (row) => row.dataset.path);
    expect(withDrag()).toEqual([]);
    const row = tree.row("big/f7.md")!;
    fireEvent.pointerDown(row, { pointerId: 1, pointerType: "mouse", isPrimary: true, button: 0, buttons: 1 });
    fireEvent.pointerUp(row, { pointerId: 1, pointerType: "mouse", isPrimary: true, button: 0 });
    await waitFor(() => expect(withDrag()).toEqual(["big/f7.md"]));
    expect(tree.row("big/f7.md")).toBe(row);
  });

  it("a row that takes the open menu of another one has it as its own", async () => {
    const tree = mountMany(20);
    tree.expansion.expandPaths("r1", ["big"]);
    flush();
    const isOpenOn = (path: string) => tree.row(path)!.querySelector(".tree-item-more")!.getAttribute("aria-expanded");
    fireEvent.contextMenu(tree.row("big/f3.md")!);
    flush();
    await screen.findByRole("menu");
    expect([isOpenOn("big/f3.md"), isOpenOn("big/f4.md")]).toEqual(["true", "false"]);
    // With no press before it: the menu does not close in between.
    fireEvent.contextMenu(tree.row("big/f4.md")!);
    flush();
    await waitFor(() => expect([isOpenOn("big/f3.md"), isOpenOn("big/f4.md")]).toEqual(["false", "true"]));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    flush();
    await waitFor(() => expect(isOpenOn("big/f4.md")).toBe("false"));
  });

  it("after the menu of a row that is gone, the focus is in the tree of that row, not in another one", async () => {
    onTestFinished(mockVisibleOffsetParent());
    onTestFinished(keepPopupsInPlace());
    const [files, setFiles] = createSignal(manyFiles(3));
    const first = mountMany(3);
    const second = render(() => (
      <AppProvider state={makeAppStub()}>
        <FileTree roots={files()} selectedPath={null} selectedRootId={null} onSelect={() => {}} onDelete={async () => {}} onMove={vi.fn()} />
      </AppProvider>
    ));
    flush();
    fireEvent.contextMenu(second.container.querySelector<HTMLElement>('.tree-item[data-path="README.md"]')!);
    flush();
    await screen.findByRole("menu");
    // As in the app, where the open menu has the keyboard.
    screen.getAllByRole("menuitem")[0]!.focus();
    setFiles([makeRoot("r1", "vault", [dir("big", [], "big")])]);
    flush();
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(second.container.contains(document.activeElement)).toBe(true));
    expect(first.container.contains(document.activeElement)).toBe(false);
  });

  it("with no IntersectionObserver, each row has its drag from the start", async () => {
    vi.stubGlobal("IntersectionObserver", undefined);
    try {
      const tree = mountMany(5);
      tree.expansion.expandPaths("r1", ["big"]);
      flush();
      await waitFor(() => expect(tree.container.querySelectorAll(".tree-item[aria-roledescription]")).toHaveLength(7));
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("FileTree paste refused puts the cut back (MRK-413)", () => {
  let restore = () => {};
  beforeEach(() => {
    const layout = mockVisibleOffsetParent();
    const popups = keepPopupsInPlace();
    restore = () => {
      popups();
      layout();
    };
  });
  afterEach(() => {
    cleanup();
    restore();
  });

  const LIST = [
    file("a.md"),
    file("b.md"),
    dir("notes", [file("n.md", "notes/n.md")]),
    dir("dest", [file("d.md", "dest/d.md")]),
  ];
  // Two roots: the keyboard route to a root pastes there, and the rule of
  // the root's own top is seen against another open folder too.
  const ROOTS = [makeRoot("r1", "vault", LIST), makeRoot("r2", "second", [dir("other", [])])];

  function mount(onMove: (entry: FSEntry, dir: string, rootId: string, targetRootId?: string) => Promise<void>) {
    const [moveClipboard, setMoveClipboard] = createSignal<MoveClipboard | null>(null);
    const gone = new Set<string>();
    const stub = {
      findEntryByPath: (path: string, rootId: string) =>
        gone.has(path) ? null : findEntryInTree(ROOTS.find((root) => root.id === rootId)?.entries ?? [], path),
      editingPath: () => null,
      setEditingPath: () => {},
      creatingAt: () => null,
      setCreatingAt: () => {},
      folderToShow: () => null,
      setFolderToShow: () => {},
      moveClipboard,
      setMoveClipboard,
      selectedFile: () => null,
      setSelectedFile: () => {},
      isDirty: () => false,
    } as unknown as AppState;
    const move = vi.fn(onMove);
    const onCopy = vi.fn(async () => {});
    const view = render(() => (
      <AppProvider state={stub}>
        <FileTree
          roots={ROOTS}
          selectedPath="a.md"
          selectedRootId="r1"
          showAllFiles
          onSelect={() => {}}
          onCopy={onCopy}
          onMove={move}
        />
      </AppProvider>
    ));
    flush();
    const row = (path: string) => view.container.querySelector<HTMLElement>(`.tree-item[data-path="${path}"]`)!;
    return {
      move,
      onCopy,
      row,
      /** The entries that left the tree while the disk worked. */
      gone,
      moveClipboard,
      cutPending: (path: string) => !!row(path) && row(path).classList.contains("cut-pending"),
      nav: view.container.querySelector("nav") as HTMLElement,
      more: (path: string) => row(path).querySelector<HTMLElement>(".tree-item-more")!,
      /** A person's click on a folder row: it marks the folder, so Ctrl+V lands in it. */
      mark(path: string) {
        row(path).focus();
        fireEvent.click(row(path));
        flush();
      },
      header(index: number) {
        return view.container.querySelectorAll<HTMLElement>(".workspace-root-header")[index]!;
      },
    };
  }

  const press = (key: string, init: KeyboardEventInit = {}) => {
    fireEvent.keyDown(document.activeElement!, { key, ...init });
    flush();
  };
  async function openMenu(find: () => HTMLElement): Promise<void> {
    const button = find();
    button.focus();
    fireEvent.click(button, { detail: 0 });
    flush();
    await screen.findByRole("menu");
  }
  const item = (name: string) => screen.getByRole("menuitem", { name: new RegExp(`^${name}(?! Path)\\b`, "i") });
  const choose = {
    mouse(name: string) {
      const target = item(name);
      target.focus();
      fireEvent.pointerDown(target, { button: 0, pointerType: "mouse" });
      fireEvent.pointerUp(target, { button: 0, pointerType: "mouse" });
      fireEvent.click(target, { detail: 1 });
      flush();
    },
  };
  const refused = async () => {
    throw new Error("the disk said no");
  };

  it("a Paste the menu of a row refuses puts the entry back, marked, and Paste works in another folder", async () => {
    const t = mount(refused);
    await openMenu(() => t.more("a.md"));
    choose.mouse("Cut");
    await waitFor(() => expect(document.activeElement).toBe(t.nav));
    expect(t.cutPending("a.md")).toBe(true);
    await openMenu(() => t.more("notes"));
    choose.mouse("Paste");
    expect(t.move).toHaveBeenCalledTimes(1);
    expect(t.move.mock.calls[0]!.slice(1)).toEqual(["notes", "r1", "r1"]);
    // The refusal does not swallow the Cut: the row is marked again.
    await waitFor(() => expect(t.cutPending("a.md")).toBe(true));
    // And "Paste" is offered and works in another folder.
    await openMenu(() => t.more("dest"));
    choose.mouse("Paste");
    expect(t.move).toHaveBeenCalledTimes(2);
    expect(t.move.mock.calls[1]!.slice(1)).toEqual(["dest", "r1", "r1"]);
  });

  it("a Paste the menu of the workspace refuses puts the entry back, marked, and Paste stays offered there", async () => {
    const t = mount(refused);
    await openMenu(() => t.more("b.md"));
    choose.mouse("Cut");
    await waitFor(() => expect(document.activeElement).toBe(t.nav));
    const workspaceMenu = () => t.header(1).querySelector<HTMLElement>("button.workspace-root-btn")!;
    await openMenu(workspaceMenu);
    choose.mouse("Paste");
    expect(t.move).toHaveBeenCalledTimes(1);
    expect(t.move.mock.calls[0]!.slice(1)).toEqual(["", "r1", "r2"]);
    await waitFor(() => expect(t.cutPending("b.md")).toBe(true));
    await openMenu(workspaceMenu);
    expect(item("Paste")).not.toBeNull();
    choose.mouse("Paste");
    expect(t.move).toHaveBeenCalledTimes(2);
  });

  it("a Ctrl+V on a row that is refused leaves the row marked and the next folder takes the paste", async () => {
    const t = mount(refused);
    await openMenu(() => t.more("b.md"));
    choose.mouse("Cut");
    await waitFor(() => expect(document.activeElement).toBe(t.nav));
    t.mark("notes");
    press("v", { ctrlKey: true });
    expect(t.move).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(t.cutPending("b.md")).toBe(true));
    t.mark("dest");
    press("v", { ctrlKey: true });
    expect(t.move).toHaveBeenCalledTimes(2);
    expect(t.move.mock.calls[1]!.slice(1)).toEqual(["dest", "r1", "r1"]);
  });

  it("a Ctrl+V on the workspace root that is refused puts the entry back and pastes again there", async () => {
    const t = mount(refused);
    await openMenu(() => t.more("a.md"));
    choose.mouse("Cut");
    await waitFor(() => expect(document.activeElement).toBe(t.nav));
    fireEvent.click(t.header(1));
    flush();
    press("v", { ctrlKey: true });
    expect(t.move).toHaveBeenCalledTimes(1);
    expect(t.move.mock.calls[0]!.slice(1)).toEqual(["", "r1", "r2"]);
    await waitFor(() => expect(t.cutPending("a.md")).toBe(true));
    press("v", { ctrlKey: true });
    expect(t.move).toHaveBeenCalledTimes(2);
    expect(t.move).toHaveBeenLastCalledWith(expect.objectContaining({ path: "a.md" }), "", "r1", "r2");
  });

  it("the keyboard follows the rule of the menu: a Cut at the root's own top is no target for that root", async () => {
    const t = mount(refused);
    await openMenu(() => t.more("a.md"));
    choose.mouse("Cut");
    await waitFor(() => expect(document.activeElement).toBe(t.nav));
    fireEvent.click(t.header(0));
    flush();
    press("v", { ctrlKey: true });
    expect(t.move).not.toHaveBeenCalled();
    expect(t.moveClipboard()).not.toBeNull();
    expect(t.cutPending("a.md")).toBe(true);
  });

  it("Ctrl+V on the row of the cut folder itself starts nothing and keeps the Cut", async () => {
    const t = mount(async () => {});
    await openMenu(() => t.more("notes"));
    choose.mouse("Cut");
    await waitFor(() => expect(document.activeElement).toBe(t.nav));
    press("v", { ctrlKey: true });
    expect(t.move).not.toHaveBeenCalled();
    expect(t.moveClipboard()?.entry.path).toBe("notes");
  });

  it("the clipboard is empty while the move runs, a second Ctrl+V starts nothing, and a move that worked leaves it empty", async () => {
    let finish!: () => void;
    const t = mount(() => new Promise<void>((resolve) => {
      finish = resolve;
    }));
    await openMenu(() => t.more("b.md"));
    choose.mouse("Cut");
    await waitFor(() => expect(document.activeElement).toBe(t.nav));
    t.mark("notes");
    press("v", { ctrlKey: true });
    expect(t.move).toHaveBeenCalledTimes(1);
    expect(t.moveClipboard()).toBeNull();
    expect(t.cutPending("b.md")).toBe(false);
    press("v", { ctrlKey: true });
    expect(t.move).toHaveBeenCalledTimes(1);
    finish();
    // The end of the move lands in a microtask: read the clipboard after it.
    await new Promise((resolve) => setTimeout(resolve, 60));
    flush();
    expect(t.moveClipboard()).toBeNull();
    expect(t.cutPending("b.md")).toBe(false);
  });

  it("a refused entry of a folder that is closed in the tree goes back too, as a cut stays when its folder closes", async () => {
    const t = mount(refused);
    fireEvent.click(t.row("notes").querySelector(".tree-chevron")!);
    flush();
    await openMenu(() => t.more("notes/n.md"));
    choose.mouse("Cut");
    await waitFor(() => expect(document.activeElement).toBe(t.nav));
    fireEvent.click(t.row("notes").querySelector(".tree-chevron")!);
    flush();
    expect(t.row("notes/n.md")).toBeNull();
    expect(t.moveClipboard()?.entry.path).toBe("notes/n.md");
    t.mark("dest");
    press("v", { ctrlKey: true });
    expect(t.move).toHaveBeenCalledTimes(1);
    expect(t.moveClipboard()).toBeNull();
    await waitFor(() => expect(t.moveClipboard()?.entry.path).toBe("notes/n.md"));
  });

  it("an entry that left the tree while the move ran does not come back to the clipboard", async () => {
    let fail!: (error: unknown) => void;
    const t = mount(() => new Promise<void>((_resolve, reject) => {
      fail = reject;
    }));
    await openMenu(() => t.more("b.md"));
    choose.mouse("Cut");
    await waitFor(() => expect(document.activeElement).toBe(t.nav));
    t.mark("notes");
    press("v", { ctrlKey: true });
    expect(t.move).toHaveBeenCalledTimes(1);
    t.gone.add("b.md");
    fail(new Error("no such file"));
    await new Promise((resolve) => setTimeout(resolve, 60));
    flush();
    expect(t.moveClipboard()).toBeNull();
  });

  it("a newer Cut or Copy made while the move ran stays on the clipboard: the refused one does not take its place", async () => {
    let fail!: (error: unknown) => void;
    const t = mount(() => new Promise<void>((_resolve, reject) => {
      fail = reject;
    }));
    await openMenu(() => t.more("a.md"));
    choose.mouse("Cut");
    await waitFor(() => expect(document.activeElement).toBe(t.nav));
    t.mark("notes");
    press("v", { ctrlKey: true });
    expect(t.move).toHaveBeenCalledTimes(1);
    // The person cuts another file while the disk still works.
    await openMenu(() => t.more("b.md"));
    choose.mouse("Cut");
    await waitFor(() => expect(document.activeElement).toBe(t.nav));
    fail(new Error("the disk said no"));
    // The rejection lands in a microtask: give it and Solid's update their
    // turn before reading the clipboard, so the assertion sees the truth.
    await new Promise((resolve) => setTimeout(resolve, 60));
    flush();
    expect(t.moveClipboard()?.entry.path).toBe("b.md");
    expect(t.cutPending("b.md")).toBe(true);
    expect(t.cutPending("a.md")).toBe(false);
  });

  it("a refused paste leaves the focus of the tree where it was", async () => {
    const t = mount(refused);
    await openMenu(() => t.more("a.md"));
    choose.mouse("Cut");
    await waitFor(() => expect(document.activeElement).toBe(t.nav));
    t.mark("notes");
    press("v", { ctrlKey: true });
    await waitFor(() => expect(t.cutPending("a.md")).toBe(true));
    expect(t.nav.contains(document.activeElement)).toBe(true);
  });
});

describe("FileTree dragged folder is no target for its subtree (MRK-398)", () => {
  const ROW = 20;
  /** The lines of the tree from top to bottom, ROW px each. The rows of the
   *  second root are keyed with its name, so the folder that both roots show
   *  under the same relative path gets its own line. */
  const LINES = ["vault", "docs", "docs/in.md", "docs/sub", "docs-old", "second", "second/docs"];
  let restore: (() => void)[] = [];

  beforeEach(() => {
    const animations = Object.getOwnPropertyDescriptor(document, "getAnimations");
    Object.defineProperty(document, "getAnimations", { configurable: true, value: () => [] });
    const box = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const line = LINES.indexOf(rowLine(this));
      if (line >= 0) return new DOMRect(0, line * ROW, 200, ROW);
      // The dragged label follows the operation, as its CSS makes it do.
      const moved = this instanceof HTMLElement && this.style.getPropertyValue("--dnd-translate");
      return moved ? new DOMRect(0, parseFloat(moved.split(" ")[1] ?? "0"), 200, ROW) : new DOMRect(0, 0, 200, 600);
    });
    // Every row is on the screen. The one of happy-dom never tells anything.
    const Silent = globalThis.IntersectionObserver;
    vi.stubGlobal("IntersectionObserver", class extends Silent {
      constructor(private readonly tell: IntersectionObserverCallback, options?: IntersectionObserverInit) { super(tell, options); }
      override observe(row: Element) {
        if (row.matches(".tree-item-wrapper")) this.tell([{ isIntersecting: true, target: row } as IntersectionObserverEntry], this);
      }
    });
    restore = [
      () => vi.unstubAllGlobals(),
      mockVisibleOffsetParent(),
      () => box.mockRestore(),
      () => {
        if (animations) Object.defineProperty(document, "getAnimations", animations);
        else Reflect.deleteProperty(document, "getAnimations");
      },
    ];
  });
  afterEach(() => {
    cleanup();
    for (const undo of restore) undo();
  });

  const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

  function rowLine(el: Element): string {
    const row = el.closest<HTMLElement>(".tree-item");
    if (row) return (row.dataset.rootId === "r2" ? "second/" : "") + (row.dataset.path ?? "");
    return el.closest(".workspace-root-header")?.querySelector(".workspace-root-name")?.textContent ?? "";
  }

  function mountDrag() {
    const entries = [
      dir("docs", [file("in.md", "docs/in.md"), dir("sub", [], "docs/sub")], "docs"),
      dir("docs-old", []),
    ];
    const onMove = vi.fn();
    const expansion = createFileTreeExpansion();
    expansion.expandPaths("r1", ["docs"]);
    const view = render(() => (
      <AppProvider state={makeAppStub()}>
        <FileTree
          roots={[makeRoot("r1", "vault", entries), makeRoot("r2", "second", [dir("docs", [])])]}
          expansion={expansion}
          showAllDirs
          selectedPath={null}
          selectedRootId={null}
          onSelect={() => {}}
          onMove={onMove}
        />
      </AppProvider>
    ));
    const pointer = { pointerId: 1, pointerType: "mouse" as const, isPrimary: true, button: 0, clientX: 20 };
    const row = (path: string, root = "r1") =>
      view.container.querySelector<HTMLElement>(`.tree-item[data-path="${path}"][data-root-id="${root}"]`)!;
    const center = (line: string) => ROW * LINES.indexOf(line) + ROW / 2;
    const overlay = () => view.container.querySelector(".workspace-root-overlay")?.textContent ?? null;
    /** The wrapper that shows the dashed mark of a target, as `rootId:path`,
     *  or null while nothing is a target. */
    const marked = () => {
      const el = view.container.querySelector<HTMLElement>(".tree-item-wrapper.drop-into")
        ?.querySelector<HTMLElement>(".tree-item");
      return el ? `${el.dataset.rootId}:${el.dataset.path}` : null;
    };
    /** Press a row, wait for the drag to pick it up, and stop the pointer on
     *  a line: the mark is read there, while hovering, before any drop. */
    async function dragTo(from: string, hoverLine: string, fromLine = from, fromRoot = "r1") {
      fireEvent.pointerDown(row(from, fromRoot), { ...pointer, buttons: 1, clientY: center(fromLine) });
      await new Promise((resolve) => setTimeout(resolve, 260));
      fireEvent.pointerMove(document, { ...pointer, buttons: 1, clientY: center(fromLine) - 8 });
      await waitFor(() => expect(overlay()).toBe(from.split("/").pop()));
      fireEvent.pointerMove(document, { ...pointer, buttons: 1, clientY: center(hoverLine) });
      await settle();
    }
    function drop(line: string) {
      fireEvent.pointerUp(document, { ...pointer, buttons: 0, clientY: center(line) });
    }
    return { onMove, container: view.container, row, overlay, marked, dragTo, drop };
  }

  it("the folder dragged over itself shows no mark of a target", async () => {
    const t = mountDrag();
    await t.dragTo("docs", "docs");
    expect(t.marked()).toBeNull();
    t.drop("docs");
    await settle();
  });

  it("the folder dragged over a folder inside it shows no mark of a target, at any depth", async () => {
    const t = mountDrag();
    await t.dragTo("docs", "docs/sub");
    expect(t.marked()).toBeNull();
    t.drop("docs/sub");
    await settle();
  });

  it("a folder with a name that starts like the dragged one is a target", async () => {
    const t = mountDrag();
    await t.dragTo("docs", "docs-old");
    expect(t.marked()).toBe("r1:docs-old");
    t.drop("docs-old");
    await settle();
  });

  it("the same relative path in another open folder is a target too", async () => {
    const t = mountDrag();
    await t.dragTo("docs", "second/docs");
    expect(t.marked()).toBe("r2:docs");
    t.drop("second/docs");
    await settle();
  });

  it("a folder dragged over the folder that already holds it stays as today: marked", async () => {
    const t = mountDrag();
    await t.dragTo("docs/sub", "docs/in.md");
    expect(t.marked()).toBe("r1:docs");
    t.drop("docs/in.md");
    await settle();
  });

  it("a file dragged over its own folder stays as today: marked, and the drop is dispatched", async () => {
    const t = mountDrag();
    await t.dragTo("docs/in.md", "docs", "docs/in.md");
    expect(t.marked()).toBe("r1:docs");
    t.drop("docs");
    await settle();
    expect(t.onMove).toHaveBeenCalledTimes(1);
    expect(t.onMove.mock.calls[0]!.slice(1)).toEqual(["docs", "r1", "r1"]);
  });
});

describe("the empty tree says why the filter shows nothing (MRK-415)", () => {
  afterEach(cleanup);

  function renderFilter(roots: WorkspaceRoot[], props: Record<string, unknown> = {}) {
    const view = render(() => (
      <AppProvider state={makeAppStub()}>
        <FileTree roots={roots} selectedPath={null} selectedRootId={null} onSelect={() => {}} {...props} />
      </AppProvider>
    ));
    const input = view.container.querySelector(".file-tree-search") as HTMLInputElement;
    return {
      container: view.container,
      empty: () => view.container.querySelector<HTMLElement>(".file-tree-empty")?.textContent ?? null,
      type: (value: string) => {
        fireEvent.input(input, { target: { value } });
        flush();
      },
    };
  }

  it("a filter that matches nothing says the filter is the one that found nothing", () => {
    const t = renderFilter([makeRoot("r1", "vault", [file("README.md")])], { showAllFiles: true });
    t.type("zzz");
    expect(t.empty()).toBe("No file matches the filter");
  });

  it("a filter whose matches the tree options hide says the options are the reason", () => {
    // The `.png` matches the text but "Show All Files" is off, and "Show All
    // Folders" hides the only folder that leads to it: nothing shows, yet
    // files do match — the options are what hides them.
    const t = renderFilter([
      makeRoot("r1", "vault", [dir("media", [file("sample.png", "media/sample.png")], "media")]),
    ]);
    t.type("sample.png");
    expect(t.empty()).toBe("The files that match are hidden by the tree options");
  });

  it("with no text in the filter, the empty tree says the text of today", () => {
    const t = renderFilter([makeRoot("r1", "empty", [])]);
    expect(t.empty()).toBe("No supported files found");
    t.type("md");
    t.type("");
    expect(t.empty()).toBe("No supported files found");
  });

  it("the text stays in the one place it is read from: no new live region", () => {
    const t = renderFilter([makeRoot("r1", "vault", [file("README.md")])], { showAllFiles: true });
    t.type("zzz");
    expect(t.container.querySelectorAll(".file-tree-empty")).toHaveLength(1);
    expect(t.empty()).toBe("No file matches the filter");
  });
});

// === The tree of the brief tree-rest (MRK-418, MRK-122, MRK-83, MRK-118, MRK-144) ===
// Each test below goes through the mounted component; the oracles are the
// sentences of the brief, not the code.

/** The rows of a tree, mounted standalone (per-instance stores). */
function mountBriefTree(
  roots: WorkspaceRoot[] | (() => WorkspaceRoot[]),
  props: Record<string, unknown> = {},
) {
  const view = render(() => (
    <AppProvider state={makeAppStub()}>
      <FileTree
        roots={typeof roots === "function" ? roots() : roots}
        selectedPath={null}
        selectedRootId={null}
        onSelect={() => {}}
        {...props}
      />
    </AppProvider>
  ));
  return {
    ...view,
    input: () => view.container.querySelector(".file-tree-search") as HTMLInputElement,
    header: (rootId: string) =>
      view.container.querySelector<HTMLElement>(`.workspace-root-header[data-root-id="${rootId}"]`),
    empty: () => view.container.querySelector<HTMLElement>(".file-tree-empty"),
    type: (value: string) => {
      fireEvent.input(view.container.querySelector(".file-tree-search")!, { target: { value } });
      flush();
    },
  };
}

describe("the tree that shows nothing keeps its headers (MRK-418)", () => {
  const BELOW = 4; // Node.DOCUMENT_POSITION_FOLLOWING

  it.each([
    ["a filter that finds nothing", "zzz"],
    ["matches the tree options hide", "sample.png"],
  ] as const)("with %s, every header stays and the sentence comes below it", async (_name, text) => {
    onTestFinished(keepPopupsInPlace());
    const t = mountBriefTree(
      [makeRoot("r1", "vault", [dir("media", [file("sample.png", "media/sample.png")], "media"), file("a.md", "a.md")])],
      { onCreate: () => {} },
    );
    t.type(text);
    const header = t.header("r1");
    expect(header, "the header stays").not.toBeNull();
    const empty = t.empty();
    expect(empty, "the sentence is on the page").not.toBeNull();
    // eslint-disable-next-line no-bitwise
    expect(header!.compareDocumentPosition(empty!) & BELOW).toBeTruthy();
    // The header's menu is alive under the sentence.
    fireEvent.click(header!.querySelector<HTMLElement>(".workspace-root-btn")!, { detail: 1 });
    flush();
    const menu = await screen.findByRole("menu");
    expect(menu.textContent).toMatch(/New File/i);
  });

  it("a folder with no file of a supported kind keeps its header over the sentence", () => {
    const t = mountBriefTree([makeRoot("r1", "vault", [])]);
    expect(t.header("r1")).not.toBeNull();
    expect(t.empty()).not.toBeNull();
    expect(t.empty()!.textContent).toBe("No supported files found");
  });

  it("with one folder showing and one empty, both headers stay and no sentence comes (MRK-415 unchanged)", () => {
    const t = mountBriefTree([
      makeRoot("r1", "vault", [file("a.md", "a.md")]),
      makeRoot("r2", "empty", []),
    ]);
    expect(t.header("r1")).not.toBeNull();
    expect(t.header("r2")).not.toBeNull();
    expect(t.empty()).toBeNull();
    expect(t.container.querySelector('.tree-item[data-path="a.md"]')).not.toBeNull();
  });
});

describe("the keys walk the headers too (MRK-418)", () => {
  it("with only headers on the screen, the arrows, Home and End stand on the header and open or close it", () => {
    const [roots, setRoots] = createSignal<WorkspaceRoot[]>([makeRoot("r1", "vault", [])]);
    const onToggleRootCollapsed = vi.fn((rootId: string) =>
      setRoots((rs) => rs.map((r) => ({ ...r, collapsed: !r.collapsed }))),
    );
    const t = mountBriefTree(roots, { onToggleRootCollapsed });
    const nav = t.container.querySelector("nav.file-tree") as HTMLElement;
    nav.focus();
    const marked = () =>
      t.container.querySelector(".tree-item.focused, .workspace-root-header.focused")?.getAttribute("data-root-id");

    fireEvent.keyDown(nav, { key: "ArrowDown" });
    flush();
    expect(marked()).toBe("r1");
    fireEvent.keyDown(nav, { key: "End" });
    flush();
    expect(marked()).toBe("r1");
    fireEvent.keyDown(nav, { key: "Home" });
    flush();
    expect(marked()).toBe("r1");

    // The header answers the folder's keys: ArrowRight on an open workspace
    // with nothing under it stays; the rest open or close it.
    fireEvent.keyDown(nav, { key: "ArrowRight" });
    flush();
    fireEvent.keyDown(nav, { key: "ArrowLeft" });
    flush();
    fireEvent.keyDown(nav, { key: "Enter" });
    flush();
    fireEvent.keyDown(nav, { key: " ", code: "Space" });
    flush();
    expect(onToggleRootCollapsed.mock.calls.map(([id]) => id)).toEqual(["r1", "r1", "r1"]);
  });

  it("ArrowLeft from a top-level row goes to the header of its workspace", () => {
    const t = mountBriefTree([makeRoot("r1", "vault", [dir("notes", [file("a.md", "notes/a.md")], "notes"), file("README.md")])]);
    const row = t.container.querySelector<HTMLElement>('.tree-item[data-path="README.md"]')!;
    fireEvent.click(row);
    flush();
    fireEvent.keyDown(row, { key: "ArrowLeft" });
    flush();
    expect(t.header("r1")!.classList.contains("focused")).toBe(true);
  });
});

// === MRK-423: from the filter of the tree to its list with the keyboard ===
// The keys go to the element that has the focus, as a person gives them; the
// oracle is where the keyboard went (document.activeElement, the marked row)
// and which file was asked to open — never a copy of the handler.
describe("from the filter of the tree to its list with the keyboard (MRK-423)", () => {
  function keysTree(roots: WorkspaceRoot[] | (() => WorkspaceRoot[]), props: Record<string, unknown> = {}) {
    const onSelect = vi.fn();
    const t = mountBriefTree(roots, { ...props, onSelect });
    const nav = t.container.querySelector("nav.file-tree") as HTMLElement;
    return {
      ...t,
      nav,
      /** The files the tree asked to open, as `rootId:path`. */
      opened: () => onSelect.mock.calls.map(([entry, rootId]) => `${rootId}:${entry.path}`),
      /** The marked row, "" for the header of a workspace, undefined for none. */
      marked: () => t.container
        .querySelector(".tree-item.focused, .workspace-root-header.focused")
        ?.getAttribute("data-path"),
      visibleNames: () => Array.from(t.container.querySelectorAll<HTMLElement>(".tree-item-wrapper"))
        .filter((el) => el.style.display !== "none")
        .map((el) => el.querySelector(".tree-name")?.textContent?.trim() ?? ""),
      /** The key goes to the element that has the focus. False when something
       *  answered it (the page, then, does not scroll). */
      press: (key: string, init: KeyboardEventInit = {}) => {
        const kept = fireEvent.keyDown(document.activeElement!, { key, ...init });
        flush();
        return kept;
      },
      /** Enter or ArrowDown while an input method is composing. */
      pressComposing: (key: string) => {
        const ev = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
        Object.defineProperty(ev, "isComposing", { value: true });
        document.activeElement!.dispatchEvent(ev);
        flush();
      },
      /** WebKit sends the last key after the composition ended: isComposing
       *  is false there, and only keyCode 229 says whose key it is (MRK-245). */
      pressEnded: (key: string) => {
        const ev = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
        Object.defineProperty(ev, "keyCode", { value: 229 });
        document.activeElement!.dispatchEvent(ev);
        flush();
      },
      inField: () => document.activeElement === t.input(),
    };
  }

  it("T1: ArrowDown in the field goes to the first FILE the list shows, and the arrows go on from there", () => {
    const t = keysTree([makeRoot("r1", "vault", [
      dir("notes", [file("a.md", "notes/a.md"), file("b.md", "notes/b.md")], "notes"),
      file("README.md"),
    ])]);
    t.type("notes");
    t.input().focus();
    // The folder and the header are on the list because of what is inside:
    // the keyboard goes to the first file, not to them.
    expect(t.press("ArrowDown"), "the arrow is answered, the page does not scroll").toBe(false);
    expect(t.inField(), "the keyboard left the field").toBe(false);
    expect(document.activeElement).toBe(t.nav);
    expect(document.activeElement).not.toBe(document.body);
    expect(t.marked()).toBe("notes/a.md");
    // From there the arrows go on as today.
    t.press("ArrowDown");
    expect(t.marked()).toBe("notes/b.md");
  });

  it("T1: with the list showing no file, ArrowDown in the field goes to the first row that is not a header", () => {
    const unread: FSEntry = { kind: "directory", name: "huge", path: "huge", unread: true };
    const t = keysTree([makeRoot("r1", "vault", [unread, file("README.md")])]);
    t.type("huge");
    t.input().focus();
    expect(t.press("ArrowDown")).toBe(false);
    // Not the header: the folder, which the list shows closed, by its own name.
    expect(t.marked()).toBe("huge");
    expect(document.activeElement).toBe(t.nav);
  });

  it("T1: with the field empty, ArrowDown goes to the first row of the list", () => {
    const t = keysTree([makeRoot("r1", "vault", [file("README.md")])]);
    t.input().focus();
    expect(t.press("ArrowDown")).toBe(false);
    // The first row of the list is the workspace's own header (MRK-418).
    expect(t.marked()).toBe("");
    expect(document.activeElement).toBe(t.nav);
  });

  it("T2: Enter in the field gives the first found file the keyboard and opens it, as Enter on its row", () => {
    const t = keysTree([makeRoot("r1", "vault", [
      dir("notes", [file("a.md", "notes/a.md")], "notes"),
      file("README.md"),
    ])]);
    t.type("a.md");
    t.input().focus();
    expect(t.press("Enter"), "the Enter is answered").toBe(false);
    // The row got the keyboard and opened exactly as its own Enter does: the
    // host is asked with the entry and its rootId, as a click on the row asks.
    expect(t.marked()).toBe("notes/a.md");
    expect(document.activeElement).toBe(t.nav);
    expect(t.opened()).toEqual(["r1:notes/a.md"]);
  });

  it("T2: Enter in the field answers nothing with the field empty or the list showing no file", () => {
    const unread: FSEntry = { kind: "directory", name: "huge", path: "huge", unread: true };
    const t = keysTree([makeRoot("r1", "vault", [unread, file("README.md")])]);
    t.input().focus();
    expect(t.press("Enter"), "an empty field keeps its Enter").toBe(true);
    expect(t.inField()).toBe(true);
    expect(t.marked()).toBeUndefined();
    t.type("huge"); // a folder, no file in the list
    expect(t.press("Enter"), "a list with no file keeps the Enter").toBe(true);
    expect(t.inField(), "the keyboard stayed in the field").toBe(true);
    expect(t.marked()).toBeUndefined();
    expect(t.opened()).toEqual([]);
  });

  it("T3: ArrowUp on the first row gives the field back with the caret at the end; on another row it is as today", () => {
    const t = keysTree([makeRoot("r1", "vault", [file("README.md"), file("todo.md")])]);
    t.type("read");
    t.input().focus();
    t.press("ArrowDown"); // the field → README.md (row 1 of the list)
    expect(t.marked()).toBe("README.md");
    // On another row: the key is as today — it moves to the row before.
    t.press("ArrowUp");
    expect(t.marked()).toBe("");
    expect(document.activeElement).toBe(t.nav);
    // On the first row: the field takes the keyboard back, caret at the end.
    t.press("ArrowUp");
    expect(t.inField()).toBe(true);
    expect(t.input().value).toBe("read");
    expect(t.input().selectionStart).toBe(4);
    expect(t.input().selectionEnd).toBe(4);
  });

  it("T4: Enter right after the last letter opens the file of the text now, never the one of the text before", () => {
    const t = keysTree([makeRoot("r1", "vault", [file("README.md"), file("todo.md")])]);
    t.type("todo");
    t.input().focus();
    expect(t.press("Enter")).toBe(false);
    expect(t.opened()).toEqual(["r1:todo.md"]);
    // The person goes back to the field and types on: Enter answers about the
    // text of this moment, with the list not yet drawn again.
    t.input().focus();
    // Enter right after the last letter: this key arrives with the list of
    // the text that just went in, and nothing of the text before it may
    // answer — the handler that opened a saved list would open `todo.md`.
    fireEvent.input(t.input(), { target: { value: "read" } });
    flush(); // the work of this keystroke is done, as it is between two keys
    expect(t.press("Enter")).toBe(false);
    expect(t.marked()).toBe("README.md");
    expect(t.opened()).toEqual(["r1:todo.md", "r1:README.md"]);
  });

  it("T5: with no result nothing moves, the text stays, and the arrow does not scroll the page", () => {
    const t = keysTree([makeRoot("r1", "vault", [file("README.md")])]);
    t.type("zzz");
    t.input().focus();
    expect(t.press("ArrowDown"), "the arrow is answered: the page does not scroll").toBe(false);
    expect(t.inField(), "the keyboard stayed in the field").toBe(true);
    expect(t.input().value).toBe("zzz");
    expect(t.marked(), "the list did not move").toBeUndefined();
    expect(t.press("Enter")).toBe(true); // Enter: nothing, as with no file in the list
    expect(t.inField()).toBe(true);
    expect(t.opened()).toEqual([]);
  });

  it("T6: spaces at both ends are not part of the search, and only spaces is the empty filter", () => {
    const t = keysTree([makeRoot("r1", "vault", [
      dir("notes", [file("a.md", "notes/a.md")], "notes"),
      file("README.md"),
    ])]);
    t.type(" read ");
    expect(t.input().value, "the field keeps what the person typed").toBe(" read ");
    expect(t.visibleNames()).toContain("README.md"); // the spaces did not hide the match
    t.input().focus();
    expect(t.press("ArrowDown")).toBe(false);
    expect(t.marked()).toBe("README.md"); // the found row, under the trimmed search
    // Only spaces is the same as an empty filter: the whole tree.
    t.type("   ");
    expect(t.visibleNames()).toEqual(expect.arrayContaining(["notes", "README.md"]));
    expect(t.visibleNames()).not.toContain("a.md"); // the unfiltered tree, folders closed
    t.input().focus();
    t.press("ArrowDown");
    expect(t.marked(), "the empty-field answer: the first row").toBe("");
  });

  it.each([
    ["ArrowDown", { shiftKey: true }],
    ["ArrowDown", { ctrlKey: true }],
    ["ArrowDown", { altKey: true }],
    ["ArrowDown", { metaKey: true }],
    ["Enter", { shiftKey: true }],
    ["Enter", { ctrlKey: true }],
    ["Enter", { altKey: true }],
    ["Enter", { metaKey: true }],
  ] as const)("T7: %s with a modifier is not answered by the list, with text in the field", (key, init) => {
    const t = keysTree([makeRoot("r1", "vault", [file("README.md")])]);
    t.type("read");
    t.input().focus();
    t.press(key, init);
    expect(t.inField(), "the keyboard stayed in the field").toBe(true);
    expect(t.marked()).toBeUndefined();
    expect(t.opened()).toEqual([]);
  });

  it("T7: the keys of an input method that is composing are not answered, and Escape is as today", () => {
    const t = keysTree([makeRoot("r1", "vault", [file("README.md")])]);
    t.type("read");
    t.input().focus();
    for (const key of ["ArrowDown", "Enter"]) {
      t.pressComposing(key);
      expect(t.inField(), `${key} while composing stayed in the field`).toBe(true);
      expect(t.marked()).toBeUndefined();
      expect(t.opened()).toEqual([]);
    }
    // The same keys as WebKit sends them after the composition ended, at
    // keyCode 229 (MRK-245): still not answered.
    for (const key of ["ArrowDown", "Enter", "Escape"]) {
      t.pressEnded(key);
      expect(t.inField(), `${key} at keyCode 229 stayed in the field`).toBe(true);
      expect(t.marked()).toBeUndefined();
      expect(t.opened()).toEqual([]);
      expect(t.input().value).toBe("read");
    }
    // Escape, as today: the text clears and the field leaves the focus.
    t.press("Escape");
    expect(t.input().value).toBe("");
    expect(t.inField()).toBe(false);
  });

  it.each([
    "one folder open, the result inside it",
    "two folders open, the result in the second one",
    "the folder closed, the result inside it",
    "a list so long that only part of its rows is on the page",
  ])("T8: the field's keys reach the result with %s", (caseName) => {
    const longTree = caseName.startsWith("a list so long");
    const entries: FSEntry[] = longTree
      ? [
        dir("big", Array.from({ length: 400 }, (_, i) => file(`f${i}.md`, `big/f${i}.md`)), "big"),
        file("README.md"),
      ]
      : caseName.startsWith("two")
        ? [dir("notes", [file("a.md", "notes/a.md")], "notes"), dir("docs", [file("guide.md", "docs/guide.md")], "docs"), file("README.md")]
        : [dir("notes", [file("a.md", "notes/a.md")], "notes"), file("README.md")];
    const found = longTree ? "big/f399.md" : caseName.startsWith("two") ? "docs/guide.md" : "notes/a.md";
    const query = longTree ? "f399" : caseName.startsWith("two") ? "guide" : "a.md";
    const expansion = createFileTreeExpansion();
    if (caseName.startsWith("one")) expansion.expandPaths("r1", ["notes"]);
    const t = keysTree([makeRoot("r1", "vault", entries)], { expansion });
    if (longTree) {
      // Only the rows near the screen have an element: a far row is not on the
      // page before the key answers.
      t.type(query);
      const before = t.container.querySelector<HTMLElement>(`.tree-item[data-path="${found}"]`);
      expect(before === null || before.closest(".tree-item-wrapper")!.style.display === "none").toBe(true);
    } else {
      t.type(query);
    }
    t.input().focus();
    // One Enter in the field: the row is found in the data, gets the keyboard,
    // and opens — also when its element was not on the page.
    expect(t.press("Enter")).toBe(false);
    expect(t.marked()).toBe(found);
    expect(document.activeElement).toBe(t.nav);
    expect(t.opened()).toEqual([`r1:${found}`]);
    expect(t.container.querySelector<HTMLElement>(`.tree-item[data-path="${found}"]`)!
      .closest(".tree-item-wrapper")!.style.display).not.toBe("none");
  });
});

describe("the workspace menu shows the keys of the tree (MRK-83)", () => {
  it("for the actions the two menus share, the workspace menu shows the key the row menu shows", async () => {
    onTestFinished(keepPopupsInPlace());
    const stub = makeAppStub();
    const view = render(() => (
      <AppProvider state={stub}>
        <FileTree
          roots={[makeRoot("r1", "vault", [dir("notes", [file("in.md", "notes/in.md")], "notes"), file("README.md")])]}
          selectedPath={null}
          selectedRootId={null}
          onSelect={() => {}}
          onMove={() => {}}
          onRename={async () => {}}
          onCreate={() => {}}
          onCopy={() => {}}
          onCopyPath={() => {}}
          onAddToChat={() => {}}
          onRevealInFileManager={() => {}}
        />
      </AppProvider>
    ));
    // The Paste row is on the menus only with something on the clipboard.
    (stub as unknown as { setMoveClipboard: (v: unknown) => void }).setMoveClipboard({
      entry: { name: "x.md", path: "x.md", kind: "file" },
      rootId: "r1",
      mode: "copy",
    });
    flush();

    async function menuKeys(button: Element): Promise<Map<string, string | undefined>> {
      fireEvent.click(button, { detail: 1 });
      flush();
      const menu = await screen.findByRole("menu");
      const map = new Map<string, string | undefined>();
      for (const item of Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitem"]'))) {
        const label = item.querySelector("span")?.textContent?.trim() ?? "";
        map.set(label, item.querySelector("kbd")?.textContent?.trim());
      }
      fireEvent.keyDown(menu, { key: "Escape" });
      flush();
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      return map;
    }

    const rootKeys = await menuKeys(view.container.querySelector(".workspace-root-btn")!);
    // Paste is on the row of a folder (it is the target): open that row.
    const rowKeys = await menuKeys(
      view.container.querySelector('.tree-item[data-path="notes"] .tree-item-more')!,
    );
    for (const label of ["New File", "New Folder", "Paste", "Copy path", "Add to chat"]) {
      expect(rowKeys.get(label), `the row menu shows a key for ${label}`).toBeTruthy();
      expect(rootKeys.get(label), `the workspace menu shows a key for ${label}`).toBe(rowKeys.get(label));
    }
    // Reveal: the label follows the OS (the row's words), the key is one.
    const reveal = /reveal|explorer|file manager/i;
    const rootReveal = [...rootKeys.keys()].find((l) => reveal.test(l))!;
    const rowReveal = [...rowKeys.keys()].find((l) => reveal.test(l))!;
    expect(rootKeys.get(rootReveal)).toBeTruthy();
    expect(rootKeys.get(rootReveal)).toBe(rowKeys.get(rowReveal));
  });
});

describe("open or closed says so (MRK-118, MRK-144)", () => {
  it("the row of a folder says open or closed, and its arrow changes what it says", () => {
    const t = mountBriefTree([makeRoot("r1", "vault", [dir("notes", [file("a.md", "notes/a.md")], "notes")])]);
    const row = t.container.querySelector<HTMLElement>('.tree-item[data-path="notes"]')!;
    expect(row.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(row.querySelector<HTMLElement>(".tree-chevron")!);
    flush();
    expect(row.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(row.querySelector<HTMLElement>(".tree-chevron")!);
    flush();
    expect(row.getAttribute("aria-expanded")).toBe("false");
  });

  it("the header of a root says open or closed, and its arrow changes what it says", () => {
    const [roots, setRoots] = createSignal<WorkspaceRoot[]>([makeRoot("r1", "vault", [file("a.md", "a.md")])]);
    const onToggleRootCollapsed = vi.fn(() =>
      setRoots((rs) => rs.map((r) => ({ ...r, collapsed: !r.collapsed }))),
    );
    const t = mountBriefTree(roots, { onToggleRootCollapsed });
    const header = t.header("r1")!;
    expect(header.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(header.querySelector<HTMLElement>(".tree-chevron")!);
    flush();
    expect(onToggleRootCollapsed).toHaveBeenCalledWith("r1");
    expect(t.header("r1")!.getAttribute("aria-expanded")).toBe("false");
  });

  it("with two open, the name of a root says open or closed as its arrow changes it (MRK-144)", () => {
    const [roots, setRoots] = createSignal(["r1", "r2"].map((id) => makeRoot(id, id, [file("a.md", "a.md")])));
    const t = mountBriefTree(roots, {
      onReorderRoots: () => {},
      onToggleRootCollapsed: (id: string) =>
        setRoots((rs) => rs.map((r) => (r.id === id ? { ...r, collapsed: !r.collapsed } : r))),
    });
    const says = () => ["r1", "r2"].map((id) => t.header(id)!.querySelector(".workspace-root-name")!.getAttribute("aria-expanded"));
    const press = () => {
      fireEvent.click(t.header("r1")!.querySelector<HTMLElement>(".tree-chevron")!);
      flush();
      return says();
    };
    expect([says(), press(), press()]).toEqual([["true", "true"], ["false", "true"], ["true", "true"]]);
  });

  it("the header leaves the drag to its handle when a second root opens: nothing on it says it is dragged", async () => {
    const roots = ["r1", "r2"].map((id) => makeRoot(id, id, [file("a.md", "a.md")]));
    const [open, setOpen] = createSignal(roots.slice(0, 1));
    const t = mountBriefTree(open, { onReorderRoots: () => {} });
    const ofDrag = (el: Element) => el.getAttributeNames().filter((name) => /^(tabindex|aria-(?!expanded))/.test(name)).sort();
    await waitFor(() => expect(ofDrag(t.header("r1")!)).toContain("aria-roledescription"));
    setOpen(roots);
    flush();
    await waitFor(() => {
      for (const id of ["r1", "r2"]) {
        expect(ofDrag(t.header(id)!)).toEqual([]);
        expect(ofDrag(t.header(id)!.querySelector(".workspace-root-drag-handle")!)).toContain("aria-roledescription");
      }
    });
  });

  it("each root has one button that says it is open, and with two it hides no other button (MRK-118)", () => {
    const roots = ["r1", "r2"].map((id) => makeRoot(id, id, [file("a.md", "a.md")]));
    const [open, setOpen] = createSignal(roots.slice(0, 1));
    const t = mountBriefTree(open, { onReorderRoots: () => {} });
    const says = (id: string) => [t.header(id)!, ...t.header(id)!.querySelectorAll("*")]
      .filter((el) => el.getAttribute("role") === "button" && el.getAttribute("aria-expanded") === "true")
      .map((el) => el.className.split(" ")[0]);
    expect(says("r1")).toEqual(["workspace-root-header"]);
    setOpen(roots);
    flush();
    for (const id of ["r1", "r2"]) {
      expect(says(id)).toEqual(["workspace-root-name"]);
      const actions = t.header(id)!.querySelector(".workspace-root-btn")!;
      expect(actions.parentElement!.closest('[role="button"]')).toBeNull();
    }
  });

  it("the chevron is the pointer's copy: hidden from the reader, and no row adds a Tab stop (MRK-144)", () => {
    const t = mountBriefTree([makeRoot("r1", "vault", [dir("notes", [file("a.md", "notes/a.md")], "notes")])]);
    const row = t.container.querySelector<HTMLElement>('.tree-item[data-path="notes"]')!;
    expect(row.querySelector(".tree-chevron")!.getAttribute("aria-hidden")).toBe("true");
    expect(t.header("r1")!.querySelector(".tree-chevron")!.getAttribute("aria-hidden")).toBe("true");
    // The row itself carries the state; no row is its own Tab stop, only the tree is one.
    expect(row.hasAttribute("aria-expanded")).toBe(true);
    expect(t.container.querySelectorAll(".tree-item[tabindex]").length).toBe(0);
    expect(t.container.querySelector("nav.file-tree")!.getAttribute("tabindex")).toBe("0");
  });
});

describe("the sidebar gives back what it had (MRK-122)", () => {
  const SHELL_ROOT: WorkspaceRoot = {
    id: "/vault",
    name: "vault",
    collapsed: false,
    entries: [
      { name: "notes", path: "notes", kind: "directory", children: [
        { name: "a.md", path: "notes/a.md", kind: "file" },
        { name: "b.md", path: "notes/b.md", kind: "file" },
      ] },
    ],
  };
  const OTHER_ROOT: WorkspaceRoot = {
    id: "/other",
    name: "other",
    collapsed: false,
    entries: [{ name: "x.md", path: "x.md", kind: "file" }],
  };

  function mountShell() {
    let state!: ReturnType<typeof createAppState>;
    const view = render(() => {
      state = createAppState({
        applyTheme: () => {},
        convertAdoc: async () => ({ html: "", frontmatter: null }),
        convertMarkdown: async () => ({ html: "", frontmatter: null }),
        getStoredTheme: () => "system",
      });
      return (
        <AppShell
          state={state}
          showToolbar
          showWindowControls={false}
          windowFrameToolbar
          hasRoot={state.roots().size > 0}
          showEditorTabs
          showNavButtons
          showSidebar={state.sidebarVisible() && state.roots().size > 0}
          toolbarFilePath={null}
          toolbarRootName=""
          onGoBack={vi.fn()}
          onGoForward={vi.fn()}
          onLoadFile={vi.fn()}
          onOpenFolder={vi.fn()}
        />
      );
    });
    return { ...view, getState: () => state };
  }

  /** Leaves the place of the scroll, as a real scroll does. */
  function scrollTree(container: HTMLElement, top: number) {
    const list = container.querySelector<HTMLElement>(".file-tree-list")!;
    list.scrollTop = top;
    fireEvent.scroll(list);
    flush();
  }

  it("the filter, the marked row and the place of the scroll come back when the sidebar shows again", () => {
    const { container, getState } = mountShell();
    getState().addRoot(SHELL_ROOT);
    flush();
    fireEvent.input(container.querySelector(".file-tree-search")!, { target: { value: "b" } });
    flush();
    fireEvent.click(container.querySelector<HTMLElement>('.tree-item[data-path="notes/b.md"]')!);
    flush();
    scrollTree(container, 123);

    getState().setSidebarVisible(false);
    flush();
    expect(container.querySelector(".file-tree")).toBeNull();
    getState().setSidebarVisible(true);
    flush();

    expect((container.querySelector(".file-tree-search") as HTMLInputElement).value).toBe("b");
    expect(container.querySelector('.tree-item.focused[data-path="notes/b.md"]')).not.toBeNull();
    expect(container.querySelector<HTMLElement>(".file-tree-list")!.scrollTop).toBe(123);
  });

  it("showing the sidebar does not take the focus of the keyboard; the row is remembered (MRK-122 S5)", () => {
    const { container, getState } = mountShell();
    getState().addRoot(SHELL_ROOT);
    flush();
    fireEvent.click(container.querySelector<HTMLElement>('.tree-item[data-path="notes"] .tree-chevron')!);
    flush();
    fireEvent.click(container.querySelector<HTMLElement>('.tree-item[data-path="notes/a.md"]')!);
    flush();
    const editor = document.createElement("textarea");
    document.body.append(editor);
    try {
      editor.focus();
      getState().setSidebarVisible(false);
      flush();
      getState().setSidebarVisible(true);
      flush();
      expect(document.activeElement).toBe(editor);
      expect(container.querySelector('.tree-item.focused[data-path="notes/a.md"]')).not.toBeNull();
    } finally {
      editor.remove();
    }
  });

  it("closing a folder clears what is of that folder; the rest stays", () => {
    const { container, getState } = mountShell();
    getState().addRoot(SHELL_ROOT);
    getState().addRoot(OTHER_ROOT);
    flush();
    fireEvent.input(container.querySelector(".file-tree-search")!, { target: { value: "md" } });
    flush();
    fireEvent.click(container.querySelector<HTMLElement>('.tree-item[data-path="x.md"]')!);
    flush();
    scrollTree(container, 40);

    getState().removeRoot("/other");
    flush();
    getState().setSidebarVisible(true);
    flush();
    // The row of the closed folder is gone; the filter and the scroll are not.
    expect(container.querySelector(".tree-item.focused")).toBeNull();
    expect((container.querySelector(".file-tree-search") as HTMLInputElement).value).toBe("md");
    expect(container.querySelector<HTMLElement>(".file-tree-list")!.scrollTop).toBe(40);

    // The folder that closed while the tree was away comes back clean too:
    // the pruning is the store's own job, not only the tree's (a row of a
    // closed folder must not come back with it when the tree was unmounted
    // at the closing and cannot forget it by itself).
    getState().addRoot(OTHER_ROOT);
    flush();
    fireEvent.click(container.querySelector<HTMLElement>('.tree-item[data-path="x.md"]')!);
    flush();
    getState().setSidebarVisible(false);
    flush();
    getState().removeRoot("/other");
    flush();
    getState().addRoot(OTHER_ROOT);
    getState().setSidebarVisible(true);
    flush();
    expect(container.querySelector(".tree-item.focused")).toBeNull();
  });

  it("closing the last folder clears the filter; the folder that opens again starts clean", () => {
    const { container, getState } = mountShell();
    getState().addRoot(SHELL_ROOT);
    flush();
    fireEvent.input(container.querySelector(".file-tree-search")!, { target: { value: "b" } });
    flush();
    fireEvent.click(container.querySelector<HTMLElement>('.tree-item[data-path="notes/b.md"]')!);
    flush();
    scrollTree(container, 90);

    getState().removeRoot("/vault");
    flush();
    getState().addRoot(SHELL_ROOT);
    flush();
    expect((container.querySelector(".file-tree-search") as HTMLInputElement).value).toBe("");
    expect(container.querySelector(".tree-item.focused")).toBeNull();
    expect(container.querySelector<HTMLElement>(".file-tree-list")!.scrollTop).toBe(0);
  });

  it.each([
    ["the row followed its document: the folder selected after it comes first", false, null],
    ["the person chose the row: a new entry goes beside it", true, { rootId: "/vault", parentPath: "notes" }],
  ] as const)("after the sidebar comes back, %s", (_name, chosen, place) => {
    const { container, getState } = mountShell();
    getState().addRoot(SHELL_ROOT);
    getState().addRoot(OTHER_ROOT);
    const doc: FSEntry = { name: "a.md", path: "notes/a.md", kind: "file" };
    getState().paneManager.activePane().tabs.openTab(doc, "/vault");
    getState().setSelectedRootId("/vault");
    getState().setSelectedFile(doc);
    flush();
    const row = () => container.querySelector<HTMLElement>('.tree-item.focused[data-path="notes/a.md"]');
    expect(row()).not.toBeNull();
    if (chosen) fireEvent.click(row()!);
    flush();
    getState().setSidebarVisible(false);
    flush();
    getState().setSidebarVisible(true);
    flush();
    expect(row()).not.toBeNull();
    getState().setSelectedRootId("/other");
    flush();
    expect(selectedCreatePlace()).toEqual(place);
  });

  it("a scroll and an arrow key do not filter the tree again", () => {
    let reads = 0;
    const counted = Object.defineProperty(file("a.md", "a.md"), "name", {
      enumerable: true, get: () => { reads += 1; return "a.md"; },
    });
    const t = mountBriefTree([makeRoot("r1", "vault", [counted, file("b.md", "b.md"), file("c.md", "c.md")])]);
    fireEvent.click(t.container.querySelector<HTMLElement>('.tree-item[data-path="b.md"]')!);
    flush();
    reads = 0;
    scrollTree(t.container, 20);
    fireEvent.keyDown(t.container.querySelector("nav.file-tree")!, { key: "ArrowDown" });
    flush();
    expect(t.container.querySelector('.tree-item.focused[data-path="c.md"]')).not.toBeNull();
    expect(reads).toBe(0);
    t.type("a");
    expect(reads).toBeGreaterThan(0);
  });

  it("a row that is gone when the sidebar comes back is not remembered", () => {
    const { container, getState } = mountShell();
    getState().addRoot(SHELL_ROOT);
    flush();
    fireEvent.click(container.querySelector<HTMLElement>('.tree-item[data-path="notes"] .tree-chevron')!);
    flush();
    fireEvent.click(container.querySelector<HTMLElement>('.tree-item[data-path="notes/a.md"]')!);
    flush();
    getState().setSidebarVisible(false);
    flush();
    // The file is deleted while the tree is away.
    getState().updateRootEntries("/vault", [
      { name: "notes", path: "notes", kind: "directory", children: [
        { name: "b.md", path: "notes/b.md", kind: "file" },
      ] },
    ]);
    flush();
    getState().setSidebarVisible(true);
    flush();
    expect(container.querySelector('.tree-item[data-path="notes/a.md"]')).toBeNull();
    expect(container.querySelector(".tree-item.focused")).toBeNull();
    // A new file with the same name is not the row the person had.
    getState().updateRootEntries("/vault", SHELL_ROOT.entries);
    flush();
    expect(container.querySelector('.tree-item[data-path="notes/a.md"]')).not.toBeNull();
    expect(container.querySelector(".tree-item.focused")).toBeNull();
  });
});
