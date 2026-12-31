import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library";
import { createRoot, flush } from "solid-js";
import type { FSEntry } from "@markdraw/core/types.ts";
import { isChatReadableFile } from "@markdraw/core/utils.ts";
import { AppProvider } from "../context/app-context.tsx";
import type { AppState } from "../composables/create-app-state.ts";
import { createAppState } from "../composables/create-app-state.ts";
import { FileTreeItem } from "./file-tree-item.tsx";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuShortcut } from "./ui/context-menu.tsx";
import { createMenuController } from "@ui-sdk/solid/menu";
import { For, Show, createSignal } from "solid-js";
import { useLocale } from "@markdraw/i18n/solid";
import type { TreeMenuRequest } from "./tree-row-menu.ts";

afterEach(cleanup);

// Minimal AppState stub — only the fields FileTreeItem actually reads
// (same shape as file-tree.vtest.tsx's stub). Plain getters are enough —
// the tests never change them mid-render.
function makeAppStub(overrides: Partial<AppState> = {}): AppState {
  return {
    editingPath: () => null,
    setEditingPath: vi.fn(),
    creatingAt: () => null,
    setCreatingAt: vi.fn(),
    moveClipboard: () => null,
    setMoveClipboard: vi.fn(),
    selectedFile: () => null,
    setSelectedFile: vi.fn(),
    isDirty: () => false,
    isPathDirty: () => false,
    ...overrides,
  } as unknown as AppState;
}

function file(name: string): FSEntry {
  return { name, path: name, kind: "file" };
}
function directory(name: string): FSEntry {
  return { name, path: name, kind: "directory" };
}

function renderRow(
  entry: FSEntry,
  onAddToChat?: (entry: FSEntry) => void,
  app: AppState = makeAppStub(),
  onOpenInDefaultApp?: (entry: FSEntry, rootId: string) => void,
) {
  const rowMenu = createMenuController<TreeMenuRequest>();
  const [menuOpenFor, setMenuOpenFor] = createSignal<string | null>(null);
  return render(() => (
    <AppProvider state={app}>
      <FileTreeItem
        depth={0}
        entry={entry}
        visiblePaths={() => new Set([entry.path])}
        isExpanded={() => false}
        onSetExpanded={() => {}}
        focusedPath={null}
        rootId="r1"
        selectedPath={null}
        onSelect={() => {}}
        onAddToChat={onAddToChat}
        onOpenInDefaultApp={onOpenInDefaultApp}
        rowMenu={rowMenu}
        menuOpenFor={() => menuOpenFor()}
      />
      <ContextMenu
        controller={rowMenu}
        onOpenChange={(open: boolean) => setMenuOpenFor(open ? rowMenu.getPayload()?.key ?? null : null)}
      >
        <ContextMenuContent class="tree-context-menu min-w-48" finalFocus={() => rowMenu.getPayload()?.finalFocus() ?? "none"}>
          {(state: { payload: TreeMenuRequest | undefined }) => {
            const payload = state.payload;
            if (!payload) return null;
            return (
              <For each={payload.build()}>
                {(menuEntry) => (
                  <>
                    <Show when={menuEntry.separatorBefore}><ContextMenuSeparator /></Show>
                    <ContextMenuItem class={menuEntry.itemClass} onSelect={menuEntry.onSelect}>
                      <span class="flex items-center gap-2">{menuEntry.icon} {(useLocale(), menuEntry.label())}</span>
                      <Show when={menuEntry.shortcut !== undefined}>
                        <Show
                          when={typeof menuEntry.shortcut === "string"}
                          fallback={<ContextMenuShortcut class="ml-0">{menuEntry.shortcut}</ContextMenuShortcut>}
                        >
                          <ContextMenuShortcut class="ml-0">{menuEntry.shortcut as string}</ContextMenuShortcut>
                        </Show>
                      </Show>
                    </ContextMenuItem>
                  </>
                )}
              </For>
            );
          }}
        </ContextMenuContent>
      </ContextMenu>
    </AppProvider>
  ));
}

/** Open the row's context menu the way a right-click does; the content
 *  portals to document.body, so assertions use the global `screen` query. */
function openRowMenu(container: HTMLElement): void {
  const item = container.querySelector<HTMLElement>(".tree-item");
  if (!item) throw new Error("tree row not rendered");
  fireEvent.contextMenu(item);
  flush();
}

// The i18n labels in the three shipped locales — the test environment's
// locale is not pinned, so match any of them (precedent: file-tree.vtest.tsx).
const ADD_TO_CHAT = /add to chat|adicionar ao chat|añadir al chat/i;
const COPY_PATH = /copy path|copiar caminho|copiar ruta/i;

describe("isChatReadableFile — the shared chat-readable predicate (MRK-55/Q10)", () => {
  it("excludes every image kind the classifier knows, except SVG", () => {
    // SVG is an image to the viewer but text to the chat (owner decision
    // 2026-12-16): its XML source is readable, so it stays attachable.
    for (const name of [
      "sample.png", "photo.jpg", "photo.jpeg", "icon.ico",
      "pic.webp", "photo.bmp", "anim.gif", "pic.avif", "PHOTO.PNG",
    ]) {
      expect(isChatReadableFile(name)).toBe(false);
    }
  });

  it("keeps the kinds the chat can read attachable", () => {
    // PDFs go through text extraction; Excalidraw/HTML/documents and other
    // text files are read as UTF-8. (A binary no extension classifies —
    // e.g. a .zip — stays offered, but the handler's read failure raises a
    // named error toast instead of silence — MRK-55/F2.)
    for (const name of [
      "notes.md", "guide.adoc", "probe.html", "page.htm",
      "sample.pdf", "sketch.excalidraw", "data.json", "notes.txt",
      "scan.svg",
    ]) {
      expect(isChatReadableFile(name)).toBe(true);
    }
  });
});

describe("FileTreeItem — dirty markers follow open tabs", () => {
  it("marks a non-selected row when its open tab is dirty", () => {
    const app = makeAppStub({
      selectedFile: () => file("other.md"),
      isDirty: () => false,
      isPathDirty: (path, rootId) => path === "notes.md" && rootId === "r1",
    });
    const { container } = renderRow(file("notes.md"), undefined, app);
    flush();
    expect(container.querySelector(".tree-dirty")?.textContent).toBe("*");
  });

  it("leaves a clean row unmarked even when it is selected", () => {
    const app = makeAppStub({
      selectedFile: () => file("notes.md"),
      isDirty: () => true,
      isPathDirty: () => false,
    });
    const { container } = renderRow(file("notes.md"), undefined, app);
    flush();
    expect(container.querySelector(".tree-dirty")).toBeNull();
  });

  it("computes dirty paths from inactive tab records in the app state", () => {
    const [state, dispose] = createRoot((rootDispose) => [
      createAppState({
        getStoredTheme: () => "light",
        applyTheme: () => {},
      } as never),
      rootDispose,
    ] as const);
    try {
      const pane = state.paneManager.activePane();
      const notes = file("notes.md");
      pane.setEditorContent("saved");
      pane.setSavedContent("saved");
      const notesId = pane.tabs.openTab(notes, "r1");
      const other = file("other.md");
      pane.setEditorContent("other");
      pane.setSavedContent("other");
      pane.tabs.openTab(other, "r1");
      pane.tabs.updateTabContent(notesId, {
        editorContent: "changed",
        savedContent: "saved",
      });
      flush();
      expect(state.isPathDirty("notes.md", "r1")).toBe(true);
      expect(state.isPathDirty("other.md", "r1")).toBe(false);
      pane.tabs.activateTab(notesId);
      pane.setEditorContent("live");
      flush();
      expect(state.isPathDirty("notes.md", "r1")).toBe(true);
      pane.setSavedContent("live");
      flush();
      expect(state.isPathDirty("notes.md", "r1")).toBe(false);
    } finally {
      dispose();
    }
  });
});

const OPEN_IN_DEFAULT_APP = /open in default app|abrir no aplicativo padrão|abrir en la aplicación predeterminada/i;

describe("FileTreeItem — Open in default app", () => {
  it("offers it on a file row, and hands the entry and its root to the host", () => {
    const onOpenInDefaultApp = vi.fn();
    const { baseElement } = renderRow(file("report.xlsx"), undefined, makeAppStub(), onOpenInDefaultApp);
    openRowMenu(baseElement);
    expect(screen.getByText(COPY_PATH)).not.toBeNull();
    fireEvent.click(screen.getByText(OPEN_IN_DEFAULT_APP));
    flush();
    expect(onOpenInDefaultApp.mock.calls).toEqual([[{ name: "report.xlsx", path: "report.xlsx", kind: "file" }, "r1"]]);
  });

  it("does not offer it on a folder row", () => {
    const onOpenInDefaultApp = vi.fn();
    const { baseElement } = renderRow(directory("media"), undefined, makeAppStub(), onOpenInDefaultApp);
    openRowMenu(baseElement);
    expect(screen.getByText(COPY_PATH)).not.toBeNull();
    expect(screen.queryByText(OPEN_IN_DEFAULT_APP)).toBeNull();
    expect(onOpenInDefaultApp).not.toHaveBeenCalled();
  });

  it("does not offer it without a host", () => {
    const { baseElement } = renderRow(file("report.xlsx"));
    openRowMenu(baseElement);
    expect(screen.getByText(COPY_PATH)).not.toBeNull();
    expect(screen.queryByText(OPEN_IN_DEFAULT_APP)).toBeNull();
  });
});

describe("FileTreeItem — Add to chat availability (MRK-55/Q10)", () => {
  it("omits Add to chat from an image row's menu but keeps a sibling entry", () => {
    const onAddToChat = vi.fn();
    const { baseElement } = renderRow(file("sample.png"), onAddToChat);
    openRowMenu(baseElement);
    // The menu itself is open — a sibling entry is visible, so the absence
    // of Add to chat is meaningful.
    expect(screen.getByText(COPY_PATH)).not.toBeNull();
    expect(screen.queryByText(ADD_TO_CHAT)).toBeNull();
    expect(onAddToChat).not.toHaveBeenCalled();
  });

  it.each([
    ["sample.pdf", "a PDF (text extraction)"],
    ["sketch.excalidraw", "an Excalidraw scene"],
    ["probe.html", "an HTML file"],
    ["notes.md", "a Markdown document"],
    ["diagram.svg", "an SVG (text source — owner decision 2026-12-16)"],
  ])("offers Add to chat on a %s row (%s)", (name) => {
    const onAddToChat = vi.fn();
    const { baseElement } = renderRow(file(name), onAddToChat);
    openRowMenu(baseElement);
    expect(screen.getByText(COPY_PATH)).not.toBeNull();
    expect(screen.getByText(ADD_TO_CHAT)).not.toBeNull();
  });

  it("offers Add to chat on a folder row (the mention carries a subtree listing)", () => {
    const onAddToChat = vi.fn();
    const { baseElement } = renderRow(directory("media"), onAddToChat);
    openRowMenu(baseElement);
    expect(screen.getByText(ADD_TO_CHAT)).not.toBeNull();
  });

  it("the tree-add-to-chat event (the Ctrl/Cmd+Shift+A path) is a no-op on an image row", () => {
    // file-tree.tsx dispatches this event on the focused row for the
    // shortcut; the item's listener must honour the same predicate so the
    // shortcut does nothing visible on a file the chat cannot read.
    const onAddToChat = vi.fn();
    const { baseElement } = renderRow(file("sample.png"), onAddToChat);
    const item = baseElement.querySelector(".tree-item")!;
    item.dispatchEvent(new Event("tree-add-to-chat"));
    flush();
    expect(onAddToChat).not.toHaveBeenCalled();
  });

  it("control: the same event attaches a PDF row", () => {
    const onAddToChat = vi.fn();
    const { baseElement } = renderRow(file("sample.pdf"), onAddToChat);
    const item = baseElement.querySelector(".tree-item")!;
    item.dispatchEvent(new Event("tree-add-to-chat"));
    flush();
    expect(onAddToChat).toHaveBeenCalledTimes(1);
    expect(onAddToChat.mock.calls[0]![0]).toMatchObject({ name: "sample.pdf" });
  });
});