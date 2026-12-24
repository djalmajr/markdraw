// MRK-161: collapsing the split must leave every merged tab showing its own
// text in the editor, and typing must only add to that text.
//
// The defect: the Editor's document came from the tab's SAVED content; the
// unsaved text reached it only through the undo-history entry of that pane and
// tab. The collapse gave the survivor the buffer but no entry, so the editor
// showed the saved text (empty for a draft) and the next keystroke published
// it over the real buffer; autosave then wrote the loss to disk.
//
// Everything here is the production graph: the real pane manager, app state,
// PaneViews with real CodeMirror editors, tab actions, folder save and
// autosave, over a fake disk.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, createSignal, flush, For } from "solid-js";
import { cleanup, render } from "@solidjs/testing-library";
import { redo, redoDepth, undo, undoDepth } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import type { FSEntry } from "@markdraw/core/types.ts";
import { createFileAutosave } from "../../../../apps/desktop/src/lib/file-autosave.ts";
import { createFileLoader } from "../../../../apps/desktop/src/lib/file-loader.ts";
import { createFolder } from "../../../../apps/desktop/src/lib/folder.ts";
import { SCRATCH_ROOT_ID } from "../../../../apps/desktop/src/lib/scratch.ts";
import { createTabActions } from "../../../../apps/desktop/src/lib/tab-actions.ts";
import { FileWatcher } from "../../../../apps/desktop/src/lib/watcher.ts";
import { PaneView } from "../components/pane-view.tsx";
import { createAppState, type AppState } from "./create-app-state.ts";
import { createPaneManager } from "./create-pane-manager.ts";
import type { PaneStore } from "./create-pane-store.ts";

vi.mock("../components/preview.tsx", () => ({ Preview: () => null }));
vi.mock("../components/editor-toolbar.tsx", () => ({ EditorToolbar: () => null }));
vi.mock("../components/content-toolbar.tsx", () => ({ ContentToolbar: () => null }));
vi.mock("../components/tab-bar.tsx", () => ({ TabBar: () => null, fromTabDndId: () => null }));
vi.mock("../components/empty-state.tsx", () => ({ EmptyState: () => null }));
vi.mock("../lib/dnd/index.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/dnd/index.ts")>(),
  useDroppable: () => ({ ref: () => {}, isDropTarget: () => false }),
}));

const ROOT = "/workspace";
const file = (name: string): FSEntry => ({ kind: "file", name, path: name });
const notes = file("notes.md");
const doc = file("doc.md");
const other = file("other.md");
const image = file("picture.png");
const draft: FSEntry = { kind: "file", name: "Untitled-1.md", path: "scratch://Untitled-1.md" };

const invoke = vi.fn<(command: string, args: Record<string, unknown>) => Promise<unknown>>();
let disk: Map<string, string>;
const disposers: (() => Promise<void>)[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  disk = new Map([["notes.md", "notes on disk"], ["doc.md", "doc on disk"], ["other.md", "other on disk"]]
    .map(([path, text]) => [`${ROOT}/${path}`, text!]));
  invoke.mockImplementation(async (command, args) => {
    if (command === "read_dir") return [notes, doc, other, image];
    if (command === "read_file") return disk.get(String(args.path));
    if (command === "write_file") disk.set(String(args.path), String(args.content));
    if (command === "plugin:event|listen") return 1;
  });
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke, transformCallback: () => 1 });
  vi.stubGlobal("__TAURI_EVENT_PLUGIN_INTERNALS__", { unregisterListener: vi.fn() });
});

afterEach(async () => {
  try {
    cleanup();
    for (const dispose of disposers.splice(0)) await dispose();
    vi.clearAllTimers();
  } finally {
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    invoke.mockReset();
  }
});

/** The real app graph with both panes on screen. */
async function mountPanes() {
  const watcher = new FileWatcher(() => {});
  const app = createRoot((dispose) => {
    disposers.push(async () => {
      dispose();
      await watcher.destroy();
    });
    const manager: ReturnType<typeof createPaneManager> = createPaneManager({
      onTabSelected: (pane, tab) => { void actions.selectTab(pane, tab); },
    });
    const state: AppState = createAppState({
      paneManager: manager,
      getStoredTheme: () => "system",
      applyTheme: () => {},
      convertAdoc: async () => ({ html: "", frontmatter: null }),
      convertMarkdown: async ({ fileContent, readFile }) => {
        const include = /\{(.+?)\}/.exec(fileContent)?.[1];
        const text = include ? `${fileContent} = ${await readFile?.(include)}` : fileContent;
        return { html: `<p>${text}</p>`, frontmatter: null };
      },
    });
    const [rootPaths, setRootPaths] = createSignal(new Map<string, string>());
    const loader = createFileLoader({ state, rootPaths, watcher });
    const actions: ReturnType<typeof createTabActions> = createTabActions({
      state, rootPaths, syncWatcher: loader.syncWatcher,
      loadTabContent: loader.loadTabContent, loadFileContent: loader.loadFileContent,
    });
    const folder = createFolder({
      state, rootPaths, setRootPaths, watcher,
      onRootClosed: actions.closeRootTabs, onFileRenamed: actions.renameOpenTab,
    });
    createFileAutosave(state, folder.handleEditorSave, () => {});
    return { state, manager, actions, folder };
  });
  await app.folder.openFolderPath(ROOT);
  flush();
  render(() => (
    <For each={app.manager.panes()}>
      {(pane, i) => (
        <PaneView
          pane={pane}
          paneIndex={i()}
          isActive={i() === app.manager.activePaneIndex()}
          state={app.state}
          onActivate={() => app.manager.setActivePane(i())}
        />
      )}
    </For>
  ));
  return app;
}
type App = Awaited<ReturnType<typeof mountPanes>>;

const editorOf = (pane: PaneStore, app: App): EditorView => {
  const index = app.manager.panes().indexOf(pane);
  const el = document.querySelector<HTMLElement>(`[data-pane-index="${index}"] .cm-editor`);
  expect(el, `pane ${index} has an editor`).not.toBeNull();
  return EditorView.findFromDOM(el!)!;
};
const shown = (pane: PaneStore, app: App) => editorOf(pane, app).state.doc.toString();
/** One user edit: `text` at the end of the document on screen. */
function type(pane: PaneStore, app: App, text: string) {
  const view = editorOf(pane, app);
  view.dispatch({ changes: { from: view.state.doc.length, insert: text }, userEvent: "input.type" });
  flush();
}

/** What opening a file (or starting a draft) leaves in the pane. */
function open(pane: PaneStore, entry: FSEntry, saved?: string) {
  const scratch = entry.path.startsWith("scratch://");
  const text = saved ?? (scratch ? "" : disk.get(`${ROOT}/${entry.path}`)!);
  const rootId = scratch ? SCRATCH_ROOT_ID : ROOT;
  pane.tabs.snapshotActiveTab();
  const id = pane.tabs.openTab(entry, rootId);
  pane.setSelectedFile(entry);
  pane.setSelectedRootId(rootId);
  pane.setHtml("");
  pane.setFrontmatter(null);
  pane.setEditorContent(text);
  pane.setSavedContent(text);
  pane.setEditorMode("edit");
  flush();
  return id;
}

function split(app: App) {
  const pane = app.manager.splitFromActive()!;
  flush();
  return pane;
}
function collapse(app: App, focus: 0 | 1 = 0) {
  app.manager.setActivePane(focus);
  flush();
  app.manager.collapseRightPane();
  flush();
  expect(app.manager.panes()).toHaveLength(1);
}
function activate(app: App, tabId: string) {
  void app.actions.activateTab(app.manager.activePane(), tabId);
  flush();
}
const tabFor = (pane: PaneStore, entry: FSEntry) => pane.tabs.tabs().filter((tab) => tab.filePath === entry.path);

describe("collapse: a merged tab shows its own text and typing adds to it (MRK-161)", () => {
  const cases = [draft, doc].flatMap((entry) => ["clean", "unsaved"].flatMap((edit) =>
    ["active", "background"].flatMap((place) => ([0, 1] as const).map((focus) => ({ entry, edit, place, focus, name: entry.name })))));

  it.each(cases)("$name, $edit, $place tab of the closing pane, focus on pane $focus", async ({ entry, edit, place, focus }) => {
    const app = await mountPanes();
    const survivor = app.manager.panes()[0]!;
    open(survivor, notes);
    const closing = split(app);
    open(closing, entry);
    const before = entry === draft ? "" : "doc on disk";
    const text = edit === "unsaved" ? `${before} typed` : before;
    if (edit === "unsaved") type(closing, app, " typed");
    if (place === "background") open(closing, other);

    collapse(app, focus);
    expect(shown(survivor, app)).toBe("notes on disk");
    const merged = tabFor(survivor, entry);
    expect(merged).toHaveLength(1);
    activate(app, merged[0]!.id);
    expect(shown(survivor, app)).toBe(text);

    type(survivor, app, "X");
    expect(shown(survivor, app)).toBe(`${text}X`);
    expect(survivor.editorContent()).toBe(`${text}X`);
    await vi.advanceTimersByTimeAsync(1500);
    if (entry === doc) expect(disk.get(`${ROOT}/doc.md`)).toBe(`${text}X`);
    expect(disk.get(`${ROOT}/notes.md`)).toBe("notes on disk");
    expect(disk.get(`${ROOT}/other.md`)).toBe("other on disk");
    // The other document of the pane is untouched.
    activate(app, tabFor(survivor, notes)[0]!.id);
    expect(shown(survivor, app)).toBe("notes on disk");
    activate(app, merged[0]!.id);
    expect(shown(survivor, app)).toBe(`${text}X`);
  });
});

/** Undo until nothing is left; every document seen on the way. */
function undoAll(view: EditorView): string[] {
  const seen: string[] = [];
  while (undoDepth(view.state) > 0) {
    undo(view);
    flush();
    seen.push(view.state.doc.toString());
  }
  return seen;
}
/** CodeMirror joins edits made within half a second into one undo step. */
const pause = () => vi.advanceTimersByTimeAsync(600);

describe("collapse: a file both panes hold (MRK-161)", () => {
  it.each(["active", "background"] as const)("the unsaved text moves into the survivor's clean %s tab, with the closing tab's own undo steps", async (place) => {
    const app = await mountPanes();
    const survivor = app.manager.panes()[0]!;
    const id = open(survivor, doc);
    // The survivor's copy has undo steps of its own, and is clean again.
    type(survivor, app, " survivor");
    await vi.advanceTimersByTimeAsync(1500);
    expect(disk.get(`${ROOT}/doc.md`)).toBe("doc on disk survivor");
    if (place === "background") open(survivor, notes);
    const closing = split(app);
    open(closing, doc);
    type(closing, app, " one");
    await pause();
    type(closing, app, " two");

    collapse(app);
    if (place === "background") activate(app, id);
    expect(tabFor(survivor, doc)).toHaveLength(1);
    expect(shown(survivor, app)).toBe("doc on disk survivor one two");
    type(survivor, app, "X");
    expect(survivor.editorContent()).toBe("doc on disk survivor one twoX");
    await vi.advanceTimersByTimeAsync(1500);
    expect(disk.get(`${ROOT}/doc.md`)).toBe("doc on disk survivor one twoX");
    const seen = undoAll(editorOf(survivor, app));
    expect(seen.at(-1)).toBe("doc on disk survivor");
    expect(seen).toContain("doc on disk survivor one");
  });

  it("text moved without undo steps into the survivor's active tab leaves nothing of the survivor's to undo", async () => {
    const app = await mountPanes();
    const survivor = app.manager.panes()[0]!;
    open(survivor, doc);
    type(survivor, app, " survivor");
    await vi.advanceTimersByTimeAsync(1500);
    const closing = split(app);
    // A background tab whose unsaved text never went through this pane's editor.
    const moved = closing.tabs.openTab(doc, ROOT, { background: true });
    closing.tabs.updateTabContent(moved, {
      editorContent: "text from elsewhere", savedContent: "doc on disk survivor", editorMode: "edit",
    });
    flush();
    collapse(app);
    expect(shown(survivor, app)).toBe("text from elsewhere");
    expect(undoDepth(editorOf(survivor, app).state)).toBe(0);
    type(survivor, app, "X");
    expect(survivor.editorContent()).toBe("text from elsewhereX");
  });

  it("two different unsaved versions stay in two tabs, each with its own text and undo steps", async () => {
    const app = await mountPanes();
    const survivor = app.manager.panes()[0]!;
    const own = open(survivor, doc);
    type(survivor, app, " left");
    const closing = split(app);
    open(closing, doc);
    type(closing, app, " right");
    collapse(app);

    const twin = tabFor(survivor, doc).find((tab) => tab.id !== own)!;
    expect(shown(survivor, app)).toBe("doc on disk left");
    activate(app, twin.id);
    expect(shown(survivor, app)).toBe("doc on disk right");
    type(survivor, app, "X");
    expect(survivor.editorContent()).toBe("doc on disk rightX");
    expect(undoAll(editorOf(survivor, app)).at(-1)).toBe("doc on disk");
    activate(app, own);
    expect(shown(survivor, app)).toBe("doc on disk left");
    expect(undoAll(editorOf(survivor, app))).toEqual(["doc on disk"]);
  });
});

describe("collapse: undo, repeated collapses and work in flight (MRK-161)", () => {
  it("undo and redo act on the merged draft only, through its own steps", async () => {
    const app = await mountPanes();
    const survivor = app.manager.panes()[0]!;
    const own = open(survivor, notes);
    type(survivor, app, " mine");
    const closing = split(app);
    open(closing, draft);
    type(closing, app, "one");
    await pause();
    type(closing, app, " two");
    collapse(app);

    // The document on screen keeps its own steps through the collapse.
    expect(shown(survivor, app)).toBe("notes on disk mine");
    expect(undoDepth(editorOf(survivor, app).state)).toBe(1);

    activate(app, tabFor(survivor, draft)[0]!.id);
    const view = editorOf(survivor, app);
    undo(view);
    flush();
    expect(shown(survivor, app)).toBe("one");
    expect(survivor.editorContent()).toBe("one");
    redo(view);
    flush();
    expect(shown(survivor, app)).toBe("one two");
    expect(redoDepth(view.state)).toBe(0);
    // All the way back is the draft as it was created, and redo returns.
    expect(undoAll(view)).toEqual(["one", ""]);
    redo(view);
    redo(view);
    flush();
    expect(survivor.editorContent()).toBe("one two");

    activate(app, own);
    expect(shown(survivor, app)).toBe("notes on disk mine");
    expect(undoAll(editorOf(survivor, app))).toEqual(["notes on disk"]);
  });

  it("text deleted in the survivor's document cannot be undone into the merged one", async () => {
    const app = await mountPanes();
    const survivor = app.manager.panes()[0]!;
    open(survivor, notes);
    const closing = split(app);
    // A tab with no undo steps to bring along.
    const id = closing.tabs.openTab(doc, ROOT, { background: true });
    closing.tabs.updateTabContent(id, { editorContent: "doc elsewhere", savedContent: "doc on disk", editorMode: "edit" });
    flush();
    collapse(app);
    editorOf(survivor, app).dispatch({ changes: { from: 0, to: 6 }, userEvent: "delete.selection" });
    flush();
    expect(shown(survivor, app)).toBe("on disk");
    activate(app, tabFor(survivor, doc)[0]!.id);
    undo(editorOf(survivor, app));
    flush();
    expect(shown(survivor, app)).toBe("doc elsewhere");
    expect(survivor.editorContent()).toBe("doc elsewhere");
  });

  it("collapse, split again and collapse again keeps both rounds of text", async () => {
    const app = await mountPanes();
    const survivor = app.manager.panes()[0]!;
    open(survivor, notes);
    const first = split(app);
    open(first, draft);
    type(first, app, "round one");
    collapse(app);
    const second = split(app);
    open(second, doc);
    type(second, app, " round two");
    collapse(app, 1);
    activate(app, tabFor(survivor, draft)[0]!.id);
    expect(shown(survivor, app)).toBe("round one");
    activate(app, tabFor(survivor, doc)[0]!.id);
    expect(shown(survivor, app)).toBe("doc on disk round two");
    type(survivor, app, "X");
    expect(survivor.editorContent()).toBe("doc on disk round twoX");
    activate(app, tabFor(survivor, draft)[0]!.id);
    type(survivor, app, "X");
    expect(survivor.editorContent()).toBe("round oneX");
  });

  it("lands in a pane whose active tab has no text editor", async () => {
    const app = await mountPanes();
    const survivor = app.manager.panes()[0]!;
    open(survivor, image, "");
    const closing = split(app);
    open(closing, draft);
    type(closing, app, "typed");
    collapse(app);
    activate(app, tabFor(survivor, draft)[0]!.id);
    expect(shown(survivor, app)).toBe("typed");
    type(survivor, app, "X");
    expect(survivor.editorContent()).toBe("typedX");
  });

  it("a conversion still waiting at the collapse lands in the merged tab, not in the survivor's document", async () => {
    const app = await mountPanes();
    const survivor = app.manager.panes()[0]!;
    open(survivor, notes);
    survivor.setHtml("<p>notes preview</p>");
    const closing = split(app);
    open(closing, draft);
    type(closing, app, "typed");
    collapse(app);
    await vi.advanceTimersByTimeAsync(400);
    flush();
    expect(tabFor(survivor, draft)[0]!.html).toBe("<p>typed</p>");
    expect(survivor.html()).toBe("<p>notes preview</p>");
    activate(app, tabFor(survivor, draft)[0]!.id);
    expect(survivor.html()).toBe("<p>typed</p>");
  });

  it("the include reader follows the merged tab: its next conversion still reads the include", async () => {
    const app = await mountPanes();
    const survivor = app.manager.panes()[0]!;
    open(survivor, notes);
    const closing = split(app);
    open(closing, doc);
    app.state.registerReader(closing, ROOT, "doc.md", { readFile: async (path) => `included ${path}` });
    type(closing, app, " {part.md}");
    collapse(app);
    activate(app, tabFor(survivor, doc)[0]!.id);
    type(survivor, app, "!");
    await vi.advanceTimersByTimeAsync(400);
    flush();
    expect(survivor.html()).toBe("<p>doc on disk {part.md}! = included part.md</p>");
  });

  it("an autosave still writing at the collapse leaves every text where it belongs", async () => {
    const app = await mountPanes();
    const survivor = app.manager.panes()[0]!;
    open(survivor, notes);
    const closing = split(app);
    open(closing, doc);
    const write = Promise.withResolvers<void>();
    const answer = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command, args) => {
      if (command === "write_file") await write.promise;
      return answer(command, args);
    });
    type(closing, app, " saved");
    await vi.advanceTimersByTimeAsync(1000);
    expect(invoke.mock.calls.filter(([command]) => command === "write_file")).toHaveLength(1);
    collapse(app, 1);
    write.resolve();
    await vi.advanceTimersByTimeAsync(10);
    flush();
    expect(disk.get(`${ROOT}/doc.md`)).toBe("doc on disk saved");
    expect(shown(survivor, app)).toBe("notes on disk");
    expect(survivor.savedContent()).toBe("notes on disk");
    activate(app, tabFor(survivor, doc)[0]!.id);
    expect(shown(survivor, app)).toBe("doc on disk saved");
    type(survivor, app, "X");
    await vi.advanceTimersByTimeAsync(1500);
    expect(disk.get(`${ROOT}/doc.md`)).toBe("doc on disk savedX");
    expect(disk.get(`${ROOT}/notes.md`)).toBe("notes on disk");
  });
});

describe("other ways a tab gets a buffer the editor did not type (MRK-161 sweep)", () => {
  it("a draft reopened after closing shows the text it was closed with", async () => {
    const app = await mountPanes();
    const pane = app.manager.panes()[0]!;
    open(pane, notes);
    const id = open(pane, draft);
    type(pane, app, "typed");
    activate(app, tabFor(pane, notes)[0]!.id);
    pane.tabs.closeTab(id);
    flush();
    pane.tabs.reopenClosedTab();
    flush();
    expect(pane.editorContent()).toBe("typed");
    expect(shown(pane, app)).toBe("typed");
    type(pane, app, "X");
    expect(pane.editorContent()).toBe("typedX");
  });

  it("a draft closed while it is on screen reopens with the text typed since it was opened", async () => {
    const app = await mountPanes();
    const pane = app.manager.panes()[0]!;
    open(pane, notes);
    const id = open(pane, draft);
    type(pane, app, "typed");
    pane.tabs.closeTab(id);
    flush();
    pane.tabs.reopenClosedTab();
    flush();
    expect(shown(pane, app)).toBe("typed");
  });

  it.each(["new pane", "existing pane"] as const)("a tab moved to a %s keeps unsaved text that has no undo entry", async (target) => {
    const app = await mountPanes();
    const source = app.manager.panes()[0]!;
    open(source, notes);
    const id = source.tabs.openTab(doc, ROOT, { background: true });
    source.tabs.updateTabContent(id, { editorContent: "unsaved elsewhere", savedContent: "doc on disk", editorMode: "edit" });
    flush();
    if (target === "existing pane") {
      open(split(app), other);
      app.manager.setActivePane(0);
      flush();
    }
    app.actions.moveTab(id, 0);
    flush();
    const pane = app.manager.panes()[1]!;
    expect(shown(pane, app)).toBe("unsaved elsewhere");
    type(pane, app, "X");
    expect(pane.editorContent()).toBe("unsaved elsewhereX");
  });

  it("a renamed tab keeps its unsaved text in the editor, active or background", async () => {
    const app = await mountPanes();
    const pane = app.manager.panes()[0]!;
    open(pane, doc);
    type(pane, app, " typed");
    app.actions.renameOpenTab(pane, ROOT, "doc.md", file("renamed.md"));
    flush();
    expect(shown(pane, app)).toBe("doc on disk typed");
    open(pane, notes);
    app.actions.renameOpenTab(pane, ROOT, "renamed.md", file("again.md"));
    flush();
    activate(app, tabFor(pane, file("again.md"))[0]!.id);
    expect(shown(pane, app)).toBe("doc on disk typed");
    expect(undoAll(editorOf(pane, app))).toEqual(["doc on disk"]);
  });

  it("a background tab saved by someone else keeps the newer text it holds", async () => {
    const app = await mountPanes();
    const pane = app.manager.panes()[0]!;
    const id = open(pane, doc);
    type(pane, app, " typed");
    open(pane, notes);
    // handleEditorSave (folder.ts) and the close gesture write only the saved
    // side of the record when the tab is no longer on screen.
    pane.tabs.updateTabContent(id, { savedContent: "doc on" });
    flush();
    activate(app, id);
    expect(shown(pane, app)).toBe("doc on disk typed");
    type(pane, app, "X");
    expect(pane.editorContent()).toBe("doc on disk typedX");
  });

  it("text typed while the save is being written stays in the editor when the save ends", async () => {
    const app = await mountPanes();
    const pane = app.manager.panes()[0]!;
    open(pane, doc);
    const write = Promise.withResolvers<void>();
    const answer = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command, args) => {
      if (command === "write_file") await write.promise;
      return answer(command, args);
    });
    type(pane, app, " a");
    await vi.advanceTimersByTimeAsync(1000);
    type(pane, app, "b");
    write.resolve();
    await vi.advanceTimersByTimeAsync(10);
    flush();
    expect(pane.savedContent()).toBe("doc on disk a");
    expect(shown(pane, app)).toBe("doc on disk ab");
    type(pane, app, "c");
    expect(pane.editorContent()).toBe("doc on disk abc");
  });
});
