// MRK-410: the piece that "Add to chat" takes follows the document the text
// was selected in — its name, its lines, its folder — even when another pane
// is the one in use when the person clicks. The editor and the preview, the
// scrub of the secrets of that document, and the gone case, which never puts
// the name of another document on the piece.
import { flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@solidjs/testing-library";
import { EditorView } from "@codemirror/view";
import type { FSEntry } from "@markdraw/core/types.ts";
import type { EditorMode, PaneStore } from "../composables/create-pane-store.ts";
import { createAppState, type AppState } from "../composables/create-app-state.ts";
import { buildContextPreamble } from "../composables/ai-context.ts";
import { AppShell } from "./app-shell.tsx";

// happy-dom dispatches `selectionchange` inside the change of the selection; a
// real browser queues it, and so does this.
let relaying = false;
const queueSelectionChange = (event: Event) => {
  if (relaying) return;
  event.stopImmediatePropagation();
  queueMicrotask(() => {
    relaying = true;
    document.dispatchEvent(new Event("selectionchange"));
    relaying = false;
  });
};

beforeEach(() => {
  localStorage.clear();
  document.addEventListener("selectionchange", queueSelectionChange, true);
  vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(() => {});
  vi.spyOn(EditorView.prototype, "coordsAtPos").mockReturnValue({ left: 1, right: 2, top: 1, bottom: 2 });
});
afterEach(() => {
  cleanup();
  document.removeEventListener("selectionchange", queueSelectionChange, true);
  window.getSelection()?.removeAllRanges();
  vi.restoreAllMocks();
  localStorage.clear();
});

const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, 200));
  flush();
};

function openIn(pane: PaneStore, name: string, rootId: string, text: string, mode: EditorMode) {
  const file: FSEntry = { name, path: name, kind: "file" };
  pane.tabs.openTab(file, rootId);
  flush();
  pane.setSelectedFile(file);
  pane.setSelectedRootId(rootId);
  pane.setEditorContent(text);
  pane.setSavedContent(text);
  pane.setHtml(`<p>${text}</p>`);
  pane.setEditorMode(mode);
  flush();
}

async function mount(opts: { scrub?: (text: string, document: string, at?: number) => string } = {}) {
  let state!: AppState;
  const noop = () => {};
  render(() => {
    state = createAppState({
      applyTheme: noop,
      convertAdoc: async () => ({ html: "", frontmatter: null }),
      convertMarkdown: async ({ fileContent }) => ({ html: `<p>${fileContent}</p>`, frontmatter: null }),
      getStoredTheme: () => "system",
      ...(opts.scrub ? { scrubSelection: opts.scrub } : {}),
    });
    return (
      <AppShell
        state={state} showToolbar hasRoot showEditorTabs showNavButtons={false} showSidebar={false}
        toolbarFilePath="note0.md" toolbarRootName="vault"
        onGoBack={noop} onGoForward={noop} onLoadFile={noop} onOpenFolder={noop}
      />
    );
  });
  const manager = state.paneManager;
  manager.splitFromActive();
  flush();
  openIn(manager.panes()[0]!, "note0.md", "/vault", "left secret PANEA left", "split");
  openIn(manager.panes()[1]!, "note1.md", "/other", "right PANEB right", "split");
  manager.setActivePane(0);
  await settle();
  return { state, manager, panes: manager.panes() };
}

const paneAt = (index = 0) => document.querySelector<HTMLElement>(`[data-pane-index="${index}"]`)!;
const editorOf = (index = 0) => EditorView.findFromDOM(paneAt(index).querySelector<HTMLElement>(".cm-editor")!)!;
const button = () => document.querySelector<HTMLElement>(".selection-popover-btn");
const chip = (state: AppState) => state.aiContextItems().at(-1);

function selectInEditor(index = 0) {
  editorOf(index).dispatch({ selection: { anchor: 0, head: 11 } });
  flush();
}
function selectInPreview(index = 0) {
  const paragraph = paneAt(index).querySelector(".doc-body p")!;
  const range = document.createRange();
  range.selectNodeContents(paragraph);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  fireEvent.mouseUp(paragraph);
  flush();
}

async function clickAdd() {
  await waitFor(() => { flush(); expect(button()).not.toBeNull(); });
  fireEvent.click(button()!);
  flush();
  await settle();
}

describe("Add to chat names the document of the selection (MRK-410)", () => {
  it("an editor selection of the pane not in use keeps its name, lines and folder", async () => {
    const { state, manager } = await mount();
    selectInEditor(0);
    manager.setActivePane(1);
    flush();
    await clickAdd();
    const item = chip(state)!;
    expect(item.kind).toBe("selection");
    expect(item.label).toBe("note0.md:1-1");
    expect(item.path).toBe("note0.md");
    expect(item.rootId).toBe("/vault");
  });

  it("a preview selection of the pane not in use keeps its name and folder", async () => {
    const { state, manager } = await mount();
    selectInPreview(0);
    manager.setActivePane(1);
    flush();
    await clickAdd();
    const item = chip(state)!;
    expect(item.label).toBe("note0.md:sel");
    expect(item.path).toBe("note0.md");
    expect(item.rootId).toBe("/vault");
  });

  it("the same path in two open folders: the piece says which folder", async () => {
    const { state, manager } = await mount();
    // The same file name and path in both panes, in different folders.
    openIn(manager.panes()[1]!, "note0.md", "/other", "other text here", "split");
    flush();
    selectInEditor(0);
    manager.setActivePane(1);
    flush();
    await clickAdd();
    expect(chip(state)!.rootId).toBe("/vault");
  });

  it("the same words of two documents are two pieces, each with its own name", async () => {
    const { state, manager } = await mount();
    openIn(manager.panes()[1]!, "note1.md", "/other", "left secret PANEA left", "split");
    selectInPreview(0);
    await clickAdd();
    manager.setActivePane(1);
    flush();
    selectInPreview(1);
    await clickAdd();
    expect(state.aiContextItems().map((item) => [item.label, item.rootId])).toEqual([["note0.md:sel", "/vault"], ["note1.md:sel", "/other"]]);
  });

  it("the same place of the same path in two folders is two pieces", async () => {
    const { state, manager } = await mount();
    openIn(manager.panes()[1]!, "note0.md", "/other", "other text here", "split");
    selectInEditor(0);
    await clickAdd();
    manager.setActivePane(1);
    flush();
    selectInEditor(1);
    await clickAdd();
    expect(state.aiContextItems().map((item) => [item.content, item.rootId])).toEqual([["left secret", "/vault"], ["other text ", "/other"]]);
  });

  it("the secrets are looked for in the text of the document of the selection", async () => {
    const scrub = vi.fn((text: string, document: string) =>
      // A secret only the text around it of ITS document reveals.
      document.includes("PANEA") ? text.replace("secret", "[redacted]") : text
    );
    const { state, manager } = await mount({ scrub });
    selectInEditor(0); // "left secret" — pane 0, whose text says PANEA
    manager.setActivePane(1);
    flush();
    await clickAdd();
    expect(scrub).toHaveBeenCalled();
    expect(chip(state)!.content).toBe("left [redacted]");
  });

  it("the document gone at the click: no name of another document on the piece", async () => {
    const { state, manager } = await mount();
    manager.setActivePane(1);
    flush();
    selectInEditor(1); // pane 1 is the one in use: the popover shows
    const info = state.selectionPopover();
    expect(info, "the button is on the screen").not.toBeNull();
    manager.setActivePane(0);
    flush();
    // Its tab closes. The effects also take the button — the click that
    // answers in the race is one already dispatched: the production handler
    // with the selection the button had on the screen, tab already gone.
    const tabId = manager.panes()[1]!.tabs.activeTabId()!;
    manager.panes()[1]!.tabs.closeTab(tabId);
    flush();
    expect(state.selectionPopover(), "the button goes with the document").toBeNull();
    const { doc, ...sel } = info!;
    state.addSelectionToContext(sel, doc);
    flush();
    const item = chip(state);
    // The choice taken is nameless: no file name, no folder — never the name
    // of another document (the pane in use says note0.md).
    expect(item, "the click answers").toBeDefined();
    expect(item!.label).toBe("selection:1-1");
    expect(item!.path).toBeUndefined();
    expect(item!.rootId).toBeUndefined();
  });
});

// MRK-121-9: a piece taken from a tab without a name is the text itself. It
// stays in the conversation when that tab closes, and the sent message carries
// it as a nameless piece, with no file to point at.
describe("the piece of a draft tab that closes (MRK-121-9)", () => {
  it("survives the close and rides the message as the text of a nameless piece", async () => {
    const { state, manager } = await mount();
    const pane = manager.panes()[0]!;
    // The "+" draft tab: an open tab with no file behind it, as the host
    // opens it — content of its own, no file selected.
    pane.tabs.openTab({ name: "", path: "", kind: "file" }, "/vault");
    pane.setSelectedFile(null);
    pane.setEditorContent("held words in the draft");
    pane.setSavedContent("held words in the draft");
    flush();
    // The popover capture of the draft, as the editor takes it (MRK-410),
    // answered by the real popover handler.
    const doc = state.selectionDocOf(pane);
    state.setSelectionPopover({ from: 0, to: 10, text: "held words", left: 1, bottom: 2, doc });
    // The browser build stages signal writes until flush.
    flush();
    state.addSelectionContextFromPopover();
    flush();
    expect(state.selectionPopover(), "the answer clears the popover").toBeNull();
    const item = chip(state);
    expect(item, "the click answers").toBeDefined();
    expect(item!.content).toBe("held words");
    expect(item!.path).toBeUndefined();

    // The draft tab closes. The piece stays in the conversation: it is the
    // text that was selected, not a pointer to the tab.
    pane.tabs.closeTab(pane.tabs.activeTabId()!);
    flush();
    expect(chip(state)?.content).toBe("held words");

    // What the send attaches (create-app-state.ts:1546): the captured text
    // under a nameless source, with no path to a file that is gone.
    const preamble = buildContextPreamble(state.aiContextItems())!;
    expect(preamble).toContain('<context kind="selection" source="selection:1-1">');
    expect(preamble).toContain("held words");
    expect(preamble).not.toContain("path=");
  });
});
