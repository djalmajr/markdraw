// Escape with "Add to chat" on the screen and something over it, or a field with
// a use for the key: that one closes, and the button, the selected text and the
// find bars stay as they were. Every layer that can be over a pane, on the real
// AppShell.
import { createSignal, flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@solidjs/testing-library";
import { EditorView } from "@codemirror/view";
import type { FSEntry, WorkspaceRoot } from "@markdraw/core/types.ts";
import type { AIProvider } from "@markdraw/ai/types.ts";
import { createAppState } from "../composables/create-app-state.ts";
import { AppShell, type AppShellProps } from "./app-shell.tsx";
import { confirm } from "./confirm-dialog.tsx";
import { UpdateAvailableDialog } from "./update-available-dialog.tsx";
import { showToast } from "./ui/toast.tsx";

const PNG = "data:image/gif;base64,R0lGODlhAQABAAAAACw=";
const HTML = `<p>a needle here</p><p><img src="${PNG}"></p>`;
const file = (name: string): FSEntry => ({ kind: "file", name, path: name });
const ROOT: WorkspaceRoot = { id: "/vault", name: "vault", collapsed: false, entries: [file("note0.md"), file("note1.md")] };
type Over = Partial<AppShellProps> & { update?: boolean };

// happy-dom dispatches `selectionchange` inside the change of the selection; a
// real browser queues it. The editor is what is selected here.
const holdSelectionChange = (event: Event) => event.stopImmediatePropagation();

beforeEach(() => {
  localStorage.clear();
  document.addEventListener("selectionchange", holdSelectionChange, true);
  // happy-dom has no animations; the ghost of a drag asks for them.
  Object.assign(document, { getAnimations: () => [] });
  vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(() => {});
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  vi.spyOn(EditorView.prototype, "coordsAtPos").mockReturnValue({ left: 1, right: 2, top: 1, bottom: 2 });
});
afterEach(() => {
  cleanup();
  delete (document as { getAnimations?: unknown }).getAnimations;
  document.removeEventListener("selectionchange", holdSelectionChange, true);
  vi.restoreAllMocks();
  localStorage.clear();
});

const settle = async (ms = 30) => {
  await new Promise((resolve) => setTimeout(resolve, ms));
  flush();
};
const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];
const one = (selector: string) => document.querySelector<HTMLElement>(selector);
const paneAt = () => one('[data-pane-index="0"]')!;
const editorOf = () => EditorView.findFromDOM(paneAt().querySelector<HTMLElement>(".cm-editor")!)!;
const button = () => one(".selection-popover-btn");
const press = (el: Element | null | undefined) => {
  expect(el, "what the person presses is there").toBeTruthy();
  fireEvent.pointerDown(el!, { button: 0, pointerType: "mouse" });
  fireEvent.pointerUp(el!, { button: 0, pointerType: "mouse" });
  fireEvent.click(el!);
  flush();
};
const type = (el: Element | null, value: string) => {
  const input = el as HTMLInputElement;
  input.focus();
  input.value = value;
  input.setSelectionRange(value.length, value.length);
  fireEvent.input(input);
  flush();
};

const provider: AIProvider = {
  chat: async function* () { yield { type: "text-delta", text: "answer" }; yield { type: "done" }; },
  complete: async () => "",
  embed: async () => [],
};

/** Two panes with a document each, the tree and the chat on the screen, both find
 *  bars open, and text of the editor selected. */
async function mount() {
  let state!: ReturnType<typeof createAppState>;
  const [over, setOver] = createSignal<Over>({});
  const shut = () => setOver({});
  const noop = () => {};
  render(() => {
    state = createAppState({
      applyTheme: noop,
      convertAdoc: async () => ({ html: "", frontmatter: null }),
      convertMarkdown: async () => ({ html: HTML, frontmatter: null }),
      getStoredTheme: () => "system",
      createAIProvider: () => provider,
    });
    return (
      <>
        <AppShell
          state={state} showToolbar hasRoot showEditorTabs showNavButtons={false} showSidebar
          toolbarFilePath="note0.md" toolbarRootName="vault"
          onGoBack={noop} onGoForward={noop} onLoadFile={noop} onOpenFolder={noop}
          onRename={async () => {}} onCreate={async () => {}} onDelete={noop} onMove={async () => {}}
          aiSlashCommands={[{ name: "review", description: "Reviews" }] as unknown as AppShellProps["aiSlashCommands"]}
          aiSkills={[{ name: "writer", description: "Writes" }] as unknown as AppShellProps["aiSkills"]}
          aiModelGroups={[{ providerId: "p", providerName: "P", models: [{ id: "one", name: "One" }] }] as unknown as AppShellProps["aiModelGroups"]}
          quickOpenOpen={over().quickOpenOpen} onQuickOpenClose={shut}
          shortcutsHelpOpen={over().shortcutsHelpOpen} onShortcutsHelpClose={shut}
          commandPaletteOpen={over().commandPaletteOpen} onCommandPaletteClose={shut}
          symbolPaletteOpen={over().symbolPaletteOpen} onSymbolPaletteClose={shut}
          workspaceSymbolPaletteOpen={over().workspaceSymbolPaletteOpen} onWorkspaceSymbolPaletteClose={shut}
          findInFilesOpen={over().findInFilesOpen} onFindInFilesClose={shut}
          settingsOpen={over().settingsOpen} onSettingsClose={shut}
          aboutVersion="1.0.0" aboutOpen={over().aboutOpen} onAboutClose={shut}
        />
        <UpdateAvailableDialog open={!!over().update} version="2.0.0" currentVersion="1.0.0" onInstall={noop} onDismiss={shut} />
      </>
    );
  });
  state.addRoot(ROOT);
  state.setTocVisible(true);
  flush();
  const manager = state.paneManager;
  manager.splitFromActive();
  flush();
  manager.panes().forEach((pane, index) => {
    const entry = file(`note${index}.md`);
    pane.tabs.openTab(entry, ROOT.id);
    flush();
    pane.setSelectedFile(entry);
    pane.setSelectedRootId(ROOT.id);
    pane.setEditorContent("a needle here");
    pane.setSavedContent("a needle here");
    pane.setHtml(HTML);
    pane.setEditorMode("split");
    flush();
  });
  manager.setActivePane(0);
  await state.aiSessions.activeStore().sendMessage("question");
  state.setEditorSearchOpen(true);
  state.setPreviewSearchOpen(true);
  flush();
  await settle(150);
  editorOf().dispatch({ selection: { anchor: 2, head: 8 } });
  flush();
  return { state, setOver };
}
type View = Awaited<ReturnType<typeof mount>>;

/** What is behind the layer. */
const behind = ({ state }: View) => ({
  button: button() !== null,
  selected: [editorOf().state.selection.main.from, editorOf().state.selection.main.to],
  bars: [state.editorSearchOpen(), state.previewSearchOpen()],
});
const UNTOUCHED = { button: true, selected: [2, 8], bars: [true, true] };

async function escape(target: Element = document.activeElement ?? document.body) {
  target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  flush();
  await settle();
}

/** The last menu, popover or dialog of the library that is open. */
const dialogOpen = () => one('[role="alertdialog"], [role="dialog"][aria-modal="true"]');
const menuOpen = () => all('[role="menu"]').find((el) => !el.closest("[hidden]")) ?? null;
const composer = () => one(".ai-composer-input") as HTMLTextAreaElement;
const treeRow = () => one('.tree-item[data-path="note1.md"]')!;
const byLabel = (label: string) => one(`button[aria-label="${label}"]`);
const palette = (over: Over) => ({ setOver }: View) => { setOver(over); flush(); };

/** Opens the layer, and what is there while it is open. */
const LAYERS: [string, (view: View) => unknown, () => unknown][] = [
  ["an enlarged image", async () => {
    press(paneAt().querySelector(".doc-body img"));
    press(one('.img-size-btn[title^="Zoom"]'));
  }, () => one(".image-lightbox-img")],
  ["an enlarged diagram", () => {
    const drawn = document.createElement("div");
    drawn.className = "mermaid";
    drawn.dataset.processed = "true";
    drawn.innerHTML = '<svg viewBox="0 0 10 10"><rect width="5" height="5"/></svg>';
    paneAt().querySelector(".doc-body")!.append(drawn);
    press(drawn);
  }, () => one(".diagram-viewer-transform")],
  ["the menu of an image", () => press(paneAt().querySelector(".doc-body img")), () => one(".img-size-menu")],
  ["the edit of a message", () => {
    press(byLabel("Edit and resend"));
    composer().focus();
  }, () => one(".ai-editing-bar")],
  ["the list of commands of the chat", () => type(composer(), "/rev"), () => one(".ai-mention-list")],
  ["the list of skills of the chat", () => type(composer(), "$wri"), () => one(".ai-mention-list")],
  ["the list of files of the chat", () => type(composer(), "@note"), () => one(".ai-mention-list")],
  ["the name of a chat", () => {
    fireEvent.dblClick(one('[data-rp-tab^="chat:"]')!);
    flush();
    one(".rp-tab-rename")!.focus();
  }, () => one(".rp-tab-rename")],
  ["the history of the chats", () => press(byLabel("Chat history")), () => one(".rp-history")],
  ["the menu of a chat tab", () => fireEvent.contextMenu(one('[data-rp-tab^="chat:"]')!), menuOpen],
  ["the menu of the mode of the chat", () => press(all(".ai-panel button[aria-haspopup='menu'], .ai-composer button[aria-haspopup='menu']")[0]), menuOpen],
  ["the models of the chat", () => press(one(".ai-mp-trigger, button[aria-haspopup='dialog'].ai-model-trigger")), () => one(".ai-mp-popover")],
  ["a menu of the bar of a pane", () => press(paneAt().querySelector('button[aria-haspopup="menu"]')), menuOpen],
  ["the menu of a file in the tree", () => fireEvent.contextMenu(treeRow()), menuOpen],
  ["the new name of a file in the tree", async () => {
    fireEvent.contextMenu(treeRow());
    await settle();
    press(all('[role="menuitem"]').find((el) => el.textContent!.includes("Rename")));
    await settle();
  }, () => one(".tree-name-editing")],
  ["the name of a new file in the tree", ({ state }) => {
    state.setCreatingAt({ rootId: ROOT.id, parentPath: "", kind: "file" } as unknown as Parameters<typeof state.setCreatingAt>[0]);
    flush();
  }, () => one(".create-row")],
  ["the filter of the tree", () => type(one(".file-tree-search"), "note"), () => (one(".file-tree-search") as HTMLInputElement).value !== ""],
  ["a file cut in the tree", ({ state }) => {
    state.setMoveClipboard({ rootId: ROOT.id, path: "note1.md", entry: file("note1.md") } as unknown as Parameters<typeof state.setMoveClipboard>[0]);
    flush();
    one(".file-tree")!.focus();
  }, () => current!.state.moveClipboard()],
  ["a tab being moved", () => {
    const tab = paneAt().querySelector<HTMLElement>(".tab-bar-item")!;
    const pointer = { pointerId: 1, button: 0, isPrimary: true, pointerType: "mouse", clientY: 10 };
    fireEvent.pointerDown(tab, { ...pointer, buttons: 1, clientX: 10 });
    fireEvent.pointerMove(tab, { ...pointer, buttons: 1, clientX: 17 });
    fireEvent.pointerMove(tab, { ...pointer, buttons: 1, clientX: 40 });
  }, () => one(".tab-bar-item-dragging")],
  ["the hint of a button", async () => {
    // A hint comes with the focus of the keyboard.
    fireEvent.keyDown(document.body, { key: "Tab" });
    byLabel("Toggle sidebar")!.focus();
    await settle(900);
  }, () => one('[data-slot="tooltip-content"]:not([hidden])')],
  ["the card of the context of the chat", async () => {
    fireEvent.keyDown(document.body, { key: "Tab" });
    one('[data-slot="hover-card-trigger"]')!.focus();
    await settle(900);
  }, () => one('[data-slot="hover-card-content"]:not([hidden])')],
  ["a list of the settings", async ({ setOver }) => {
    setOver({ settingsOpen: true });
    flush();
    await settle();
    press(all('[role="alertdialog"] button, [role="alertdialog"] [role="tab"]').find((el) => el.textContent!.trim() === "Appearance"));
    await settle();
    const theme = one('[role="alertdialog"] [role="combobox"]')!;
    theme.focus();
    press(theme);
  }, () => all('[role="listbox"]').find((el) => !el.closest("[hidden]"))],
  ["a question", () => { void confirm({ title: "Sure?" }); flush(); }, dialogOpen],
  ["the settings", palette({ settingsOpen: true }), dialogOpen],
  ["the about", palette({ aboutOpen: true }), dialogOpen],
  ["the update", palette({ update: true }), dialogOpen],
  ["the files", palette({ quickOpenOpen: true }), () => one(".quick-open-panel")],
  ["the commands", palette({ commandPaletteOpen: true }), () => one(".quick-open-panel")],
  ["the headings", palette({ symbolPaletteOpen: true }), () => one(".quick-open-panel")],
  ["the headings of the folder", palette({ workspaceSymbolPaletteOpen: true }), () => one(".quick-open-panel")],
  ["the search in files", palette({ findInFilesOpen: true }), () => one(".find-in-files-panel")],
  ["the help", palette({ shortcutsHelpOpen: true }), () => one(".shortcuts-help-panel")],
  ["a message with the focus", async () => {
    showToast({ title: "Saved" });
    flush();
    await settle();
    one('[data-slot="toast"]')!.focus();
  }, () => one('[data-slot="toast"]')],
];
let current: View | undefined;

describe("Escape with something over \"Add to chat\"", () => {
  it.each(LAYERS)("%s goes alone, and then the button", async (_name, openLayer, isOpen) => {
    const view = current = await mount();
    expect(behind(view)).toEqual(UNTOUCHED);
    await openLayer(view);
    flush();
    await waitFor(() => { flush(); expect(isOpen(), "the layer is open").toBeTruthy(); });
    await settle();
    expect(behind(view), "to open it changes nothing behind").toEqual(UNTOUCHED);

    await escape();
    await waitFor(() => { flush(); expect(isOpen(), "the layer is closed").toBeFalsy(); });
    expect(behind(view)).toEqual(UNTOUCHED);

    // The settings are still under their list.
    if (dialogOpen()) {
      await escape();
      await waitFor(() => { flush(); expect(dialogOpen()).toBeNull(); });
      expect(behind(view)).toEqual(UNTOUCHED);
    }
    await escape(document.body);
    expect(behind(view)).toEqual({ button: false, selected: [8, 8], bars: [true, true] });
  });

  it("the Escape of a word being written, at keyCode 229, is not for the layers; the next Escape is (MRK-245)", async () => {
    const view = current = await mount();
    await palette({ findInFilesOpen: true })(view);
    flush();
    await waitFor(() => { flush(); expect(one(".find-in-files-panel"), "the layer is open").toBeTruthy(); });
    await settle();
    // WebKit sends the last key after the composition ended: isComposing is
    // already false, and only keyCode 229 says whose key it is.
    const ev = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    Object.defineProperty(ev, "keyCode", { value: 229 });
    (document.activeElement ?? document.body).dispatchEvent(ev);
    flush();
    await settle();
    expect(one(".find-in-files-panel"), "the word kept its Escape").toBeTruthy();
    expect(behind(view)).toEqual(UNTOUCHED);
    await escape();
    await waitFor(() => { flush(); expect(one(".find-in-files-panel"), "the next Escape is answered").toBeNull(); });
  });

  /** A layer of the library listens on the window, and only since it opened. */
  const FLOATING = ["a menu of the bar of a pane", "the menu of a file in the tree", "the menu of a chat tab", "the history of the chats",
    "the models of the chat", "the hint of a button", "a question", "an enlarged image", "an enlarged diagram"];
  const floating = LAYERS.filter(([name]) => FLOATING.includes(name));

  it.each(floating)("%s goes alone also with the focus on no element, over the button and over the bars", async (_name, openLayer, isOpen) => {
    const view = current = await mount();
    for (const expected of [UNTOUCHED, { ...UNTOUCHED, button: false, selected: [8, 8] }]) {
      await openLayer(view);
      flush();
      await waitFor(() => { flush(); expect(isOpen(), "the layer is open").toBeTruthy(); });
      await settle();
      expect(behind(view)).toEqual(expected);
      await escape(document.body);
      await waitFor(() => { flush(); expect(isOpen(), "the layer is closed").toBeFalsy(); });
      expect(behind(view)).toEqual(expected);
      if (expected.button) await escape(document.body);
      (document.activeElement as HTMLElement | null)?.blur();
    }
    await escape(document.body);
    expect(behind(view).bars).toEqual([true, false]);
  });

  // The button was there first: its place in the queue is the last one at every key.
  it.each(LAYERS.slice(0, 2))("%s, opened again after an Escape, goes alone again", async (_name, openLayer, isOpen) => {
    const view = current = await mount();
    for (const time of ["first", "second"]) {
      await openLayer(view);
      flush();
      await waitFor(() => { flush(); expect(isOpen(), "the layer is open").toBeTruthy(); });
      await settle();
      await escape(document.body);
      await waitFor(() => { flush(); expect(isOpen(), "the layer is closed").toBeFalsy(); });
      expect(behind(view), `after the ${time} Escape`).toEqual(UNTOUCHED);
    }
  });

  it.each(LAYERS.slice(0, 2))("%s, with the focus still in a bar: the bar stays", async (_name, openLayer, isOpen) => {
    const view = current = await mount();
    editorOf().dispatch({ selection: { anchor: 0 } });
    flush();
    expect(button()).toBeNull();
    await openLayer(view);
    flush();
    for (const which of ["editor", "preview"]) {
      const field = paneAt().querySelector<HTMLInputElement>(`.search-overlay-${which} input`)!;
      field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: false, cancelable: true }));
      flush();
      expect(behind(view).bars).toEqual([true, true]);
    }
    expect(isOpen()).toBeTruthy();
    field().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    flush();
    expect(isOpen()).toBeFalsy();
    expect(behind(view).bars).toEqual([true, true]);
  });
  const field = () => paneAt().querySelector<HTMLInputElement>(".search-overlay-preview input")!;
});
