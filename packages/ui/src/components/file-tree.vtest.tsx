import { afterEach, describe, expect, it, vi } from "vitest";
import { createSignal, flush } from "solid-js";
import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { Feedback } from "@dnd-kit/dom";

afterEach(cleanup);
import type { WorkspaceRoot, FSEntry } from "@markdraw/core/types.ts";
import { AppProvider } from "../context/app-context.tsx";
import type { AppState } from "../composables/create-app-state.ts";
import {
  createFileTreeExpansion,
  type FileTreeExpansion,
} from "../composables/create-file-tree-expansion.ts";
import { FileTree } from "./file-tree.tsx";
import { ConfirmDialog } from "./confirm-dialog.tsx";

// Minimal AppState stub — only the fields FileTreeItem actually reads.
function makeAppStub(): AppState {
  const [editingPath, setEditingPath] = createSignal<string | null>(null);
  const [creatingAt, setCreatingAt] = createSignal<null>(null);
  const [moveClipboard, setMoveClipboard] = createSignal<null>(null);
  const [selectedFile, setSelectedFile] = createSignal<FSEntry | null>(null);
  return {
    editingPath,
    setEditingPath,
    creatingAt,
    setCreatingAt,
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
      expect(getByText(/No supported files found/i)).not.toBeNull();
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

    it("offers 'Add to chat' in the workspace-root menu with a path:'' pseudo-entry", () => {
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
    const [editingPath] = createSignal<string | null>(null);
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
    const [editingPath] = createSignal<string | null>(null);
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

    it.each(["Enter", "Space"])("drags a focused file with %s and cancels with Escape", async (code) => {
      const animationDescriptor = Object.getOwnPropertyDescriptor(document, "getAnimations");
      Object.defineProperty(document, "getAnimations", { configurable: true, value: () => [] });
      const assignedWhileConnected: boolean[] = [];
      const setOverlay = Object.getOwnPropertyDescriptor(Feedback.prototype, "overlay")!.set!;
      const overlay = vi.spyOn(Feedback.prototype, "overlay", "set").mockImplementation(function (this: Feedback, element) {
        if (element) assignedWhileConnected.push(element.isConnected);
        setOverlay.call(this, element);
      });
      const move = vi.fn();
      const [selected, setSelected] = createSignal("");
      const select = vi.fn((entry: FSEntry) => { setSelected(entry.path); });
      const { container, getByTestId, unmount } = render(() => (
        <AppProvider state={makeAppStub()}>
          <FileTree roots={SINGLE_ROOT} selectedPath={null} selectedRootId={null} onSelect={select} onMove={move} />
          <output data-testid="selected-file">{selected()}</output>
        </AppProvider>
      ));
      try {
        const row = container.querySelector<HTMLElement>('.tree-item[data-path="README.md"]')!;
        row.focus();
        expect(document.activeElement).toBe(row);
        fireEvent.keyDown(row, { key: code === "Space" ? " " : code, code });
        await waitFor(() => expect(container.querySelector(".workspace-root-overlay")?.textContent).toBe("README.md"));
        await waitFor(() => expect(assignedWhileConnected).toEqual([true]));
        expect(select).not.toHaveBeenCalled();

        fireEvent.keyDown(row, { key: "Escape", code: "Escape" });
        await waitFor(() => expect(container.querySelector(".workspace-root-overlay")).toBeNull());
        expect(move).not.toHaveBeenCalled();

        fireEvent.click(row);
        flush();
        expect(select).toHaveBeenCalled();
        expect(getByTestId("selected-file").textContent).toBe("README.md");
      } finally {
        unmount();
        overlay.mockRestore();
        if (animationDescriptor) Object.defineProperty(document, "getAnimations", animationDescriptor);
        else Reflect.deleteProperty(document, "getAnimations");
      }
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
