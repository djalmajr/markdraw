// MRK-219: the notice about a document that could not be saved.
//
// Everything here is the production graph: the real panes with real editors,
// tab actions, folder save, autosave, "Save and close" and exit, over a fake
// disk whose answers the test controls. happy-dom has no layout, so the narrow
// pane is only seen in the real app.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, createSignal, flush, For } from "solid-js";
import { cleanup, render } from "@solidjs/testing-library";
import { EditorView } from "@codemirror/view";
import type { FSEntry } from "@markdraw/core/types.ts";
import { switchLocale } from "@markdraw/i18n/solid";
import { runPaneTabsCloseGesture } from "../../../../apps/desktop/src/lib/close-unsaved-tabs.ts";
import { createFileAutosave } from "../../../../apps/desktop/src/lib/file-autosave.ts";
import { createFileLoader } from "../../../../apps/desktop/src/lib/file-loader.ts";
import { createFolder } from "../../../../apps/desktop/src/lib/folder.ts";
import { writeFile } from "../../../../apps/desktop/src/lib/fs.ts";
import { createQuit } from "../../../../apps/desktop/src/lib/quit.ts";
import { createSaveFailures, type SaveFailures } from "../../../../apps/desktop/src/lib/save-failure.ts";
import { createTabActions } from "../../../../apps/desktop/src/lib/tab-actions.ts";
import { FileWatcher } from "../../../../apps/desktop/src/lib/watcher.ts";
import { createAppState, type AppState } from "../composables/create-app-state.ts";
import { createPaneManager } from "../composables/create-pane-manager.ts";
import type { PaneStore } from "../composables/create-pane-store.ts";
import { PaneNotice, type DocumentNotice } from "./pane-notice.tsx";
import { PaneView } from "./pane-view.tsx";

vi.mock("./preview.tsx", () => ({ Preview: () => null }));
vi.mock("./editor-toolbar.tsx", () => ({ EditorToolbar: () => null }));
vi.mock("./content-toolbar.tsx", () => ({ ContentToolbar: () => null }));
vi.mock("./tab-bar.tsx", () => ({ TabBar: () => null, fromTabDndId: () => null }));
vi.mock("./empty-state.tsx", () => ({ EmptyState: () => null }));
vi.mock("../lib/dnd/index.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/dnd/index.ts")>(),
  useDroppable: () => ({ ref: () => {}, isDropTarget: () => false }),
}));

const ROOT = "/workspace";
const file = (name: string): FSEntry => ({ kind: "file", name, path: name });
const notes = file("notes.md");
const doc = file("doc.md");

const DENIED = "Permission denied (os error 13)";
const FULL = "No space left on device (os error 28)";
const GONE = "The file was renamed, moved or deleted before it was saved";
const deniedText = (name: string) =>
  `“${name}” could not be saved. The file or its folder is read-only, or you do not have permission to write there. Your text is still here.`;
const fullText = (name: string) =>
  `“${name}” could not be saved. There is no space left on the disk. Your text is still here.`;

const invoke = vi.fn<(command: string, args: Record<string, string>) => Promise<unknown>>();
let disk: Map<string, string>;
/** The answer of the disk to a write: a message refuses it. */
let refuse: (path: string, text: string) => string | null | Promise<string | null>;
/** What the person picks in the dialog of "Save a copy…". */
let picked: string | null;
let dialogs: Record<string, string | null>[];
const disposers: (() => Promise<void>)[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  switchLocale("en");
  vi.spyOn(console, "error").mockImplementation(() => {});
  disk = new Map([[`${ROOT}/notes.md`, "notes"], [`${ROOT}/doc.md`, "doc"]]);
  refuse = () => null;
  picked = null;
  dialogs = [];
  invoke.mockImplementation(async (command, args) => {
    switch (command) {
      case "read_dir":
        return [...disk.keys()].filter((path) => path.startsWith(`${args.path}/`)).map((path) => file(path.slice(args.path!.length + 1)));
      case "read_file": return disk.get(args.path!);
      case "write_file": {
        const refusal = await refuse(args.path!, args.content!);
        // As Tauri does with a command that returns Err(String).
        if (refusal) throw refusal;
        disk.set(args.path!, args.content!);
        return;
      }
      case "rename_file": {
        const [from, to] = [`${args.root}/${args.oldRelative}`, `${args.root}/${args.newRelative}`];
        for (const [path, text] of [...disk]) {
          if (path !== from && !path.startsWith(`${from}/`)) continue;
          disk.delete(path);
          disk.set(to + path.slice(from.length), text);
        }
        return;
      }
      case "save_file_dialog": dialogs.push(args); return picked;
      case "plugin:event|listen": return 1;
    }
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
    vi.restoreAllMocks();
    invoke.mockReset();
  }
});

const settle = async (ms = 0) => {
  for (let i = 0; i < 4; i += 1) { await vi.advanceTimersByTimeAsync(ms); flush(); }
};
/** Longer than the wait of the autosave, 1 s after the last edit. */
const autosave = () => settle(400);

async function mountApp() {
  const watcher = new FileWatcher(() => {});
  const toasts: string[] = [];
  const answers: ("confirm" | "deny" | "cancel")[] = [];
  const asked: string[][] = [];
  const app = createRoot((dispose) => {
    disposers.push(async () => { dispose(); await watcher.destroy(); });
    const manager: ReturnType<typeof createPaneManager> = createPaneManager({
      onTabSelected: (pane, tab) => { void actions.selectTab(pane, tab); },
    });
    const state: AppState = createAppState({
      paneManager: manager,
      getStoredTheme: () => "system",
      applyTheme: () => {},
      convertAdoc: async () => ({ html: "", frontmatter: null }),
      convertMarkdown: async ({ fileContent }) => ({ html: `<p>${fileContent}</p>`, frontmatter: null }),
      documentNotice: (rootId, path) => failures.noticeOf(rootId, path),
    });
    const [rootPaths, setRootPaths] = createSignal(new Map<string, string>());
    const loader = createFileLoader({ state, rootPaths, watcher });
    const actions: ReturnType<typeof createTabActions> = createTabActions({ state, rootPaths, ...loader });
    const failures: SaveFailures = createSaveFailures({
      panes: () => manager.panes(),
      rootPathOf: (rootId) => rootPaths().get(rootId),
      saveDocument: (rootId, path, pane) => folder.saveDocument(rootId, path, pane),
      saveAs: {
        pick: (defaultName) => invoke("save_file_dialog", { defaultName }) as Promise<string | null>,
        write: writeFile,
        tell: (text) => { toasts.push(text); },
        platform: "Linux x86_64",
      },
    });
    const ask = async (tabs: readonly { fileName: string }[]) => {
      asked.push(tabs.map((tab) => tab.fileName));
      return answers.shift() ?? "cancel";
    };
    const onFailure = (error: unknown, tab: { rootId: string; filePath: string }) => {
      if (!failures.reportClose(error, tab)) toasts.push(`toast: ${tab.filePath}`);
    };
    const folder: ReturnType<typeof createFolder> = createFolder({
      state, rootPaths, setRootPaths, watcher, saveFailures: failures,
      onRootClosed: actions.closeRootTabs, onFileRenamed: actions.renameOpenTab,
      confirmUnsavedRootClose: ask, onRootCloseSaveFailed: onFailure,
    });
    const exits: number[] = [];
    const leaving = createQuit({
      panes: manager.panes, activePane: manager.activePane, scratchHasContent: () => false,
      rootPathOf: (rootId) => rootPaths().get(rootId), rootNameOf: folder.getPathName,
      ask: async ({ files }) => (await ask(files)) === "confirm",
      isDialogOpen: () => false, showWindow: async () => {}, isInstalling: () => false,
      exit: async (code) => { exits.push(code); },
    });
    createFileAutosave(state, async () => { if (leaving.mayAutosave()) await folder.handleEditorSave(); }, () => {});
    const closeTab = (pane: PaneStore, id: string) => runPaneTabsCloseGesture({
      panes: manager.panes, originPane: pane, tabIds: [id],
      rootPathOf: (tab) => rootPaths().get(tab.rootId), rootNameOf: folder.getPathName,
      isDestinationless: () => false, scratchHasContent: () => false, reopenHistory: true,
      confirm: ask, reportSaveFailure: onFailure,
    });
    return { state, manager, actions, folder, leaving, closeTab, exits };
  });
  await app.folder.openFolderPath(ROOT);
  flush();
  render(() => (
    <For each={app.manager.panes()}>
      {(pane, i) => (
        <PaneView pane={pane} paneIndex={i()} isActive={i() === app.manager.activePaneIndex()} state={app.state}
          onActivate={() => app.manager.setActivePane(i())} />
      )}
    </For>
  ));
  return { ...app, toasts, answers, asked };
}
type App = Awaited<ReturnType<typeof mountApp>>;

const paneEl = (index = 0) => document.querySelector<HTMLElement>(`[data-pane-index="${index}"]`)!;
const strip = (index = 0) => paneEl(index).querySelector<HTMLElement>('[data-slot="pane-notice"]');
const noticeText = (index = 0) => strip(index)?.querySelector("p")?.textContent ?? null;
const button = (name: string, index = 0) =>
  [...strip(index)!.querySelectorAll("button")].find((el) => el.textContent === name)!;
const editor = (index = 0) => EditorView.findFromDOM(paneEl(index).querySelector<HTMLElement>(".cm-editor")!)!;

/** Waits for work that needs the timers to go on (a read, a conversion). */
async function done<T>(work: Promise<T>): Promise<T> {
  await settle(20);
  return work;
}

async function open(app: App, entry: FSEntry, pane = app.manager.activePane()) {
  await done(Promise.resolve(app.actions.openFile(entry, ROOT, true)));
  await settle();
  pane.setEditorMode("edit");
  await settle();
}
async function type(text: string, index = 0) {
  const view = editor(index);
  view.dispatch({ changes: { from: view.state.doc.length, insert: text }, userEvent: "input.type" });
  await settle();
}

/** `notes.md` open, edited, and refused by the disk at the autosave. */
async function failed(answer = DENIED) {
  const app = await mountApp();
  await open(app, notes);
  refuse = () => answer;
  await type("!");
  await autosave();
  return app;
}

describe("PaneNotice", () => {
  it("draws the text and the buttons it is given, and tells which pane was used", () => {
    const run = vi.fn();
    const pane = {} as PaneStore;
    const { container } = render(() => (
      <PaneNotice pane={pane} announce notice={{ text: () => "It changed.", actions: [{ label: () => "Reload", run }] }} />
    ));
    expect(container.querySelector('[role="alert"]')!.textContent).toBe("It changed.");
    const buttons = [...container.querySelectorAll("button")];
    expect(buttons.map((el) => [el.textContent, el.tabIndex, el.disabled])).toEqual([["Reload", 0, false]]);
    buttons[0]!.click();
    expect(run.mock.calls).toEqual([[pane]]);
  });

  it("keeps its elements, and so the focus, when another notice takes its place", () => {
    const notice = (text: string): DocumentNotice => ({ text: () => text, actions: [{ label: () => "Go", run: () => {} }] });
    const [current, setCurrent] = createSignal(notice("one"));
    const { container } = render(() => <PaneNotice pane={{} as PaneStore} announce notice={current()} />);
    const [alert, go] = [container.querySelector("p"), container.querySelector("button")!];
    go.focus();
    setCurrent(notice("two"));
    flush();
    expect(container.querySelector("p")).toBe(alert);
    expect(alert!.textContent).toBe("two");
    expect(document.activeElement).toBe(go);
  });
});

describe("a document that could not be saved", () => {
  it("shows one notice above the text, with the file, the reason and the way out", async () => {
    const app = await failed();
    expect(noticeText()).toBe(deniedText("notes.md"));
    expect([...strip()!.querySelectorAll("button")].map((el) => el.textContent)).toEqual(["Try again", "Save a copy…"]);
    expect(document.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(strip()!.nextElementSibling!.classList.contains("content-panels")).toBe(true);
    // The mark of the tab: the buffer is still not what the disk has.
    expect(app.manager.activePane().savedContent()).toBe("notes");
    expect(editor().state.doc.toString()).toBe("notes!");
    expect(app.toasts).toEqual([]);
  });

  it("the first notice leaves the focus in the text", async () => {
    const app = await mountApp();
    await open(app, notes);
    refuse = () => DENIED;
    editor().focus();
    await type("!");
    await autosave();
    expect(noticeText()).toBe(deniedText("notes.md"));
    expect(editor().hasFocus).toBe(true);
  });

  it("a save that works shows nothing", async () => {
    const app = await mountApp();
    await open(app, notes);
    await type("!");
    await autosave();
    expect(disk.get(`${ROOT}/notes.md`)).toBe("notes!");
    expect(strip()).toBeNull();
  });

  it("failing again touches nothing on the page and takes no focus; another reason changes the text", async () => {
    await failed();
    editor().focus();
    const writes = () => invoke.mock.calls.filter(([command]) => command === "write_file").length;
    const before = writes();
    const seen: MutationRecord[] = [];
    const observer = new MutationObserver((records) => seen.push(...records));
    observer.observe(strip()!.parentElement!, { childList: true });
    observer.observe(strip()!, { childList: true, subtree: true, characterData: true, attributes: true });
    await type("?");
    await autosave();
    expect(writes()).toBe(before + 1);
    expect([...seen, ...observer.takeRecords()]).toEqual([]);
    observer.disconnect();
    expect(editor().hasFocus).toBe(true);

    const alert = strip()!.querySelector("p");
    refuse = () => FULL;
    await type("?");
    await autosave();
    expect(noticeText()).toBe(fullText("notes.md"));
    expect(strip()!.querySelector("p")).toBe(alert);
    expect(editor().hasFocus).toBe(true);
  });

  it("the next save that works takes the notice away", async () => {
    await failed();
    refuse = () => null;
    await type("?");
    await autosave();
    expect(disk.get(`${ROOT}/notes.md`)).toBe("notes!?");
    expect(strip()).toBeNull();
  });

  it("goes away when the save works although the person typed more meanwhile", async () => {
    const app = await failed();
    const gate = Promise.withResolvers<string | null>();
    refuse = () => gate.promise;
    void app.folder.handleEditorSave();
    await type("?");
    gate.resolve(null);
    await settle();
    expect(app.manager.activePane().editorContent()).not.toBe(app.manager.activePane().savedContent());
    expect(strip()).toBeNull();
  });

  it("Try again saves, and the focus goes back to the text", async () => {
    await failed();
    refuse = () => null;
    button("Try again").focus();
    button("Try again").click();
    await settle();
    expect(disk.get(`${ROOT}/notes.md`)).toBe("notes!");
    expect(strip()).toBeNull();
    expect(editor().hasFocus).toBe(true);
  });

  it("in preview the focus goes to the preview, and one already elsewhere stays there", async () => {
    const app = await failed();
    app.manager.activePane().setEditorMode("preview");
    await settle();
    refuse = () => null;
    button("Try again").focus();
    button("Try again").click();
    await settle();
    expect(strip()).toBeNull();
    expect(document.activeElement).toBe(paneEl().querySelector(".content"));

    app.manager.activePane().setEditorMode("edit");
    await settle();
    refuse = () => DENIED;
    await type("?");
    await autosave();
    const outside = document.body.appendChild(document.createElement("input"));
    outside.focus();
    refuse = () => null;
    button("Try again").click();
    await settle();
    expect(strip()).toBeNull();
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it("the focus is not taken back from what got it when the notice left", async () => {
    const app = await failed();
    app.manager.activePane().setEditorMode("preview");
    await settle();
    const outside = document.body.appendChild(document.createElement("input"));
    button("Try again").focus();
    app.manager.activePane().setSelectedFile(null);
    flush();
    expect(strip()).toBeNull();
    outside.focus();
    await settle();
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it("Try again that fails keeps the notice and the focus on the button", async () => {
    await failed();
    const again = button("Try again");
    again.focus();
    again.click();
    await settle();
    expect(noticeText()).toBe(deniedText("notes.md"));
    expect(document.activeElement).toBe(again);
  });

  it("Save a copy writes the text elsewhere and leaves the document unsaved, with its notice", async () => {
    const app = await failed();
    refuse = (path) => (path.startsWith(ROOT) ? DENIED : null);
    picked = "/elsewhere/copy.md";
    button("Save a copy…").click();
    await settle();
    expect(dialogs).toEqual([{ defaultName: "notes.md" }]);
    expect(disk.get("/elsewhere/copy.md")).toBe("notes!");
    expect(noticeText()).toBe(deniedText("notes.md"));
    const pane = app.manager.activePane();
    expect([pane.editorContent(), pane.savedContent()]).toEqual(["notes!", "notes"]);
    expect(pane.tabs.tabs().map((tab) => tab.filePath)).toEqual(["notes.md"]);
    expect(app.toasts).toEqual([]);
  });

  it("a copy that fails is told apart from the document; a cancelled one says nothing", async () => {
    const app = await failed();
    button("Save a copy…").click();
    await settle();
    expect(app.toasts).toEqual([]);
    refuse = (path) => (path.startsWith(ROOT) ? DENIED : FULL);
    picked = "/elsewhere/copy.md";
    button("Save a copy…").click();
    await settle();
    expect(app.toasts).toEqual([fullText("copy.md")]);
    expect(noticeText()).toBe(deniedText("notes.md"));
  });

  it("a copy over the document itself is its save", async () => {
    const app = await failed();
    refuse = () => null;
    picked = `${ROOT}/notes.md`;
    button("Save a copy…").click();
    await settle();
    expect(disk.get(`${ROOT}/notes.md`)).toBe("notes!");
    expect(app.manager.activePane().savedContent()).toBe("notes!");
    expect(strip()).toBeNull();
  });

  it("follows the language", async () => {
    await failed();
    switchLocale("pt-BR");
    flush();
    expect(noticeText()).toBe("Não foi possível salvar “notes.md”. O arquivo ou a pasta é somente leitura, ou você não tem permissão para gravar ali. Seu texto continua aqui.");
    expect([...strip()!.querySelectorAll("button")].map((el) => el.textContent)).toEqual(["Tentar de novo", "Salvar uma cópia…"]);
  });
});

describe("the notice belongs to one document", () => {
  it("another tab does not show it, and it is there on the way back", async () => {
    const app = await failed();
    const first = app.manager.activePane().tabs.activeTabId()!;
    await open(app, doc);
    expect(strip()).toBeNull();
    refuse = (path) => (path.endsWith("notes.md") ? DENIED : null);
    await type("?");
    await autosave();
    expect(disk.get(`${ROOT}/doc.md`)).toBe("doc?");
    expect(strip()).toBeNull();
    await done(Promise.resolve(app.actions.activateTab(app.manager.activePane(), first)));
    await settle();
    expect(noticeText()).toBe(deniedText("notes.md"));
  });

  it("an answer that arrives after a change of tab is about the document that was saved", async () => {
    const app = await mountApp();
    await open(app, notes);
    const gate = Promise.withResolvers<string | null>();
    refuse = () => gate.promise;
    await type("!");
    await autosave();
    const first = app.manager.activePane().tabs.activeTabId()!;
    await open(app, doc);
    gate.resolve(DENIED);
    await settle();
    expect(strip()).toBeNull();
    await done(Promise.resolve(app.actions.activateTab(app.manager.activePane(), first)));
    await settle();
    expect(noticeText()).toBe(deniedText("notes.md"));
  });

  it("both panes show it, one is announced, and Try again works in the pane without the text", async () => {
    const app = await failed();
    app.manager.splitFromActive();
    flush();
    await open(app, notes);
    expect([noticeText(0), noticeText(1)]).toEqual([deniedText("notes.md"), deniedText("notes.md")]);
    expect(document.querySelectorAll('[role="alert"]')).toHaveLength(1);
    // The second pane read the file: it holds the text of the disk.
    expect(app.manager.panes()[1]!.editorContent()).toBe("notes");
    refuse = () => null;
    button("Try again", 1).click();
    await settle();
    expect(disk.get(`${ROOT}/notes.md`)).toBe("notes!");
    expect([strip(0), strip(1)]).toEqual([null, null]);
  });

  it("the pane that stays announces it when the first one shows another document", async () => {
    const app = await failed();
    app.manager.splitFromActive();
    flush();
    await open(app, notes);
    app.manager.setActivePane(0);
    flush();
    await open(app, doc);
    expect(strip(0)).toBeNull();
    expect(strip(1)!.querySelector('[role="alert"]')!.textContent).toBe(deniedText("notes.md"));
  });

  it("goes with the tab to the other pane, and back when the split closes", async () => {
    const app = await failed();
    app.actions.moveTab(app.manager.activePane().tabs.activeTabId()!, 0);
    await settle();
    expect(strip(0)).toBeNull();
    expect(noticeText(1)).toBe(deniedText("notes.md"));
    app.manager.collapseRightPane();
    await settle();
    // The tab comes back in the background of a pane that shows nothing.
    const [tab] = app.manager.activePane().tabs.tabs();
    await done(Promise.resolve(app.actions.activateTab(app.manager.activePane(), tab!.id)));
    expect(noticeText(0)).toBe(deniedText("notes.md"));
  });

  it("a closed tab forgets it: the document opened again and edited shows nothing until a save fails", async () => {
    const app = await failed();
    app.answers.push("deny");
    await app.closeTab(app.manager.activePane(), app.manager.activePane().tabs.activeTabId()!);
    await settle();
    await open(app, notes);
    await type("+");
    expect(strip()).toBeNull();
    await autosave();
    expect(noticeText()).toBe(deniedText("notes.md"));
  });

  it("a closed folder forgets it too", async () => {
    const app = await failed();
    app.answers.push("deny");
    expect(await app.folder.requestCloseRoot(ROOT)).toBe(true);
    await settle();
    await app.folder.openFolderPath(ROOT);
    await open(app, notes);
    await type("+");
    expect(strip()).toBeNull();
  });

  it("text put back as the disk has it needs no notice", async () => {
    await failed();
    const view = editor();
    view.dispatch({ changes: { from: view.state.doc.length - 1, to: view.state.doc.length }, userEvent: "delete.backward" });
    await settle();
    expect(strip()).toBeNull();
  });
});

describe("a rename and a save", () => {
  it("a save the rename refused shows no notice, and the next one uses the new name", async () => {
    const app = await mountApp();
    await open(app, notes);
    await type("!");
    const gate = Promise.withResolvers<string | null>();
    refuse = (path) => (path.endsWith("/notes.md") ? gate.promise : null);
    const saving = app.folder.handleEditorSave();
    await app.folder.handleRename(notes, ROOT, "renamed.md");
    gate.resolve(GONE);
    await saving;
    await settle();
    expect(app.manager.activePane().selectedFile()!.path).toBe("renamed.md");
    expect(strip()).toBeNull();
    await autosave();
    expect(disk.get(`${ROOT}/renamed.md`)).toBe("notes!");
    expect(strip()).toBeNull();
  });

  it("fs.ts refuses a save asked during the rename: no notice either", async () => {
    const app = await mountApp();
    await open(app, notes);
    await type("!");
    const renaming = app.folder.handleRename(notes, ROOT, "renamed.md");
    const saving = app.folder.handleEditorSave();
    await Promise.all([renaming, saving]);
    await settle();
    expect(invoke.mock.calls.filter(([command]) => command === "write_file")).toEqual([]);
    expect(strip()).toBeNull();
  });

  it("the notice follows the document to its new name", async () => {
    const app = await failed();
    await app.folder.handleRename(notes, ROOT, "renamed.md");
    await settle();
    expect(noticeText()).toBe(deniedText("renamed.md"));
    refuse = () => null;
    button("Try again").click();
    await settle();
    expect(disk.get(`${ROOT}/renamed.md`)).toBe("notes!");
    expect(strip()).toBeNull();
  });

  it("the notice follows the document when its folder is renamed", async () => {
    disk.set(`${ROOT}/docs/deep.md`, "deep");
    const app = await mountApp();
    await open(app, { kind: "file", name: "deep.md", path: "docs/deep.md" });
    refuse = () => DENIED;
    await type("!");
    await autosave();
    await app.folder.handleRename({ kind: "directory", name: "docs", path: "docs", children: [] }, ROOT, "papers");
    await settle();
    expect(noticeText()).toBe(deniedText("deep.md"));
    refuse = () => null;
    button("Try again").click();
    await settle();
    expect(disk.get(`${ROOT}/papers/deep.md`)).toBe("deep!");
    expect(strip()).toBeNull();
  });

  it("a failure that arrives after the rename is about the document with its new name", async () => {
    const app = await mountApp();
    await open(app, notes);
    await type("!");
    const gate = Promise.withResolvers<string | null>();
    refuse = () => gate.promise;
    void app.folder.handleEditorSave();
    await app.folder.handleRename(notes, ROOT, "renamed.md");
    gate.resolve(FULL);
    await settle();
    expect(noticeText()).toBe(fullText("renamed.md"));
  });
});

describe("the other ways to save say it once", () => {
  it("Save and close of the shown tab: the notice, no toast, and the tab stays", async () => {
    const app = await mountApp();
    await open(app, notes);
    refuse = () => DENIED;
    await type("!");
    app.answers.push("confirm");
    await app.closeTab(app.manager.activePane(), app.manager.activePane().tabs.activeTabId()!);
    await settle();
    expect(noticeText()).toBe(deniedText("notes.md"));
    expect(app.toasts).toEqual([]);
    expect(app.manager.activePane().tabs.tabs()).toHaveLength(1);
  });

  it("Save and close of a tab nobody sees: a toast, and the notice when it is shown", async () => {
    const app = await mountApp();
    await open(app, notes);
    refuse = () => DENIED;
    await type("!");
    const hidden = app.manager.activePane().tabs.activeTabId()!;
    await open(app, doc);
    app.answers.push("confirm");
    await app.closeTab(app.manager.activePane(), hidden);
    await settle();
    expect(app.toasts).toEqual(["toast: notes.md"]);
    expect(strip()).toBeNull();
    await done(Promise.resolve(app.actions.activateTab(app.manager.activePane(), hidden)));
    await settle();
    expect(noticeText()).toBe(deniedText("notes.md"));
  });

  it("different texts in two panes are not a failure of the disk: the toast as before, no notice", async () => {
    const app = await mountApp();
    await open(app, notes);
    app.manager.splitFromActive();
    flush();
    await open(app, notes);
    await type("A", 0);
    await type("B", 1);
    app.answers.push("confirm");
    await app.closeTab(app.manager.panes()[1]!, app.manager.panes()[1]!.tabs.activeTabId()!);
    await settle();
    expect(app.toasts).toEqual(["toast: notes.md"]);
    expect([strip(0), strip(1)]).toEqual([null, null]);
  });

  it("closing the folder: the notice, no toast, and the folder stays", async () => {
    const app = await mountApp();
    await open(app, notes);
    refuse = () => DENIED;
    await type("!");
    app.answers.push("confirm");
    expect(await app.folder.requestCloseRoot(ROOT)).toBe(false);
    await settle();
    expect(noticeText()).toBe(deniedText("notes.md"));
    expect(app.toasts).toEqual([]);
  });

  it("quitting asks as before and adds no notice; one that was there goes when the exit saves", async () => {
    const app = await mountApp();
    await open(app, notes);
    refuse = () => DENIED;
    await type("!");
    const quitting = app.leaving.quit();
    await settle(600);
    await quitting;
    expect(app.asked).toEqual([["notes.md"]]);
    expect(app.exits).toEqual([]);
    expect(strip()).toBeNull();

    await type("?");
    await autosave();
    expect(noticeText()).toBe(deniedText("notes.md"));
    refuse = () => null;
    const again = app.leaving.quit();
    await settle(600);
    await again;
    expect(app.exits).toEqual([0]);
    expect(strip()).toBeNull();
  });
});
