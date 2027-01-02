// MRK-219: the notice about a document that could not be saved.
//
// Everything here is the production graph: the real panes with real editors,
// tab actions, folder save, autosave, "Save and close" and exit, over a fake
// disk whose answers the test controls. happy-dom has no layout, so the narrow
// pane is only seen in the real app.
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, createSignal, flush, For } from "solid-js";
import { cleanup, render } from "@solidjs/testing-library";
import { undo as undoEdit } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import type { FSEntry } from "@markdraw/core/types.ts";
import { switchLocale } from "@markdraw/i18n/solid";
import { runPaneTabsCloseGesture } from "../../../../apps/desktop/src/lib/close-unsaved-tabs.ts";
import { createOwnWrites } from "../../../../apps/desktop/src/lib/external-reload.ts";
import { createFileAutosave } from "../../../../apps/desktop/src/lib/file-autosave.ts";
import { createFileLoader } from "../../../../apps/desktop/src/lib/file-loader.ts";
import { createFolder } from "../../../../apps/desktop/src/lib/folder.ts";
import { writeFile } from "../../../../apps/desktop/src/lib/fs.ts";
import { createQuit } from "../../../../apps/desktop/src/lib/quit.ts";
import { SCRATCH_ROOT_ID } from "../../../../apps/desktop/src/lib/scratch.ts";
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
let picked: string | null | Promise<string>;
let dialogs: Record<string, string | null>[];
const disposers: (() => Promise<void>)[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  // The real hash is made outside of the clock of the test, and a busy computer delays it.
  vi.spyOn(crypto.subtle, "digest").mockImplementation(async (_algorithm, data) =>
    new Uint8Array(createHash("sha256").update(data as Uint8Array).digest()).buffer);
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
      case "reply_link_destination":
        return { exists: disk.has((args as unknown as { links: string[] }).links[0]!), folder: false, looked: true };
      case "read_file":
        if (!disk.has(args.path!)) throw "No such file or directory (os error 2)";
        return disk.get(args.path!);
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
      case "trash_path": disk.delete(`${args.root}/${args.relative}`); return;
      case "move_path": {
        const [from, to] = [`${args.srcRoot}/${args.srcRelative}`, `${args.dstRoot}/${args.dstRelative}`];
        disk.set(to, disk.get(from)!);
        disk.delete(from);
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

async function mountApp(platform = "Linux x86_64") {
  const watcher = new FileWatcher(() => {});
  const toasts: string[] = [];
  type Answer = "confirm" | "deny" | "cancel";
  /** What the person answers to each question, in order. A promise is a question
   *  that stays open. */
  const answers: (Answer | Promise<Answer>)[] = [];
  const install = { running: false };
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
      documentNotice: (pane) => failures.noticeOf(pane),
    });
    const [rootPaths, setRootPaths] = createSignal(new Map<string, string>());
    const ownWrites = createOwnWrites();
    const loader = createFileLoader({ state, rootPaths, watcher, ownWrites, lookAtDisk: (path) => { void folder.lookAtDisk(path); }, reading: (path) => folder.reading(path) });
    const actions: ReturnType<typeof createTabActions> = createTabActions({ state, rootPaths, ...loader });
    const failures: SaveFailures = createSaveFailures({
      panes: () => manager.panes(),
      rootPathOf: (rootId) => rootPaths().get(rootId),
      saveTab: (tab) => folder.saveTab(tab),
      keepText: (tab) => folder.keepText(tab),
      useDiskText: (tab) => folder.useDiskText(tab),
      isInTrash: (tab) => folder.isInTrash(tab),
      editOrder: (tab) => editOrder(tab),
      saveAs: {
        pick: (defaultName) => invoke("save_file_dialog", { defaultName }) as Promise<string | null>,
        write: writeFile,
        tell: (text) => { toasts.push(text); },
        platform,
      },
    });
    const ask = async (tabs: readonly { fileName: string }[]) => {
      asked.push(tabs.map((tab) => tab.fileName));
      return answers.shift() ?? "cancel";
    };
    const onFailure = (error: unknown, tab: { rootId: string; filePath: string; content: string }) => {
      if (!failures.reportClose(error, tab)) toasts.push(`toast: ${tab.filePath}`);
    };
    const folder: ReturnType<typeof createFolder> = createFolder({
      state, rootPaths, setRootPaths, watcher, saveFailures: failures,
      confirmDropText: async (name) => { asked.push([`drop ${name}`]); return (await (answers.shift() ?? "cancel")) === "confirm"; },
      onRootClosed: actions.closeRootTabs, onFileRenamed: actions.renameOpenTab,
      confirmUnsavedRootClose: ask, onRootCloseSaveFailed: onFailure,
    });
    const exits: number[] = [];
    const leaving = createQuit({
      chats: { flush: async () => {} },
      panes: manager.panes, activePane: manager.activePane, scratchHasContent: () => false,
      editOrder: (target) => editOrder(target),
      rootPathOf: (rootId) => rootPaths().get(rootId), rootNameOf: folder.getPathName,
      disk: folder.documentDisk,
      ask: async ({ files }) => (await ask(files)) === "confirm",
      isDialogOpen: () => false, showWindow: async () => {}, isInstalling: () => install.running,
      exit: async (code) => { exits.push(code); },
    });
    const { editOrder }: ReturnType<typeof createFileAutosave> = createFileAutosave(state, async (target) => { if (leaving.mayAutosave(target)) await folder.handleEditorSave(target); }, () => {}, {
      writes: ownWrites, rootPath: (rootId) => (rootId ? rootPaths().get(rootId) : undefined),
    }, (target) => !leaving.mayAutosave(target) || folder.keepsFromAutosave(target), folder.handleTabMoved);
    const closeTab = (pane: PaneStore, ...ids: string[]) => runPaneTabsCloseGesture({
      panes: manager.panes, originPane: pane, tabIds: ids,
      rootPathOf: (tab) => rootPaths().get(tab.rootId), rootNameOf: folder.getPathName,
      isDestinationless: () => false, scratchHasContent: () => false,
      confirm: ask, reportSaveFailure: onFailure, disk: folder.documentDisk,
    });
    return { state, manager, actions, folder, leaving, closeTab, exits, loader };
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
  return { ...app, toasts, answers, asked, install };
}
type App = Awaited<ReturnType<typeof mountApp>>;

const paneEl = (index = 0) => document.querySelector<HTMLElement>(`[data-pane-index="${index}"]`)!;
const strip = (index = 0) => paneEl(index).querySelector<HTMLElement>('[data-slot="pane-notice"]');
const noticeText = (index = 0) => strip(index)?.querySelector("p")?.textContent ?? null;
const button = (name: string, index = 0) =>
  [...strip(index)!.querySelectorAll("button")].find((el) => el.textContent === name)!;
const buttons = (index = 0) => [...strip(index)!.querySelectorAll("button")].map((el) => el.textContent);
/** What the notice offers when somebody else changed the file. */
const CHOICES = ["Keep my text", "Use the one on disk", "Save a copy…"];
const editor = (index = 0) => EditorView.findFromDOM(paneEl(index).querySelector<HTMLElement>(".cm-editor")!)!;

/** Waits for work that needs the timers to go on (a read, a conversion). */
async function done<T>(work: Promise<T>): Promise<T> {
  await settle(20);
  return work;
}

async function open(app: App, entry: FSEntry, pane = app.manager.activePane(), root = ROOT) {
  await done(Promise.resolve(app.actions.openFile(entry, root, true)));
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
async function failed(answer = DENIED, platform?: string) {
  const app = await mountApp(platform);
  await open(app, notes);
  refuse = () => answer;
  await type("!");
  await autosave();
  return app;
}

/** `notes.md` in both panes, which are left with the text of the disk in the
 *  second one. */
async function bothPanes(app: App) {
  app.manager.splitFromActive();
  flush();
  await open(app, notes);
}
const focusPane = async (app: App, index: number) => { app.manager.setActivePane(index); await settle(); };
const isUnsaved = (app: App, index: number) => {
  const pane = app.manager.panes()[index]!;
  return pane.editorContent() !== pane.savedContent();
};
/** The event of the watcher for a file, until its work ends. */
const changed = async (app: App, path = `${ROOT}/notes.md`) => {
  let over = false;
  const work = app.loader.handleWatcherChange([path], "recursive").finally(() => { over = true; });
  // The echo of our write waits for the preview.
  for (let i = 0; i < 40 && !over; i += 1) await settle(5);
  if (!over) throw new Error(`The event of ${path} did not end`);
  await work;
  await settle();
};
const showTab = async (app: App, pane: PaneStore, id: string) => {
  await done(Promise.resolve(app.actions.activateTab(pane, id)));
  await settle();
};

describe("PaneNotice", () => {
  it("draws the text and the buttons it is given, and runs the one that is pressed", () => {
    const run = vi.fn();
    const { container } = render(() => (
      <PaneNotice announce notice={{ text: () => "It changed.", actions: [{ label: () => "Reload", run }] }} />
    ));
    expect(container.querySelector('[role="alert"]')!.textContent).toBe("It changed.");
    const buttons = [...container.querySelectorAll("button")];
    expect(buttons.map((el) => [el.textContent, el.tabIndex, el.disabled])).toEqual([["Reload", 0, false]]);
    buttons[0]!.click();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("keeps its elements, and so the focus, when another notice takes its place", () => {
    const notice = (text: string): DocumentNotice => ({ text: () => text, actions: [{ label: () => "Go", run: () => {} }] });
    const [current, setCurrent] = createSignal(notice("one"));
    const { container } = render(() => <PaneNotice announce notice={current()} />);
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
    const answer = Promise.withResolvers<void>();
    const real = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command, args) => {
      if (command === "rename_file") await answer.promise;
      return real(command, args);
    });
    const renaming = app.folder.handleRename(notes, ROOT, "renamed.md");
    const saving = app.folder.handleEditorSave();
    await settle();
    answer.resolve();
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
    await settle();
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

  it("Save and close fails after the person typed more: the notice is about the text that is there", async () => {
    const app = await mountApp();
    await open(app, notes);
    await type("!");
    const gate = Promise.withResolvers<string | null>();
    refuse = () => gate.promise;
    app.answers.push("confirm");
    const closing = app.closeTab(app.manager.activePane(), app.manager.activePane().tabs.activeTabId()!);
    await settle();
    await type("?");
    gate.resolve(DENIED);
    await closing;
    await settle();
    expect(noticeText()).toBe(deniedText("notes.md"));
    expect(app.toasts).toEqual([]);
  });

  it("Save and close fails for one text while the other pane got another: only the written text has the notice", async () => {
    const app = await mountApp();
    await open(app, notes);
    await bothPanes(app);
    await type("!", 0);
    await type("!", 1);
    const gate = Promise.withResolvers<string | null>();
    refuse = () => gate.promise;
    const [first] = app.manager.panes();
    app.answers.push("confirm");
    const closing = app.closeTab(first!, first!.tabs.activeTabId()!);
    await settle();
    await type("?", 1);
    gate.resolve(DENIED);
    await closing;
    await settle();
    expect([noticeText(0), noticeText(1)]).toEqual([deniedText("notes.md"), null]);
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
    await done(app.leaving.quit());
    expect(app.asked).toEqual([["notes.md"]]);
    expect(app.exits).toEqual([]);
    expect(strip()).toBeNull();

    // The person stays: the autosave goes on, and tells.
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

describe("one document in two panes: each pane tells about its own text", () => {
  it("the failure of the older text says nothing about the newer one, which was not tried yet (MRK-269)", async () => {
    const app = await failed();
    await bothPanes(app);
    await type("?", 1);
    expect([noticeText(0), noticeText(1)]).toEqual([deniedText("notes.md"), null]);
    await autosave();
    expect([noticeText(0), noticeText(1)]).toEqual([deniedText("notes.md"), deniedText("notes.md")]);
    expect(buttons(1)).toEqual(["Try again", "Save a copy…"]);
  });

  it("the older text that was never tried tells the failure of the newer one, until it is the newer (MRK-269)", async () => {
    const app = await mountApp();
    await open(app, notes);
    await bothPanes(app);
    refuse = () => DENIED;
    await type("!", 0);
    await focusPane(app, 1);
    await type("?", 1);
    await autosave();
    expect([noticeText(0), noticeText(1)]).toEqual([deniedText("notes.md"), deniedText("notes.md")]);
    expect([buttons(0), buttons(1)]).toEqual([["Save a copy…"], ["Try again", "Save a copy…"]]);

    await focusPane(app, 0);
    await type("!");
    expect([noticeText(0), noticeText(1)]).toEqual([null, deniedText("notes.md")]);
    await autosave();
    expect(buttons(0)).toEqual(["Try again", "Save a copy…"]);
  });

  it("the file renamed: the older text goes on telling the failure, with the new name (MRK-269)", async () => {
    const app = await mountApp();
    await open(app, notes);
    await bothPanes(app);
    refuse = () => DENIED;
    await type("!", 0);
    await focusPane(app, 1);
    await type("?", 1);
    await autosave();
    await app.folder.handleRename(notes, ROOT, "renamed.md");
    await settle();
    expect([noticeText(0), noticeText(1)]).toEqual([deniedText("renamed.md"), deniedText("renamed.md")]);
    expect([buttons(0), buttons(1)]).toEqual([["Save a copy…"], ["Try again", "Save a copy…"]]);
  });

  it("the other pane, whose text is on the disk, shows nothing", async () => {
    const app = await failed();
    await bothPanes(app);
    expect(app.manager.panes()[1]!.editorContent()).toBe("notes");
    expect([noticeText(0), noticeText(1)]).toEqual([deniedText("notes.md"), null]);
    expect(strip(0)!.querySelector('[role="alert"]')).not.toBeNull();
  });

  it("the text of one pane failed, the other one is typed and saved: the notice stays with the text that is not on the disk", async () => {
    const app = await failed();
    await bothPanes(app);
    refuse = () => null;
    await type("B", 1);
    await autosave();
    expect(disk.get(`${ROOT}/notes.md`)).toBe("notesB");
    expect([noticeText(0), noticeText(1)]).toEqual([deniedText("notes.md"), null]);
    button("Try again", 0).click();
    await settle();
    expect(disk.get(`${ROOT}/notes.md`)).toBe("notes!");
    expect([strip(0), strip(1)]).toEqual([null, null]);
  });

  for (const pressed of [0, 1]) {
    it(`both texts failed, Try again in pane ${pressed + 1} saves the text of that pane, and the other keeps its notice`, async () => {
      const app = await failed();
      await bothPanes(app);
      await type("B", 1);
      await autosave();
      expect([noticeText(0), noticeText(1)]).toEqual([deniedText("notes.md"), deniedText("notes.md")]);
      refuse = () => null;
      button("Try again", pressed).click();
      await settle();
      expect(disk.get(`${ROOT}/notes.md`)).toBe(["notes!", "notesB"][pressed]);
      const other = 1 - pressed;
      expect(strip(pressed)).toBeNull();
      expect(noticeText(other)).toBe(deniedText("notes.md"));
      expect([isUnsaved(app, pressed), isUnsaved(app, other)]).toEqual([false, true]);
    });

    it(`both texts failed, Save a copy in pane ${pressed + 1} writes the text of that pane`, async () => {
      const app = await failed();
      await bothPanes(app);
      await type("B", 1);
      await autosave();
      refuse = () => null;
      picked = "/elsewhere/copy.md";
      button("Save a copy…", pressed).click();
      await settle();
      expect(disk.get("/elsewhere/copy.md")).toBe(["notes!", "notesB"][pressed]);
    });
  }

  it("the text that failed is in a hidden tab, and the other pane saves: the notice is there when the tab is shown", async () => {
    const app = await failed();
    const [first] = app.manager.panes();
    const hidden = first!.tabs.activeTabId()!;
    await open(app, doc);
    await bothPanes(app);
    refuse = () => null;
    await type("B", 1);
    await autosave();
    expect(disk.get(`${ROOT}/notes.md`)).toBe("notesB");
    expect([strip(0), strip(1)]).toEqual([null, null]);
    await showTab(app, first!, hidden);
    expect(noticeText(0)).toBe(deniedText("notes.md"));
  });

  for (const order of [["failed", "saved"], ["saved", "failed"]] as const) {
    it(`a failure of one and a success of the other, answered ${order.join(" then ")}: only the failed text has the notice`, async () => {
      const app = await mountApp();
      await open(app, notes);
      await bothPanes(app);
      const [a, b] = [Promise.withResolvers<string | null>(), Promise.withResolvers<string | null>()];
      refuse = (_path, text) => (text === "notesA" ? a.promise : b.promise);
      await type("A", 0);
      await focusPane(app, 0);
      void app.folder.handleEditorSave();
      await type("B", 1);
      await focusPane(app, 1);
      void app.folder.handleEditorSave();
      for (const answer of order) {
        if (answer === "failed") a.resolve(FULL); else b.resolve(null);
        await settle();
      }
      expect([noticeText(0), noticeText(1)]).toEqual([fullText("notes.md"), null]);
    });
  }

  it("the same text refused in both: heard once, and saving it in one pane is enough", async () => {
    const app = await failed();
    await bothPanes(app);
    await type("!", 1);
    await autosave();
    expect([noticeText(0), noticeText(1)]).toEqual([deniedText("notes.md"), deniedText("notes.md")]);
    expect(document.querySelectorAll('[role="alert"]')).toHaveLength(1);
    refuse = () => null;
    button("Try again", 0).click();
    await settle();
    expect(disk.get(`${ROOT}/notes.md`)).toBe("notes!");
    expect([strip(0), strip(1)]).toEqual([null, null]);
  });

  it("the pane that failed closes while the other one is saving the same text: the notice waits there for the answer", async () => {
    const app = await failed();
    await bothPanes(app);
    const gate = Promise.withResolvers<string | null>();
    refuse = () => gate.promise;
    await type("!", 1);
    await autosave();
    const [first] = app.manager.panes();
    app.answers.push("deny");
    await app.closeTab(first!, first!.tabs.activeTabId()!);
    await settle();
    expect([noticeText(0), noticeText(1)]).toEqual([null, deniedText("notes.md")]);
    gate.resolve(null);
    await settle();
    expect(strip(1)).toBeNull();
  });

  it("the refused text got more, and the other pane saves the refused one: the notice stays with the text that is not on the disk", async () => {
    const app = await failed();
    const [first] = app.manager.panes();
    const tabId = first!.tabs.activeTabId()!;
    await type("?", 0);
    await open(app, doc);
    await bothPanes(app);
    refuse = () => null;
    await type("!", 1);
    await autosave();
    expect(disk.get(`${ROOT}/notes.md`)).toBe("notes!");
    await showTab(app, first!, tabId);
    expect(first!.editorContent()).toBe("notes!?");
    expect([noticeText(0), noticeText(1)]).toEqual([deniedText("notes.md"), null]);
  });

  it("the same text saved in one pane before the other one failed with it: the later failure stays", async () => {
    const app = await mountApp();
    await open(app, notes);
    await bothPanes(app);
    const gates = [Promise.withResolvers<string | null>(), Promise.withResolvers<string | null>()];
    const answers = gates.map((gate) => gate.promise);
    refuse = () => answers.shift()!;
    const slow = refuse;
    refuse = () => DENIED;
    for (const index of [0, 1]) {
      await type("!", index);
      await focusPane(app, index);
      await app.folder.handleEditorSave();
      await settle();
    }
    refuse = slow;
    // The Save command would wait for the save of the other pane.
    for (const index of [0, 1]) { button("Try again", index).click(); await settle(); }
    gates[1]!.resolve(FULL);
    await settle();
    gates[0]!.resolve(null);
    await settle();
    expect([noticeText(0), noticeText(1)]).toEqual([null, fullText("notes.md")]);
  });

  it("two reasons are both heard", async () => {
    const app = await failed();
    await bothPanes(app);
    refuse = () => FULL;
    await type("B", 1);
    await autosave();
    expect([...document.querySelectorAll('[role="alert"]')].map((el) => el.textContent))
      .toEqual([deniedText("notes.md"), fullText("notes.md")]);
  });

  it("closing the copy that failed forgets it, although the other pane has a text not saved yet", async () => {
    const app = await failed();
    await bothPanes(app);
    await type("B", 1);
    const [first, second] = app.manager.panes();
    app.answers.push("deny");
    await app.closeTab(first!, first!.tabs.activeTabId()!);
    await settle();
    expect(isUnsaved(app, 1)).toBe(true);
    expect([strip(0), strip(1)]).toEqual([null, null]);
    expect(second!.editorContent()).toBe("notesB");
  });

  it("closing the copy that is on the disk leaves the notice of the other", async () => {
    const app = await failed();
    await bothPanes(app);
    const second = app.manager.panes()[1]!;
    await app.closeTab(second, second.tabs.activeTabId()!);
    await settle();
    expect(noticeText(0)).toBe(deniedText("notes.md"));
  });

  it("closing the split keeps the notice of the text that failed in the pane that closes", async () => {
    const app = await mountApp();
    await open(app, notes);
    await bothPanes(app);
    refuse = () => DENIED;
    await type("B", 1);
    await autosave();
    expect([noticeText(0), noticeText(1)]).toEqual([null, deniedText("notes.md")]);
    app.manager.collapseRightPane();
    await settle();
    expect(app.manager.panes()[0]!.editorContent()).toBe("notesB");
    expect(noticeText(0)).toBe(deniedText("notes.md"));
    // Its text is known by the pane now, not only by what it says.
    await type("?", 0);
    expect(noticeText(0)).toBe(deniedText("notes.md"));
  });

  it("the file open through a folder and through its parent: each copy keeps its own notice, and the same text saved through one is enough", async () => {
    disk.set(`${ROOT}/docs/deep.md`, "deep");
    const app = await mountApp();
    await open(app, { kind: "file", name: "deep.md", path: "docs/deep.md" });
    refuse = () => DENIED;
    await type("A", 0);
    await autosave();
    app.manager.splitFromActive();
    flush();
    await app.folder.openFolderPath(`${ROOT}/docs`);
    await open(app, file("deep.md"), app.manager.activePane(), `${ROOT}/docs`);
    refuse = () => null;
    await type("B", 1);
    await autosave();
    expect(disk.get(`${ROOT}/docs/deep.md`)).toBe("deepB");
    expect([noticeText(0), noticeText(1)]).toEqual([deniedText("deep.md"), null]);
    const view = editor(1);
    view.dispatch({ changes: { from: 4, to: 5, insert: "A" }, userEvent: "input.type" });
    await settle();
    await autosave();
    expect(disk.get(`${ROOT}/docs/deep.md`)).toBe("deepA");
    expect([strip(0), strip(1)]).toEqual([null, null]);
  });
});

describe("what changes while the dialog of Save a copy is open", () => {
  /** `notes.md` failed, the disk works again, and the dialog is open. */
  async function asking() {
    const app = await failed();
    refuse = () => null;
    const answer = Promise.withResolvers<string>();
    picked = answer.promise;
    button("Save a copy…").click();
    await settle();
    expect(dialogs).toHaveLength(1);
    const pane = app.manager.activePane();
    const pick = async (path: string) => { answer.resolve(path); await settle(); };
    return { app, pane, tabId: pane.tabs.activeTabId()!, pick };
  }

  it("renamed, and the old name is picked: a copy with the old name, and the document stays unsaved", async () => {
    const { app, pick } = await asking();
    await app.folder.handleRename(notes, ROOT, "renamed.md");
    await settle();
    await pick(`${ROOT}/notes.md`);
    expect(disk.get(`${ROOT}/notes.md`)).toBe("notes!");
    expect(disk.get(`${ROOT}/renamed.md`)).toBe("notes");
    expect(noticeText()).toBe(deniedText("renamed.md"));
  });

  it("renamed, and the new name is picked: it is the save of the document", async () => {
    const { app, pick } = await asking();
    await app.folder.handleRename(notes, ROOT, "renamed.md");
    await settle();
    await pick(`${ROOT}/renamed.md`);
    expect(disk.get(`${ROOT}/renamed.md`)).toBe("notes!");
    expect(isUnsaved(app, 0)).toBe(false);
    expect(strip()).toBeNull();
  });

  for (const place of [`${ROOT}/notes.md`, "/elsewhere/copy.md"]) {
    it(`closed with Discard, and ${place} is picked: the text is written there`, async () => {
      const { app, pane, tabId, pick } = await asking();
      app.answers.push("deny");
      await app.closeTab(pane, tabId);
      await settle();
      expect(pane.tabs.tabs()).toHaveLength(0);
      await pick(place);
      expect(disk.get(place)).toBe("notes!");
      expect(app.toasts).toEqual([]);
    });
  }

  it("closed with Discard, and the place refuses the text: a message", async () => {
    const { app, pane, tabId, pick } = await asking();
    app.answers.push("deny");
    await app.closeTab(pane, tabId);
    await settle();
    refuse = () => FULL;
    await pick(`${ROOT}/notes.md`);
    expect(app.toasts).toEqual([fullText("notes.md")]);
  });

  it("its folder closed, and its own file picked: the text is written there", async () => {
    const { app, pick } = await asking();
    app.answers.push("deny");
    await app.folder.requestCloseRoot(ROOT);
    await settle();
    await pick(`${ROOT}/notes.md`);
    expect(disk.get(`${ROOT}/notes.md`)).toBe("notes!");
  });

  it("closed, with another text of the document in the other pane: the text of the button is written, not that one", async () => {
    const { app, pane, tabId, pick } = await asking();
    await bothPanes(app);
    refuse = () => DENIED;
    await type("B", 1);
    app.answers.push("deny");
    await app.closeTab(pane, tabId);
    await settle();
    refuse = () => null;
    await pick(`${ROOT}/notes.md`);
    expect(disk.get(`${ROOT}/notes.md`)).toBe("notes!");
    expect(app.manager.panes()[1]!.editorContent()).toBe("notesB");
  });

  it("another tab shown, and its own file picked: the text of the document is written, and no other", async () => {
    const { app, pane, tabId, pick } = await asking();
    await open(app, doc);
    await pick(`${ROOT}/notes.md`);
    expect([disk.get(`${ROOT}/notes.md`), disk.get(`${ROOT}/doc.md`)]).toEqual(["notes!", "doc"]);
    await showTab(app, pane, tabId);
    expect(strip()).toBeNull();
  });

  it("another tab shown, and its own file refuses again: a message, because the notice is not on the screen", async () => {
    const { app, pick } = await asking();
    await open(app, doc);
    refuse = () => FULL;
    await pick(`${ROOT}/notes.md`);
    expect(app.toasts).toEqual([fullText("notes.md")]);
  });

  it("its own file refuses again with the notice on the screen: the notice tells, once", async () => {
    const { app, pick } = await asking();
    refuse = () => FULL;
    await pick(`${ROOT}/notes.md`);
    expect(noticeText()).toBe(fullText("notes.md"));
    expect(app.toasts).toEqual([]);
  });

  it("its own file is taken away by a rename during the write: a message", async () => {
    const { app, pick } = await asking();
    refuse = () => GONE;
    await pick(`${ROOT}/notes.md`);
    expect(app.toasts).toEqual([
      "“notes.md” could not be saved. The system answered: The file was renamed, moved or deleted before it was saved. Your text is still here.",
    ]);
  });

  for (const place of [`${ROOT}/notes.md`, "/elsewhere/copy.md"]) {
    it(`deleted, and ${place} is picked: the text of the notice is written there`, async () => {
      const { app, pick } = await asking();
      await app.folder.handleDelete(notes, ROOT);
      await settle();
      expect(disk.has(`${ROOT}/notes.md`)).toBe(false);
      await pick(place);
      expect(disk.get(place)).toBe("notes!");
      expect(app.toasts).toEqual([]);
    });
  }

  it("deleted, another tab shown, and its own place is picked: the text of the notice is written there", async () => {
    const { app, pick } = await asking();
    await app.folder.handleDelete(notes, ROOT);
    await settle();
    await open(app, doc);
    await pick(`${ROOT}/notes.md`);
    expect(disk.get(`${ROOT}/notes.md`)).toBe("notes!");
    expect(app.toasts).toEqual([]);
  });

  it("moved to the other pane, and its own file picked: it is the save of the document", async () => {
    const { app, tabId, pick } = await asking();
    app.actions.moveTab(tabId, 0);
    await settle();
    await pick(`${ROOT}/notes.md`);
    expect(disk.get(`${ROOT}/notes.md`)).toBe("notes!");
    expect([isUnsaved(app, 1), strip(1)]).toEqual([false, null]);
  });

  it("saved with more text meanwhile, and its own file picked: the older text does not replace it", async () => {
    const { app, pick } = await asking();
    await type("?");
    await autosave();
    expect(disk.get(`${ROOT}/notes.md`)).toBe("notes!?");
    await pick(`${ROOT}/notes.md`);
    expect(disk.get(`${ROOT}/notes.md`)).toBe("notes!?");
    expect(isUnsaved(app, 0)).toBe(false);
  });
});

describe("the place of a document", () => {
  it("another file with the same text is saved: the notice of the first one stays", async () => {
    disk.set(`${ROOT}/doc.md`, "notes");
    const app = await failed();
    app.manager.splitFromActive();
    flush();
    await open(app, doc);
    refuse = () => null;
    await type("!", 1);
    await autosave();
    expect([disk.get(`${ROOT}/doc.md`), disk.get(`${ROOT}/notes.md`)]).toEqual(["notes!", "notes"]);
    expect([noticeText(0), noticeText(1)]).toEqual([deniedText("notes.md"), null]);
  });

  it("the notice follows a document moved to another folder of the app", async () => {
    disk.set("/other/x.md", "x");
    const app = await mountApp();
    await app.folder.openFolderPath("/other");
    await open(app, notes);
    refuse = () => DENIED;
    await type("!");
    await autosave();
    await done(app.folder.handleMove(notes, "", ROOT, "/other"));
    await settle();
    expect(noticeText()).toBe(deniedText("notes.md"));
    refuse = () => null;
    button("Try again").click();
    await settle();
    expect(disk.get("/other/notes.md")).toBe("notes!");
    expect(disk.has(`${ROOT}/notes.md`)).toBe(false);
    expect(strip()).toBeNull();
  });

  it("a document renamed over another open one keeps its own notice", async () => {
    const app = await mountApp();
    await open(app, doc);
    refuse = () => FULL;
    await type("?");
    await autosave();
    await open(app, notes);
    refuse = () => DENIED;
    await type("!");
    await autosave();
    await app.folder.handleRename(notes, ROOT, "doc.md");
    await settle();
    expect(app.manager.activePane().editorContent()).toBe("notes!");
    expect(noticeText()).toBe(deniedText("doc.md"));
  });

  it("a save answered after its hidden tab was renamed clears the mark of that tab", async () => {
    const app = await mountApp();
    await open(app, notes);
    await type("!");
    const gate = Promise.withResolvers<string | null>();
    refuse = () => gate.promise;
    void app.folder.handleEditorSave();
    await open(app, doc);
    await app.folder.handleRename(notes, ROOT, "renamed.md");
    gate.resolve(null);
    await settle();
    const tab = app.manager.activePane().tabs.tabs().find((open) => open.filePath === "renamed.md")!;
    expect([tab.editorContent, tab.savedContent]).toEqual(["notes!", "notes!"]);
  });

  it("Save and close fails while the pane is between two files: the toast stays", async () => {
    const app = await mountApp();
    await open(app, notes);
    await type("!");
    const gate = Promise.withResolvers<string | null>();
    refuse = () => gate.promise;
    const pane = app.manager.activePane();
    app.answers.push("confirm");
    const closing = app.closeTab(pane, pane.tabs.activeTabId()!);
    await settle();
    pane.setSelectedFile(doc);
    flush();
    gate.resolve(DENIED);
    await closing;
    expect(app.toasts).toEqual(["toast: notes.md"]);
  });

  it("on Windows the document's own file is found with its separators and in any case", async () => {
    const app = await failed("Acesso negado. (os error 5)", "Win32");
    refuse = () => null;
    picked = "\\Workspace\\Notes.md";
    button("Save a copy…").click();
    await settle();
    expect(disk.get(`${ROOT}/notes.md`)).toBe("notes!");
    expect(isUnsaved(app, 0)).toBe(false);
    expect(strip()).toBeNull();
  });

  it("elsewhere another case is another file", async () => {
    await failed();
    refuse = () => null;
    picked = `${ROOT}/Notes.md`;
    button("Save a copy…").click();
    await settle();
    expect([disk.get(`${ROOT}/Notes.md`), disk.get(`${ROOT}/notes.md`)]).toEqual(["notes!", "notes"]);
    expect(noticeText()).toBe(deniedText("notes.md"));
  });
});

describe("two tabs of one document in one pane", () => {
  /** The texts "notes!" and "notesB" both failed, one in each pane, and then
   *  became two tabs of the first pane. The ids are in the order of the texts. */
  async function twoTabs(how: "the split closed" | "a tab dragged") {
    const app = await failed();
    await bothPanes(app);
    await type("B", 1);
    await autosave();
    const [pane, other] = app.manager.panes();
    if (how === "the split closed") app.manager.collapseRightPane();
    else app.actions.moveTab(other!.tabs.activeTabId()!, 1);
    await settle();
    const ids = ["notes!", "notesB"].map((text) => pane!.tabs.tabs().find((tab) =>
      (tab.id === pane!.tabs.activeTabId() ? pane!.editorContent() : tab.editorContent) === text)!.id);
    const show = (index: number) => showTab(app, pane!, ids[index]!);
    await show(1);
    await show(0);
    refuse = () => null;
    return { app, pane: pane!, ids, show };
  }
  const texts = ["notes!", "notesB"];

  for (const how of ["the split closed", "a tab dragged"] as const) {
    for (const pressed of [0, 1]) {
      it(`${how}: Try again of tab ${pressed + 1} saves its text, and the other keeps its notice`, async () => {
        const { show } = await twoTabs(how);
        await show(pressed);
        expect(noticeText()).toBe(deniedText("notes.md"));
        button("Try again").click();
        await settle();
        expect(disk.get(`${ROOT}/notes.md`)).toBe(texts[pressed]);
        expect(strip()).toBeNull();
        await show(1 - pressed);
        expect(noticeText()).toBe(deniedText("notes.md"));
      });

      it(`${how}: Save a copy of tab ${pressed + 1} writes its text`, async () => {
        const { show } = await twoTabs(how);
        await show(pressed);
        picked = "/elsewhere/copy.md";
        button("Save a copy…").click();
        await settle();
        expect(disk.get("/elsewhere/copy.md")).toBe(texts[pressed]);
        expect(noticeText()).toBe(deniedText("notes.md"));
      });

      it(`${how}: tab ${pressed + 1} asks for a place, the other one is shown, and its own file is picked: the text of tab ${pressed + 1}`, async () => {
        const { app, pane, show } = await twoTabs(how);
        await show(pressed);
        const answer = Promise.withResolvers<string>();
        picked = answer.promise;
        button("Save a copy…").click();
        await settle();
        await show(1 - pressed);
        answer.resolve(`${ROOT}/notes.md`);
        await settle();
        expect(disk.get(`${ROOT}/notes.md`)).toBe(texts[pressed]);
        expect(noticeText()).toBe(deniedText("notes.md"));
        expect(pane.editorContent()).toBe(texts[1 - pressed]);
        await show(pressed);
        expect(strip()).toBeNull();
        expect(app.toasts).toEqual([]);
      });
    }
  }

  it("a third text in the other pane: each notice saves its own", async () => {
    const { app, show } = await twoTabs("the split closed");
    await bothPanes(app);
    refuse = () => FULL;
    await type("C", 1);
    await autosave();
    refuse = () => null;
    await focusPane(app, 0);
    await show(1);
    expect([noticeText(0), noticeText(1)]).toEqual([deniedText("notes.md"), fullText("notes.md")]);
    button("Try again", 1).click();
    await settle();
    expect(disk.get(`${ROOT}/notes.md`)).toBe("notesC");
    expect([noticeText(0), noticeText(1)]).toEqual([deniedText("notes.md"), null]);
    button("Try again", 0).click();
    await settle();
    expect(disk.get(`${ROOT}/notes.md`)).toBe("notesB");
    await show(0);
    expect(noticeText(0)).toBe(deniedText("notes.md"));
  });

  it("the place refuses the hidden tab again: a message, although the shown tab has its own notice", async () => {
    const { app, show } = await twoTabs("the split closed");
    const answer = Promise.withResolvers<string>();
    picked = answer.promise;
    button("Save a copy…").click();
    await settle();
    await show(1);
    refuse = () => FULL;
    answer.resolve(`${ROOT}/notes.md`);
    await settle();
    expect(app.toasts).toEqual([fullText("notes.md")]);
    expect(noticeText()).toBe(deniedText("notes.md"));
  });

  it("the document renamed: both notices follow it, each with its text", async () => {
    const { app } = await twoTabs("the split closed");
    await app.folder.handleRename(notes, ROOT, "renamed.md");
    await settle();
    const pane = app.manager.activePane();
    const second = pane.tabs.tabs().find((tab) => tab.id !== pane.tabs.activeTabId())!;
    expect(noticeText()).toBe(deniedText("renamed.md"));
    await showTab(app, pane, second.id);
    expect(noticeText()).toBe(deniedText("renamed.md"));
    button("Try again").click();
    await settle();
    expect(disk.get(`${ROOT}/renamed.md`)).toBe("notesB");
  });
});

describe("a save answered after its tab went to the other pane", () => {
  for (const [answer, notice] of [[null, null], [FULL, fullText("notes.md")]] as const) {
    it(answer ? "refused: the notice is there, with that text" : "saved: that tab is saved", async () => {
      const app = await mountApp();
      await open(app, notes);
      await bothPanes(app);
      await type("B", 1);
      await type("!", 0);
      await focusPane(app, 0);
      const gate = Promise.withResolvers<string | null>();
      refuse = () => gate.promise;
      void app.folder.handleEditorSave();
      app.actions.moveTab(app.manager.panes()[0]!.tabs.activeTabId()!, 0);
      await settle();
      gate.resolve(answer);
      await settle();
      const pane = app.manager.panes()[1]!;
      expect(pane.editorContent()).toBe("notes!");
      expect(pane.savedContent()).toBe(answer ? "notes" : "notes!");
      expect(noticeText(1)).toBe(notice);
      const other = pane.tabs.tabs().find((tab) => tab.id !== pane.tabs.activeTabId())!;
      expect([other.editorContent, other.savedContent]).toEqual(["notesB", "notes"]);
    });
  }
});

/** The disk answers each write when the test says so, one at a time and in the
 *  order of the calls, as the queue of the backend does (file_queue.rs). */
function slowDisk() {
  const answers: ((refusal: string | null) => void)[] = [];
  let last: Promise<unknown> = Promise.resolve();
  refuse = () => {
    const answer = Promise.withResolvers<string | null>();
    answers.push(answer.resolve);
    const turn = last.then(() => answer.promise);
    last = turn;
    return turn;
  };
  return answers;
}
const written = () => invoke.mock.calls.filter(([command]) => command === "write_file").map(([, args]) => [args.path, args.content]);
const replaceWith = async (text: string) => {
  const view = editor();
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, userEvent: "input.type" });
  await settle();
};

describe("Save with a text equal to the last saved one (MRK-186)", () => {
  it("edit, Save, undo, Save over a slow disk leaves the text of the screen on the disk", async () => {
    const app = await mountApp();
    await open(app, notes);
    const answers = slowDisk();
    await type("!");
    void app.folder.handleEditorSave();
    await settle();
    await replaceWith("notes");
    void app.folder.handleEditorSave();
    await settle();
    answers[0]!(null);
    await settle();
    expect(written().map(([, text]) => text)).toEqual(["notes!", "notes"]);
    answers[1]!(null);
    await settle();
    expect(disk.get(`${ROOT}/notes.md`)).toBe("notes");
    expect(editor().state.doc.toString()).toBe("notes");
    expect(isUnsaved(app, 0)).toBe(false);
  });

  it("an undo during a slow save, without another Save, is written by the autosave", async () => {
    const app = await mountApp();
    await open(app, notes);
    const answers = slowDisk();
    await type("!");
    void app.folder.handleEditorSave();
    await settle();
    await replaceWith("notes");
    // The autosave of the undo finds nothing to write: the save still runs.
    await autosave();
    await autosave();
    expect(written()).toHaveLength(1);
    answers[0]!(null);
    await settle();
    expect([disk.get(`${ROOT}/notes.md`), isUnsaved(app, 0)]).toEqual(["notes!", true]);
    await autosave();
    answers[1]?.(null);
    await settle();
    expect([disk.get(`${ROOT}/notes.md`), isUnsaved(app, 0)]).toEqual(["notes", false]);
  });

  it("after a save that failed, Save writes the text again, also under a new name, and once", async () => {
    const app = await failed();
    await replaceWith("notes");
    await app.folder.handleRename(notes, ROOT, "renamed.md");
    await settle();
    refuse = () => null;
    const before = written().length;
    await app.folder.handleEditorSave();
    expect(written().slice(before)).toEqual([[`${ROOT}/renamed.md`, "notes"]]);
    // The disk has it now: nothing is in doubt any more.
    await app.folder.handleEditorSave();
    expect(written()).toHaveLength(before + 1);
  });

  it("when that Save fails too, the notice says it, and Try again writes", async () => {
    const app = await failed();
    await replaceWith("notes");
    expect(strip()).toBeNull();
    refuse = () => FULL;
    await app.folder.handleEditorSave();
    await settle();
    expect(noticeText()).toBe(fullText("notes.md"));
    refuse = () => null;
    const before = written().length;
    button("Try again").click();
    await settle();
    expect(written().slice(before)).toEqual([[`${ROOT}/notes.md`, "notes"]]);
    expect(strip()).toBeNull();
  });

  it("a text read again from the disk after the failure is not written", async () => {
    const app = await failed();
    const pane = app.manager.activePane();
    pane.setEditorContent("from outside");
    pane.setSavedContent("from outside");
    await settle();
    const before = written().length;
    await app.folder.handleEditorSave();
    expect(written()).toHaveLength(before);
  });

  it("the other pane, with nothing edited, does not write its older text over a save that runs", async () => {
    const app = await mountApp();
    await open(app, notes);
    await bothPanes(app);
    const answers = slowDisk();
    await type("!", 0);
    await focusPane(app, 0);
    void app.folder.handleEditorSave();
    await focusPane(app, 1);
    await app.folder.handleEditorSave();
    expect(written().map(([, text]) => text)).toEqual(["notes!"]);
    answers[0]!(null);
    await settle();
  });
});

describe("Save never replaces what somebody else wrote (MRK-186)", () => {
  const NOTES = `${ROOT}/notes.md`;
  const CHANGED = "“notes.md” could not be saved. The file was changed somewhere else after the last save. Your text is still here.";
  const watcherEvent = (app: App, path = NOTES) => done(app.loader.handleWatcherChange([path], "recursive"));
  const undo = () => replaceWith("notes");
  const state = (app: App, index = 0) => {
    const pane = app.manager.panes()[index]!;
    return { disk: disk.get(NOTES), screen: pane.editorContent(), unsaved: isUnsaved(app, index), notice: noticeText(index) };
  };
  const KEPT = { disk: "outside", screen: "notes", unsaved: true, notice: CHANGED };

  /** `notes!` was refused, another program wrote the file, and the undo went back
   *  to the last saved text. */
  async function changedOutside(event: "no event" | "an event before the undo") {
    const app = await failed();
    refuse = () => null;
    disk.set(NOTES, "outside");
    if (event !== "no event") await watcherEvent(app);
    await undo();
    return app;
  }

  for (const event of ["no event", "an event before the undo"] as const) {
    it(`another program wrote after our failure, ${event}: both texts stay, also after the late event`, async () => {
      const app = await changedOutside(event);
      await app.folder.handleEditorSave();
      await settle();
      expect(state(app)).toEqual(KEPT);
      await watcherEvent(app);
      await autosave();
      expect(state(app)).toEqual(KEPT);
      // Trying again would find the same text: the notice asks which one stays.
      expect(buttons()).toEqual(CHOICES);
      await app.folder.handleEditorSave();
      await settle();
      expect(state(app)).toEqual(KEPT);
    });
  }

  it("an event between the undo and Save: the file is read again", async () => {
    const app = await changedOutside("no event");
    await watcherEvent(app);
    await app.folder.handleEditorSave();
    expect(state(app)).toEqual({ disk: "outside", screen: "outside", unsaved: false, notice: null });
  });

  it("what is typed after the notice stays in the tab too, and Save a copy writes it elsewhere", async () => {
    const app = await changedOutside("no event");
    await app.folder.handleEditorSave();
    await type(" more");
    await autosave();
    expect(state(app)).toEqual({ ...KEPT, screen: "notes more" });
    picked = `${ROOT}/copy.md`;
    button("Save a copy…").click();
    await settle();
    expect(disk.get(`${ROOT}/copy.md`)).toBe("notes more");
    expect(state(app)).toEqual({ ...KEPT, screen: "notes more" });
  });

  it("the exit asks about it and writes nothing", async () => {
    const app = await changedOutside("no event");
    await app.folder.handleEditorSave();
    await settle();
    await done(app.leaving.quit());
    expect([app.asked, app.exits, state(app)]).toEqual([[["notes.md"]], [], KEPT]);
  });

  it("Save and close writes nothing and leaves the tab open", async () => {
    const app = await changedOutside("no event");
    await app.folder.handleEditorSave();
    await settle();
    app.answers.push("confirm");
    const pane = app.manager.activePane();
    await done(app.closeTab(pane, pane.tabs.activeTabId()!));
    expect(state(app)).toEqual(KEPT);
    // The same for the close of the workspace.
    app.answers.push("confirm");
    expect(await done(app.folder.requestCloseRoot(ROOT))).toBe(false);
    expect(state(app)).toEqual(KEPT);
  });

  it("when the file is as we left it again, Save writes", async () => {
    const app = await changedOutside("no event");
    await app.folder.handleEditorSave();
    await settle();
    disk.set(NOTES, "notes");
    await app.folder.handleEditorSave();
    await settle();
    expect(state(app)).toEqual({ disk: "notes", screen: "notes", unsaved: false, notice: null });
  });

  it("with the text of the disk on the screen, the next edits are saved again", async () => {
    const app = await changedOutside("no event");
    await app.folder.handleEditorSave();
    await settle();
    await replaceWith("outside");
    expect(state(app)).toEqual({ disk: "outside", screen: "outside", unsaved: false, notice: null });
    await undo();
    await autosave();
    expect(state(app)).toEqual({ disk: "notes", screen: "notes", unsaved: false, notice: null });
  });

  it("the file cannot be read: nothing is written, and the notice says why", async () => {
    const app = await failed();
    refuse = () => null;
    await undo();
    const real = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_file") throw "No such file or directory (os error 2)";
      return real(command, args);
    });
    const before = written().length;
    await app.folder.handleEditorSave();
    await settle();
    expect(written()).toHaveLength(before);
    expect(state(app)).toMatchObject({ screen: "notes", notice: "“notes.md” could not be saved. The file or its folder is no longer there. Your text is still here." });
  });

  for (const [how, left] of [["left the file whole", "notes"], ["cut the file", "no"], ["emptied the file", ""], ["wrote the whole text", "notes!"]] as const) {
    it(`a write that failed and ${how}: Save after the undo writes`, async () => {
      const app = await mountApp();
      await open(app, notes);
      refuse = () => { disk.set(NOTES, left); return FULL; };
      await type("!");
      await autosave();
      refuse = () => null;
      await watcherEvent(app);
      await undo();
      const before = written().length;
      await app.folder.handleEditorSave();
      await settle();
      expect(written().slice(before)).toEqual([[NOTES, "notes"]]);
      expect(state(app)).toEqual({ disk: "notes", screen: "notes", unsaved: false, notice: null });
    });
  }

  it("the first of two failed writes cut the file: Save after the undo writes", async () => {
    const app = await mountApp();
    await open(app, notes);
    refuse = () => { disk.set(NOTES, "first li"); return FULL; };
    await replaceWith("first line");
    await autosave();
    refuse = () => DENIED;
    await replaceWith("another");
    await autosave();
    refuse = () => null;
    await undo();
    await app.folder.handleEditorSave();
    await settle();
    expect(state(app)).toEqual({ disk: "notes", screen: "notes", unsaved: false, notice: null });
  });

  for (const place of ["the same folder", "the folder above"] as const) {
    it(`the other pane, through ${place}, saved after our failure: its text stays`, async () => {
      const inner = `${ROOT}/docs`;
      const path = `${inner}/deep.md`;
      disk.set(path, "notes");
      const app = await mountApp();
      await app.folder.openFolderPath(inner);
      await settle();
      await open(app, file("deep.md"), app.manager.activePane(), inner);
      app.manager.splitFromActive();
      flush();
      if (place === "the same folder") await open(app, file("deep.md"), app.manager.activePane(), inner);
      else await open(app, { kind: "file", name: "deep.md", path: "docs/deep.md" });
      await focusPane(app, 0);
      refuse = () => DENIED;
      await type("!", 0);
      await autosave();
      refuse = () => null;
      await focusPane(app, 1);
      // Shorter than ours: it could pass for a part of the write that failed.
      const other = editor(1);
      other.dispatch({ changes: { from: 0, to: other.state.doc.length, insert: "note" }, userEvent: "input.type" });
      await settle();
      await autosave();
      expect(disk.get(path)).toBe("note");
      await focusPane(app, 0);
      await undo();
      await app.folder.handleEditorSave();
      await settle();
      await autosave();
      expect(disk.get(path)).toBe("note");
      expect(app.manager.panes().map((pane) => pane.editorContent())).toEqual(["notes", "note"]);
    });
  }

  for (const [end, answer] of [["fails", FULL], ["ends", null]] as const) {
    it(`another program writes around a save that ${end}, with an undo and Save meanwhile: its text stays`, async () => {
      const app = await mountApp();
      await open(app, notes);
      const answers = slowDisk();
      await type("!");
      void app.folder.handleEditorSave();
      await settle();
      await undo();
      void app.folder.handleEditorSave();
      await settle();
      // The other program writes last, before our answer reaches the page.
      const landed = disk.set.bind(disk);
      disk.set = (path) => landed(path, "outside");
      if (answer) landed(NOTES, "outside");
      answers[0]!(answer);
      await settle();
      await autosave();
      expect(written().map(([, text]) => text)).toEqual(["notes!"]);
      expect(state(app)).toEqual(KEPT);
    });
  }

  it("the other pane is still saving when Save looks at the disk: its text stays", async () => {
    const app = await failed();
    refuse = () => null;
    await bothPanes(app);
    const answers = slowDisk();
    await type(" of the other pane", 1);
    void app.folder.handleEditorSave();
    await focusPane(app, 0);
    await undo();
    void app.folder.handleEditorSave();
    await settle();
    for (let i = 0; i < 3; i += 1) { for (const answer of answers) answer(null); await settle(); }
    expect(disk.get(NOTES)).toBe("notes of the other pane");
    expect(written().filter(([, text]) => text === "notes")).toEqual([]);
  });

  it("an undone text is written once after a slow save, by Save and the autosave together", async () => {
    const app = await mountApp();
    await open(app, notes);
    const answers = slowDisk();
    await type("!");
    void app.folder.handleEditorSave();
    await settle();
    await undo();
    void app.folder.handleEditorSave();
    answers[0]!(null);
    await settle();
    await autosave();
    answers[1]!(null);
    await settle();
    await autosave();
    expect(written().map(([, text]) => text)).toEqual(["notes!", "notes"]);
    expect(state(app)).toEqual({ disk: "notes", screen: "notes", unsaved: false, notice: null });
  });

  it("the tab is renamed while Save reads the disk: the text goes to the new name", async () => {
    const app = await failed();
    refuse = () => null;
    await undo();
    const read = Promise.withResolvers<void>();
    const real = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_file" && args.path === NOTES) await read.promise;
      return real(command, args);
    });
    const before = written().length;
    void app.folder.handleEditorSave();
    await app.folder.handleRename(notes, ROOT, "renamed.md");
    read.resolve();
    await settle();
    expect(written().slice(before)).toEqual([[`${ROOT}/renamed.md`, "notes"]]);
    expect(disk.has(NOTES)).toBe(false);
  });
});

describe("a held tab: the disk has the text of somebody else (MRK-186)", () => {
  const NOTES = `${ROOT}/notes.md`;
  const CHANGED = (name = "notes.md") => `“${name}” could not be saved. The file was changed somewhere else after the last save. Your text is still here.`;
  const MISSING = "“notes.md” could not be saved. The file or its folder is no longer there. Your text is still here.";
  const INVALID = "“notes.md” could not be saved. The system answered: stream did not contain valid UTF-8. Your text is still here.";

  /** Makes the reads of files fail until the answer is called. */
  function unreadable(message = "No such file or directory (os error 2)") {
    let failing = true;
    const real = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_file" && failing) throw message;
      return real(command, args);
    });
    return () => { failing = false; };
  }
  const setText = async (text: string, index: number) => {
    const view = editor(index);
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, userEvent: "input.type" });
    await settle();
  };
  /** The active tab is held: `notes` on the screen, `outside` on the disk. */
  async function hold(app: App, path = NOTES, index = app.manager.activePaneIndex()) {
    const text = app.manager.panes()[index]!.savedContent();
    refuse = () => DENIED;
    await type("!", index);
    await autosave();
    refuse = () => null;
    disk.set(path, "outside");
    await setText(text, index);
    await app.folder.handleEditorSave();
    await settle();
    expect(noticeText(index)).toBe(CHANGED(path.slice(path.lastIndexOf("/") + 1)));
  }
  async function held() {
    const app = await mountApp();
    await open(app, doc);
    await open(app, notes);
    await hold(app);
    return app;
  }
  /** Every text of the document that is in a tab and not on the disk. */
  const unsavedTexts = (app: App) => app.manager.panes().flatMap((pane) => pane.tabs.tabs().flatMap((tab) => {
    const shown = tab.id === pane.tabs.activeTabId();
    const [text, saved] = shown ? [pane.editorContent(), pane.savedContent()] : [tab.editorContent, tab.savedContent];
    return text === saved ? [] : [text];
  })).sort();

  /** Everything that writes the text of a tab to the disk. */
  const writers: Record<string, (app: App) => Promise<unknown>> = {
    Save: (app) => app.folder.handleEditorSave(),
    "the autosave": async (app) => {
      await type(".", app.manager.activePaneIndex());
      await autosave();
    },
    "Save and close": (app) => {
      app.answers.push("confirm");
      const pane = app.manager.activePane();
      return done(app.closeTab(pane, pane.tabs.activeTabId()!));
    },
    "the close of the folder": async (app) => {
      app.answers.push("confirm");
      expect(await done(app.folder.requestCloseRoot(ROOT))).toBe(false);
    },
    "the exit": async (app) => {
      await done(app.leaving.quit());
      expect([app.asked, app.exits]).toEqual([[["notes.md"]], []]);
    },
    "the update": async (app) => {
      const install = vi.fn(async () => {});
      await done(app.leaving.update(install));
      expect(app.asked).toEqual([["notes.md"]]);
      expect(install).not.toHaveBeenCalled();
    },
  };

  for (const [writer, run] of Object.entries(writers)) {
    for (const [after, message, notice] of [
      ["", undefined, CHANGED()],
      [" after a read that failed", "No such file or directory (os error 2)", MISSING],
      [" after a read that gave no text", "stream did not contain valid UTF-8", INVALID],
    ] as const) {
      it(`${writer}${after} does not write it, and the text stays`, async () => {
        const app = await held();
        if (message) {
          const readable = unreadable(message);
          await app.folder.handleEditorSave();
          await settle();
          expect(noticeText()).toBe(notice);
          readable();
        }
        const before = written().length;
        await run(app);
        await settle();
        await autosave();
        expect(written()).toHaveLength(before);
        expect(disk.get(NOTES)).toBe("outside");
        expect(unsavedTexts(app)).toEqual([writer === "the autosave" ? "notes." : "notes"]);
        expect(noticeText()).not.toBeNull();
        expect(buttons()).toEqual(CHOICES);
      });
    }
  }

  it("new text typed while the reads fail is not written when they work again", async () => {
    const app = await held();
    const readable = unreadable();
    await type(" more");
    await autosave();
    expect(noticeText()).toBe(MISSING);
    readable();
    await type(" and more");
    await autosave();
    expect([disk.get(NOTES), unsavedTexts(app), noticeText()]).toEqual(["outside", ["notes more and more"], CHANGED()]);
  });

  /** The held tab goes to another place, with text typed just before. */
  const places: Record<string, { before?: (app: App) => Promise<void>; move: (app: App) => unknown; texts: string[]; name?: string }> = {
    "moved to the other pane": {
      move: (app) => app.actions.moveTab(app.manager.activePane().tabs.activeTabId()!, 0), texts: ["notes more"],
    },
    "moved to the other pane, which has the document": {
      before: async (app) => { await bothPanes(app); await focusPane(app, 0); },
      move: (app) => app.actions.moveTab(app.manager.panes()[0]!.tabs.activeTabId()!, 0), texts: ["notes more"],
    },
    "renamed": { move: (app) => app.folder.handleRename(notes, ROOT, "renamed.md"), texts: ["notes more"], name: "renamed.md" },
    "in the background": {
      move: (app) => app.actions.activateTab(app.manager.activePane(), app.manager.activePane().tabs.tabs()[0]!.id), texts: ["notes more"],
    },
  };
  for (const [how, { before, move, texts, name = "notes.md" }] of Object.entries(places)) {
    it(`${how}: it stays held, with its notice, and the exit asks`, async () => {
      const app = await held();
      await before?.(app);
      await type(" more", 0);
      const count = written().length;
      void move(app);
      await done(app.leaving.quit());
      expect([app.asked, app.exits, written().slice(count)]).toEqual([[[name]], [], []]);
      expect([disk.get(`${ROOT}/${name}`), unsavedTexts(app)]).toEqual(["outside", texts]);
      // Shown again, the autosave leaves it alone too.
      const pane = app.manager.panes().find((each) => each.tabs.tabs().some((tab) => tab.held))!;
      app.manager.setActivePane(app.manager.panes().indexOf(pane));
      await showTab(app, pane, pane.tabs.tabs().find((tab) => tab.held)!.id);
      await autosave();
      const index = app.manager.panes().indexOf(pane);
      expect(noticeText(index)).toBe(CHANGED(name));
      await type("?", index);
      await autosave();
      expect([disk.get(`${ROOT}/${name}`), written().slice(count)]).toEqual(["outside", []]);
    });
  }

  for (const [other, prepare, texts] of [
    ["does not have it", async () => {}, ["notes more"]],
    ["has it with no edit", async (app: App) => { await open(app, notes); }, ["notes more"]],
    ["has it with another edit", async (app: App) => {
      await open(app, notes);
      refuse = () => DENIED;
      await type(" of mine", 0);
      await autosave();
      refuse = () => null;
    }, ["notes more", "outside of mine"]],
    ["has the same text", async (app: App) => {
      await open(app, notes);
      refuse = () => DENIED;
      await setText("notes more", 0);
      await autosave();
      refuse = () => null;
    }, ["notes more"]],
  ] as const) {
    it(`the split closes, and the pane that stays ${other}: it stays held`, async () => {
      const app = await mountApp();
      await open(app, doc);
      app.manager.splitFromActive();
      flush();
      await open(app, notes);
      await hold(app);
      await focusPane(app, 0);
      await prepare(app);
      await focusPane(app, 1);
      await type(" more", 1);
      const count = written().length;
      app.manager.collapseRightPane();
      flush();
      await done(app.leaving.quit());
      expect([app.asked, app.exits, written().slice(count)]).toEqual([[texts.length > 1 ? ["notes.md", "notes.md"] : ["notes.md"]], [], []]);
      expect([disk.get(NOTES), unsavedTexts(app)]).toEqual(["outside", texts]);
      const pane = app.manager.activePane();
      const tab = pane.tabs.tabs().find((each) => each.held)!;
      await showTab(app, pane, tab.id);
      await type("?");
      await autosave();
      // A text typed over the one of the disk is an ordinary edit, and is saved.
      expect([disk.get(NOTES), noticeText()]).toEqual([texts.length > 1 ? "outside of mine" : "outside", CHANGED()]);
    });
  }

  for (const active of ["held", "other"] as const) {
    it(`two tabs meet in one name, the ${active} one active: it stays held`, async () => {
      const path = `${ROOT}/docs/deep.md`;
      disk.set(path, "deep");
      const app = await mountApp();
      await app.folder.openFolderPath(`${ROOT}/docs`);
      await settle();
      const pane = app.manager.activePane();
      await open(app, { kind: "file", name: "deep.md", path: "docs/deep.md" });
      const id = pane.tabs.activeTabId()!;
      await hold(app, path);
      await type(" more");
      await open(app, file("deep.md"), pane, `${ROOT}/docs`);
      if (active === "held") await showTab(app, pane, id);
      const count = written().length;
      await app.folder.handleRename({ kind: "directory", name: "docs", path: "docs", children: [] }, ROOT, "papers");
      await done(app.leaving.quit());
      expect([app.asked, app.exits, written().slice(count)]).toEqual([[["deep.md"]], [], []]);
      expect([disk.get(`${ROOT}/papers/deep.md`), unsavedTexts(app)]).toEqual(["outside", ["deep more"]]);
    });
  }

  it("closed without saving and opened again, it has the text of the disk and is saved as any other", async () => {
    const app = await held();
    const pane = app.manager.activePane();
    app.answers.push("deny");
    await done(app.closeTab(pane, pane.tabs.activeTabId()!));
    expect(disk.get(NOTES)).toBe("outside");
    pane.tabs.reopenClosedTab();
    await settle(20);
    expect([pane.editorContent(), noticeText()]).toEqual(["outside", null]);
    pane.setEditorMode("edit");
    await settle();
    await type("!");
    await autosave();
    expect(disk.get(NOTES)).toBe("outside!");
  });

  it("typed on from the text of the disk, before the disk was read, it is an ordinary edit", async () => {
    const app = await held();
    const read = Promise.withResolvers<void>();
    const real = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_file") await read.promise;
      return real(command, args);
    });
    await replaceWith("outside");
    await type(" and mine");
    read.resolve();
    await settle();
    await autosave();
    expect([disk.get(NOTES), unsavedTexts(app), noticeText()]).toEqual(["outside and mine", [], null]);
  });

  it("the text the disk had is on the screen, but the disk has a newer one: it stays held", async () => {
    const app = await held();
    disk.set(NOTES, "newer");
    await replaceWith("outside");
    expect([unsavedTexts(app), noticeText()]).toEqual([["outside"], CHANGED()]);
    await type("!");
    await autosave();
    expect(disk.get(NOTES)).toBe("newer");
  });

  it("the text of the disk is on the screen, but the read fails: it is held until a Save can read", async () => {
    const app = await held();
    const readable = unreadable();
    const reads = () => invoke.mock.calls.filter(([command]) => command === "read_file").length;
    const before = reads();
    await replaceWith("outside");
    await autosave();
    // One look at the disk, not one after another.
    expect(reads()).toBe(before + 1);
    await type("!");
    await autosave();
    expect([disk.get(NOTES), noticeText()]).toEqual(["outside", MISSING]);
    readable();
    await replaceWith("outside");
    expect([unsavedTexts(app), noticeText()]).toEqual([[], null]);
    await type("?");
    await autosave();
    expect(disk.get(NOTES)).toBe("outside?");
  });

  it("the tab goes to the other pane while the disk is read: the late answer writes nothing and it stays held", async () => {
    const app = await held();
    const read = Promise.withResolvers<void>();
    const real = invoke.getMockImplementation()!;
    let slow = true;
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_file" && slow) { slow = false; await read.promise; throw "No such file or directory (os error 2)"; }
      return real(command, args);
    });
    const before = written().length;
    void app.folder.handleEditorSave();
    await type(" more");
    app.actions.moveTab(app.manager.activePane().tabs.activeTabId()!, 0);
    await settle(20);
    read.resolve();
    await settle();
    expect(written()).toHaveLength(before);
    expect([noticeText(1), unsavedTexts(app)]).toEqual([CHANGED(), ["notes more"]]);
    await done(app.leaving.quit());
    expect([app.asked, app.exits, disk.get(NOTES)]).toEqual([[["notes.md"]], [], "outside"]);
  });

  for (const how of ["moved to the other pane", "in a split that closes"] as const) {
    it(`not held yet, undone during a save and ${how}: Save still looks at the disk first`, async () => {
      const app = await mountApp();
      await open(app, doc);
      if (how !== "moved to the other pane") { app.manager.splitFromActive(); flush(); }
      await open(app, notes);
      const index = app.manager.activePaneIndex();
      const answers = slowDisk();
      await type("!", index);
      void app.folder.handleEditorSave();
      await settle();
      await setText("notes", index);
      answers[0]!(null);
      await settle();
      disk.set(NOTES, "outside");
      if (how === "moved to the other pane") app.actions.moveTab(app.manager.activePane().tabs.activeTabId()!, 0);
      else app.manager.collapseRightPane();
      flush();
      await settle(20);
      const pane = app.manager.activePane();
      await showTab(app, pane, pane.tabs.tabs().find((tab) => tab.filePath === "notes.md")!.id);
      await app.folder.handleEditorSave();
      await settle();
      expect([disk.get(NOTES), unsavedTexts(app), noticeText(app.manager.activePaneIndex())]).toEqual(["outside", ["notes"], CHANGED()]);
    });
  }

  for (const typed of ["", " more"]) {
    it(`left alone for a minute with ${typed ? "typed" : "undone"} text, it is read once at most`, async () => {
      const app = await held();
      const reads = () => invoke.mock.calls.filter(([command]) => command === "read_file").length;
      const before = reads();
      if (typed) await type(typed);
      await settle(15_000);
      expect(reads()).toBe(before + 1);
      expect([disk.get(NOTES), unsavedTexts(app), noticeText()]).toEqual(["outside", [`notes${typed}`], CHANGED()]);
    });
  }

  /** Save, with a read that has the text of the disk at this moment and answers
   *  when the test says so. The later reads answer at once. */
  async function saveWithSlowRead(app: App) {
    const answer = Promise.withResolvers<void>();
    const real = invoke.getMockImplementation()!;
    let slow = true;
    invoke.mockImplementation(async (command, args) => {
      const wait = command === "read_file" && slow;
      if (wait) slow = false;
      const result = await real(command, args);
      if (wait) await answer.promise;
      return result;
    });
    void app.folder.handleEditorSave();
    await settle();
    expect(slow).toBe(false);
    return async () => { answer.resolve(); await settle(); };
  }

  it("an older read that had its text answers after a newer one: it stays held", async () => {
    const app = await held();
    disk.set(NOTES, "notes");
    const answerOld = await saveWithSlowRead(app);
    disk.set(NOTES, "outside again");
    await app.folder.handleEditorSave();
    await answerOld();
    await type(" more");
    await autosave();
    expect([disk.get(NOTES), unsavedTexts(app), noticeText()]).toEqual(["outside again", ["notes more"], CHANGED()]);
  });

  it("another held tab takes its name during the read: that one stays held", async () => {
    const app = await mountApp();
    await open(app, doc);
    await hold(app, `${ROOT}/doc.md`);
    disk.set(`${ROOT}/doc.md`, "doc outside");
    await type(" mine");
    await autosave();
    const pane = app.manager.activePane();
    const id = pane.tabs.activeTabId()!;
    await open(app, notes);
    await hold(app);
    disk.set(NOTES, "notes");
    const answerOld = await saveWithSlowRead(app);
    await showTab(app, pane, id);
    disk.delete(NOTES);
    await done(app.folder.handleRename(doc, ROOT, "notes.md"));
    await answerOld();
    await type("?");
    await autosave();
    expect([disk.get(NOTES), pane.editorContent(), noticeText()]).toEqual(["doc outside", "doc mine?", CHANGED()]);
  });

  it("more typing during a read that had its text: it is held no more", async () => {
    const app = await held();
    disk.set(NOTES, "notes");
    const answer = await saveWithSlowRead(app);
    await type(" more");
    await answer();
    await autosave();
    expect([disk.get(NOTES), unsavedTexts(app), noticeText()]).toEqual(["notes more", [], null]);
  });

  it("not held yet, undone during a save and moved, and the save of another file fails: Save still looks at the disk first", async () => {
    const app = await mountApp();
    await open(app, doc);
    await open(app, notes);
    const answers = slowDisk();
    await type("!");
    void app.folder.handleEditorSave();
    await settle();
    await setText("notes", 0);
    answers[0]!(null);
    await settle();
    app.actions.moveTab(app.manager.activePane().tabs.activeTabId()!, 0);
    await settle(20);
    await focusPane(app, 0);
    refuse = (path) => (path.endsWith("/doc.md") ? DENIED : null);
    await type("!", 0);
    await app.folder.handleEditorSave();
    await settle();
    expect(noticeText(0)).toBe(deniedText("doc.md"));
    disk.set(NOTES, "outside");
    await focusPane(app, 1);
    await app.folder.handleEditorSave();
    await settle();
    expect([disk.get(NOTES), app.manager.panes()[1]!.editorContent(), noticeText(1)]).toEqual(["outside", "notes", CHANGED()]);
  });

  it("another tab saves the text of the held one: it is held no more", async () => {
    const app = await held();
    await bothPanes(app);
    await setText("notes", 1);
    await autosave();
    expect(disk.get(NOTES)).toBe("notes");
    expect([unsavedTexts(app), noticeText(0), noticeText(1)]).toEqual([[], null, null]);
    await focusPane(app, 0);
    await type("!", 0);
    await autosave();
    expect(disk.get(NOTES)).toBe("notes!");
  });
});

describe("two tabs of one document after a rename or a move (MRK-171)", () => {
  const inner = file("deep.md");
  const outer: FSEntry = { kind: "file", name: "deep.md", path: "docs/deep.md" };
  const DOCS = `${ROOT}/docs`;
  const place = (which: "inner" | "outer") => (which === "inner" ? [inner, DOCS] : [outer, ROOT]) as [FSEntry, string];

  /** One pane, a tab of the document through each folder. `typed` is the text of
   *  each tab, and the active one is opened last. */
  async function twoTabs(active: "inner" | "outer", typed: { inner?: string; outer?: string }) {
    disk.set(`${DOCS}/deep.md`, "deep");
    const app = await mountApp();
    await app.folder.openFolderPath(DOCS);
    await settle();
    const pane = app.manager.activePane();
    const last = active;
    const first = active === "inner" ? "outer" : "inner";
    for (const which of [last, first, last] as const) {
      const [entry, root] = place(which);
      await open(app, entry, pane, root);
      const text = typed[which];
      if (text && pane.editorContent() !== text) await replaceWith(text);
    }
    return { app, pane };
  }
  const texts = (pane: PaneStore) => pane.tabs.tabs().map((tab) => {
    const shown = tab.id === pane.tabs.activeTabId();
    const [text, saved] = shown ? [pane.editorContent(), pane.savedContent()] : [tab.editorContent, tab.savedContent];
    return { root: tab.rootId, path: tab.filePath, text, unsaved: text !== saved };
  }).sort((a, b) => a.text.localeCompare(b.text));

  const operations = {
    "the folder renamed": {
      at: { inner: [ROOT, "papers/deep.md"], outer: [ROOT, "papers/deep.md"] },
      run: (app: App) => app.folder.handleRename({ kind: "directory", name: "docs", path: "docs", children: [] }, ROOT, "papers"),
    },
    "the document moved out of the inner folder": {
      at: { inner: [ROOT, "deep.md"], outer: [ROOT, "deep.md"] },
      run: (app: App) => app.folder.handleMove(outer, "", ROOT),
    },
    "the document moved out of the inner folder, from its own tree": {
      at: { inner: [ROOT, "deep.md"], outer: [ROOT, "deep.md"] },
      run: (app: App) => app.folder.handleMove(inner, "", DOCS, ROOT),
    },
  };
  for (const [name, { at, run }] of Object.entries(operations)) {
    for (const active of ["inner", "outer"] as const) {
      for (const [unsaved, typed] of Object.entries({
        inner: { inner: "deep mine" }, outer: { outer: "deep mine" }, both: { inner: "deep A", outer: "deep B" },
      })) {
        it(`${name}, ${active} active, unsaved: ${unsaved}: every unsaved text stays in a tab`, async () => {
          const { app, pane } = await twoTabs(active, typed);
          const [root, path] = at.inner as [string, string];
          const before = texts(pane).filter((tab) => tab.unsaved).map(({ text }) => text);
          expect(before).toEqual(Object.values(typed).sort());
          await done(run(app));
          expect(texts(pane).filter((tab) => tab.unsaved)).toEqual(before.map((text) => ({ root, path, text, unsaved: true })));
          expect(new Set(pane.tabs.tabs().map((tab) => tab.id)).size).toBe(pane.tabs.tabs().length);
          expect(disk.has(`${DOCS}/deep.md`)).toBe(false);
          // One text is written by the exit; between two, nobody chooses.
          await done(app.leaving.quit());
          if (unsaved !== "both") expect([app.exits, disk.get(`${root}/${path}`)]).toEqual([[0], "deep mine"]);
          else expect(texts(pane).some(({ text }) => text === "deep A") && texts(pane).some(({ text }) => text === "deep B")).toBe(true);
        });
      }
    }
  }
});

describe("an autosave that meets a rename (MRK-171)", () => {
  /** The rename answers when the test says so. */
  function slowRename() {
    const answer = Promise.withResolvers<void>();
    const real = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command, args) => {
      const result = await real(command, args);
      if (command === "rename_file") await answer.promise;
      return result;
    });
    return answer.resolve;
  }

  it("asked between the rename on the disk and the new name in the tab, goes to the new name", async () => {
    const app = await mountApp();
    await open(app, notes);
    await type("!");
    const renamed = slowRename();
    const renaming = app.folder.handleRename(notes, ROOT, "Notes.md");
    await autosave();
    // Done on the disk, and the page does not know yet.
    expect([disk.has(`${ROOT}/notes.md`), disk.get(`${ROOT}/Notes.md`)]).toEqual([false, "notes"]);
    renamed();
    await done(renaming);
    await autosave();
    expect(written()).toEqual([[`${ROOT}/Notes.md`, "notes!"]]);
    expect([disk.has(`${ROOT}/notes.md`), isUnsaved(app, 0)]).toEqual([false, false]);
  });

  for (const how of ["rename", "move"] as const) {
    it(`the document is also open through the folder above: after a ${how} its old name stays away`, async () => {
      disk.set(`${ROOT}/docs/deep.md`, "deep");
      disk.set(`${ROOT}/docs/sub/x.md`, "x");
      const app = await mountApp();
      await app.folder.openFolderPath(`${ROOT}/docs`);
      await settle();
      await open(app, { kind: "file", name: "deep.md", path: "docs/deep.md" });
      const entry = file("deep.md");
      if (how === "rename") await app.folder.handleRename(entry, `${ROOT}/docs`, "new.md");
      else await app.folder.handleMove(entry, "sub", `${ROOT}/docs`);
      await settle();
      await type("!");
      await autosave();
      const now = how === "rename" ? "docs/new.md" : "docs/sub/deep.md";
      expect(disk.has(`${ROOT}/docs/deep.md`)).toBe(false);
      expect(app.manager.activePane().selectedFile()?.path).toBe(now);
      expect(disk.get(`${ROOT}/${now}`)).toBe("deep!");
    });
  }

  it("a folder that is also open by itself is renamed: its tabs follow, and the old folder stays away", async () => {
    disk.set(`${ROOT}/docs/deep.md`, "deep");
    const app = await mountApp();
    await app.folder.openFolderPath(`${ROOT}/docs`);
    await settle();
    await open(app, file("deep.md"), app.manager.activePane(), `${ROOT}/docs`);
    await app.folder.handleRename({ kind: "directory", name: "docs", path: "docs", children: [] }, ROOT, "papers");
    await settle();
    await type("!");
    await autosave();
    expect([...disk.keys()].sort()).toEqual([`${ROOT}/doc.md`, `${ROOT}/notes.md`, `${ROOT}/papers/deep.md`]);
    expect(disk.get(`${ROOT}/papers/deep.md`)).toBe("deep!");
    expect(isUnsaved(app, 0)).toBe(false);
  });

  it("the document is open through the inner folder, and a move of the outer one takes it out: the tab follows", async () => {
    disk.set(`${ROOT}/docs/deep.md`, "deep");
    const app = await mountApp();
    await app.folder.openFolderPath(`${ROOT}/docs`);
    await settle();
    await open(app, file("deep.md"), app.manager.activePane(), `${ROOT}/docs`);
    await app.folder.handleMove({ kind: "file", name: "deep.md", path: "docs/deep.md" }, "", ROOT);
    await settle();
    await type("!");
    await autosave();
    expect(disk.has(`${ROOT}/docs/deep.md`)).toBe(false);
    expect(disk.get(`${ROOT}/deep.md`)).toBe("deep!");
  });

  it("a folder whose name only starts the same keeps its tabs", async () => {
    disk.set(`${ROOT}/docs/deep.md`, "deep");
    disk.set(`${ROOT}/docs-old/deep.md`, "old");
    const app = await mountApp();
    await app.folder.openFolderPath(`${ROOT}/docs-old`);
    await settle();
    await open(app, file("deep.md"), app.manager.activePane(), `${ROOT}/docs-old`);
    await app.folder.handleRename({ kind: "directory", name: "docs", path: "docs", children: [] }, ROOT, "papers");
    await settle();
    await type("!");
    await autosave();
    expect(app.manager.activePane().tabs.getActiveTab()).toMatchObject({ rootId: `${ROOT}/docs-old`, filePath: "deep.md" });
    expect([disk.get(`${ROOT}/docs-old/deep.md`), disk.get(`${ROOT}/papers/deep.md`)]).toEqual(["old!", "deep"]);
  });

  it("a rename in a folder whose name only starts the same touches no tab of the other", async () => {
    disk.set(`${ROOT}/docs/old/deep.md`, "deep");
    disk.set(`${ROOT}/docs-old/deep.md`, "other");
    const app = await mountApp();
    await app.folder.openFolderPath(`${ROOT}/docs`);
    await settle();
    await open(app, { kind: "file", name: "deep.md", path: "old/deep.md" }, app.manager.activePane(), `${ROOT}/docs`);
    await app.folder.handleRename({ kind: "file", name: "deep.md", path: "docs-old/deep.md" }, ROOT, "new.md");
    await settle();
    await type("!");
    await autosave();
    expect([disk.get(`${ROOT}/docs/old/deep.md`), disk.get(`${ROOT}/docs-old/new.md`)]).toEqual(["deep!", "other"]);
  });

  it("a read of the outer folder that began before the rename does not close the document", async () => {
    disk.set(`${ROOT}/docs/deep.md`, "deep");
    const tree = Promise.withResolvers<void>();
    const app = await mountApp();
    await app.folder.openFolderPath(`${ROOT}/docs`);
    await settle();
    await open(app, { kind: "file", name: "deep.md", path: "docs/deep.md" });
    const real = invoke.getMockImplementation()!;
    let slow = true;
    invoke.mockImplementation(async (command, args) => {
      const result = await real(command, args);
      if (command === "read_dir" && args.path === ROOT && slow) await tree.promise;
      return result;
    });
    const reading = app.folder.refreshRoot(ROOT);
    await settle();
    slow = false;
    await app.folder.handleRename(file("deep.md"), `${ROOT}/docs`, "new.md");
    tree.resolve();
    await done(reading);
    const pane = app.manager.activePane();
    expect([pane.selectedFile()?.path, pane.editorContent()]).toEqual(["docs/new.md", "deep"]);
  });

  it("a file of the same name in another open folder keeps its place and its text", async () => {
    disk.set("/other/notes.md", "other");
    const app = await mountApp();
    await app.folder.openFolderPath("/other");
    await settle();
    await open(app, notes, app.manager.activePane(), "/other");
    await app.folder.handleRename(notes, ROOT, "renamed.md");
    await settle();
    await type("!");
    await autosave();
    expect([...disk].filter(([path]) => path !== `${ROOT}/doc.md`).sort()).toEqual([
      ["/other/notes.md", "other!"], [`${ROOT}/renamed.md`, "notes"],
    ]);
  });
});

describe("a save that takes long (MRK-186)", () => {
  const SLOW = "“notes.md” is still being saved. The disk is taking longer than usual.";

  /** `notes.md` edited, with a save that has no answer yet. */
  async function saving() {
    const app = await mountApp();
    await open(app, notes);
    const answers = slowDisk();
    await type("!");
    void app.folder.handleEditorSave();
    await vi.advanceTimersByTimeAsync(4_900);
    flush();
    return { app, answers };
  }

  it("is told after 5 seconds, not as a failure, and the notice leaves when the save ends", async () => {
    const { app, answers } = await saving();
    expect(strip()).toBeNull();
    await settle(50);
    expect(noticeText()).toBe(SLOW);
    expect([...strip()!.querySelectorAll("button")].map((el) => el.textContent)).toEqual(["Save a copy…"]);
    expect(isUnsaved(app, 0)).toBe(true);
    for (const answer of answers) answer(null);
    await settle();
    expect(strip()).toBeNull();
    expect([disk.get(`${ROOT}/notes.md`), isUnsaved(app, 0)]).toEqual(["notes!", false]);
  });

  it("stays while a later save still runs, and becomes the failure when that one is refused", async () => {
    const { app, answers } = await saving();
    await type("?");
    void app.folder.handleEditorSave();
    await settle(2_000);
    answers[0]!(null);
    await settle();
    expect(noticeText()).toBe(SLOW);
    for (const answer of answers) answer(FULL);
    await settle();
    expect(noticeText()).toBe(fullText("notes.md"));
    expect([...strip()!.querySelectorAll("button")].map((el) => el.textContent)).toEqual(["Try again", "Save a copy…"]);
  });

  it("each save has its own 5 seconds", async () => {
    const app = await mountApp();
    await open(app, notes);
    const answers = slowDisk();
    await type("!");
    void app.folder.handleEditorSave();
    await vi.advanceTimersByTimeAsync(2_000);
    void app.folder.handleEditorSave();
    answers[0]!(null);
    // The first one would be slow now; the autosave started 1 s after it.
    await vi.advanceTimersByTimeAsync(3_500);
    flush();
    expect(strip()).toBeNull();
    await settle(400);
    expect(noticeText()).toBe(SLOW);
  });

  it("a slow save that was refused does not make the next one slow", async () => {
    const { app, answers } = await saving();
    await settle(100);
    for (const answer of answers) answer(FULL);
    await settle();
    expect(noticeText()).toBe(fullText("notes.md"));
    void app.folder.handleEditorSave();
    // Nothing is unsaved: the failure is gone, and the new save just started.
    await replaceWith("notes");
    expect(strip()).toBeNull();
  });

  it("a save that ends in time shows nothing later", async () => {
    const { answers } = await saving();
    for (const answer of answers) answer(null);
    await settle(3_000);
    expect(strip()).toBeNull();
  });
});

describe("the file changed on the disk while its tab has unsaved text (MRK-198)", () => {
  const NOTES = `${ROOT}/notes.md`;
  const CHANGED = (name = "notes.md") => `“${name}” could not be saved. The file was changed somewhere else after the last save. Your text is still here.`;
  const state = (app: App, index = 0) => {
    const pane = app.manager.panes()[index]!;
    return { disk: disk.get(NOTES), screen: pane.editorContent(), unsaved: isUnsaved(app, index), notice: noticeText(index) };
  };
  const press = async (name: string, index = 0) => { button(name, index).click(); await settle(20); };
  const setText = async (text: string, index: number) => {
    const view = editor(index);
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, userEvent: "input.type" });
    await settle();
  };
  const undo = async (index = 0) => { undoEdit(editor(index)); await settle(); };

  /** `notes.md` has " mine" typed, and somebody else wrote "outside". */
  async function edited() {
    const app = await mountApp();
    await open(app, doc);
    await open(app, notes);
    await type(" mine");
    disk.set(NOTES, "outside");
    return app;
  }
  async function noticed() {
    const app = await edited();
    await changed(app);
    expect(noticeText()).toBe(CHANGED());
    return app;
  }

  const writers: Record<string, (app: App) => Promise<unknown>> = {
    "the autosave": () => autosave(),
    Save: (app) => app.folder.handleEditorSave(),
    "Save and close": (app) => {
      app.answers.push("confirm");
      const pane = app.manager.activePane();
      return done(app.closeTab(pane, pane.tabs.activeTabId()!));
    },
    "the close of the folder": async (app) => {
      app.answers.push("confirm");
      expect(await done(app.folder.requestCloseRoot(ROOT))).toBe(false);
    },
    "the exit": async (app) => {
      await done(app.leaving.quit());
      expect([app.asked, app.exits]).toEqual([[["notes.md"]], []]);
    },
    "the update": async (app) => {
      const install = vi.fn(async () => {});
      await done(app.leaving.update(install));
      expect(app.asked).toEqual([["notes.md"]]);
      expect(install).not.toHaveBeenCalled();
    },
  };
  for (const [writer, run] of Object.entries(writers)) {
    it(`${writer} writes nothing, both texts stay, and the notice asks which one`, async () => {
      const app = await edited();
      await run(app);
      await settle(20);
      expect(written()).toEqual([]);
      expect(state(app)).toEqual({ disk: "outside", screen: "notes mine", unsaved: true, notice: CHANGED() });
      expect(buttons()).toEqual(CHOICES);
      expect(app.toasts).toEqual([]);
    });
  }

  it("the watcher gives the notice at once, before any save and without another key", async () => {
    const app = await edited();
    const waited = invoke.mock.calls.length;
    await done(app.loader.handleWatcherChange([NOTES], "focused"));
    expect(invoke.mock.calls.slice(waited).map(([command]) => command)).not.toContain("write_file");
    expect(state(app)).toEqual({ disk: "outside", screen: "notes mine", unsaved: true, notice: CHANGED() });
    expect(buttons()).toEqual(CHOICES);
  });

  it("a tab nobody sees learns it too, also without the automatic refresh", async () => {
    const app = await edited();
    const pane = app.manager.activePane();
    const id = pane.tabs.activeTabId()!;
    app.state.setAutoRefresh(false);
    await open(app, doc);
    await changed(app);
    expect(strip()).toBeNull();
    await showTab(app, pane, id);
    expect(state(app)).toEqual({ disk: "outside", screen: "notes mine", unsaved: true, notice: CHANGED() });
  });

  describe("Keep my text", () => {
    it("writes it over the disk, also when that changed again, and the tab saves alone again", async () => {
      const app = await noticed();
      await type("!");
      disk.set(NOTES, "outside, twice");
      await press("Keep my text");
      expect(state(app)).toEqual({ disk: "notes mine!", screen: "notes mine!", unsaved: false, notice: null });
      await changed(app);
      await type("?");
      await autosave();
      expect(state(app)).toEqual({ disk: "notes mine!?", screen: "notes mine!?", unsaved: false, notice: null });
    });

    it("refused by the disk: the notice says why, still offers the choice, and pressing it again writes", async () => {
      const app = await noticed();
      refuse = () => FULL;
      await press("Keep my text");
      expect([noticeText(), buttons(), disk.get(NOTES)]).toEqual([fullText("notes.md"), CHOICES, "outside"]);
      refuse = () => null;
      await press("Keep my text");
      expect(state(app)).toEqual({ disk: "notes mine", screen: "notes mine", unsaved: false, notice: null });
    });

    it("what is typed while it writes is an ordinary edit", async () => {
      const app = await noticed();
      const answers = slowDisk();
      await press("Keep my text");
      await type(" and more");
      await autosave();
      answers[0]!(null);
      await settle();
      refuse = () => null;
      for (const answer of answers) answer(null);
      await autosave();
      expect(state(app)).toEqual({ disk: "notes mine and more", screen: "notes mine and more", unsaved: false, notice: null });
    });

    it("after a rename with the notice open, writes to the new name only", async () => {
      const app = await noticed();
      await app.folder.handleRename(notes, ROOT, "renamed.md");
      await settle();
      expect(noticeText()).toBe(CHANGED("renamed.md"));
      await press("Keep my text");
      expect([disk.get(`${ROOT}/renamed.md`), disk.has(NOTES), strip()]).toEqual(["notes mine", false, null]);
    });

    it("a file deleted after the notice is made again", async () => {
      const app = await noticed();
      disk.delete(NOTES);
      await press("Keep my text");
      expect(state(app)).toEqual({ disk: "notes mine", screen: "notes mine", unsaved: false, notice: null });
    });
  });

  describe("Use the one on disk", () => {
    it("shows the newest one, clean, and one Undo brings the text back as unsaved text", async () => {
      const app = await noticed();
      disk.set(NOTES, "outside, twice");
      await press("Use the one on disk");
      expect(state(app)).toEqual({ disk: "outside, twice", screen: "outside, twice", unsaved: false, notice: null });
      expect(editor().state.doc.toString()).toBe("outside, twice");
      await autosave();
      expect([written(), app.asked]).toEqual([[], []]);
      await undo();
      expect(state(app)).toEqual({ disk: "outside, twice", screen: "notes mine", unsaved: true, notice: null });
      expect(editor().state.doc.toString()).toBe("notes mine");
      await autosave();
      expect(state(app)).toEqual({ disk: "notes mine", screen: "notes mine", unsaved: false, notice: null });
    });

    it("the text comes back also after a visit to another tab", async () => {
      const app = await noticed();
      const pane = app.manager.activePane();
      const id = pane.tabs.activeTabId()!;
      await press("Use the one on disk");
      await open(app, doc);
      await showTab(app, pane, id);
      await undo();
      expect(pane.editorContent()).toBe("notes mine");
    });

    it("in preview it shows the disk too, and Undo works when the person goes back to Edit", async () => {
      const app = await noticed();
      const pane = app.manager.activePane();
      pane.setEditorMode("preview");
      await settle();
      await press("Use the one on disk");
      await settle(200);
      expect(state(app)).toEqual({ disk: "outside", screen: "outside", unsaved: false, notice: null });
      expect(pane.html()).toBe("<p>outside</p>");
      pane.setEditorMode("edit");
      await settle();
      await undo();
      expect(pane.editorContent()).toBe("notes mine");
    });

    it("the file cannot be read: the text stays, and the notice says why", async () => {
      const app = await noticed();
      disk.delete(NOTES);
      await press("Use the one on disk");
      expect([app.manager.activePane().editorContent(), isUnsaved(app, 0)]).toEqual(["notes mine", true]);
      expect(noticeText()).toContain("no longer there");
      expect(buttons()).toEqual(CHOICES);
    });
  });

  describe("the notice goes away by itself", () => {
    it("when the disk has the last saved text again, and the edit is saved as any other", async () => {
      const app = await noticed();
      disk.set(NOTES, "notes");
      await changed(app);
      expect(state(app)).toEqual({ disk: "notes", screen: "notes mine", unsaved: true, notice: null });
      await autosave();
      expect(state(app)).toEqual({ disk: "notes mine", screen: "notes mine", unsaved: false, notice: null });
    });

    it("when the disk has the text of the tab, which is then saved, with no write", async () => {
      const app = await noticed();
      disk.set(NOTES, "notes mine");
      await changed(app);
      expect(state(app)).toEqual({ disk: "notes mine", screen: "notes mine", unsaved: false, notice: null });
      expect(written()).toEqual([]);
    });

    it("also after a rename while it was there", async () => {
      const app = await noticed();
      await app.folder.handleRename(notes, ROOT, "renamed.md");
      await settle();
      disk.set(`${ROOT}/renamed.md`, "notes");
      await changed(app, `${ROOT}/renamed.md`);
      expect([strip(), isUnsaved(app, 0)]).toEqual([null, true]);
      await autosave();
      expect(disk.get(`${ROOT}/renamed.md`)).toBe("notes mine");
    });

    it("not when the disk has a third text", async () => {
      const app = await noticed();
      disk.set(NOTES, "a third one");
      await changed(app);
      await autosave();
      expect(state(app)).toEqual({ disk: "a third one", screen: "notes mine", unsaved: true, notice: CHANGED() });
    });
  });

  it("closed with Discard while the notice is open: the disk keeps the text of the other", async () => {
    const app = await noticed();
    const pane = app.manager.activePane();
    app.answers.push("deny");
    await done(app.closeTab(pane, pane.tabs.activeTabId()!));
    await settle();
    expect([disk.get(NOTES), written(), strip()]).toEqual(["outside", [], null]);
  });

  describe("our own work is never taken for the change of somebody else", () => {
    /** Fails when the notice shows, even for a moment. */
    function noNotice() {
      const seen: string[] = [];
      const observer = new MutationObserver(() => { if (strip()) seen.push(noticeText()!); });
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
      return () => { observer.disconnect(); expect(seen).toEqual([]); };
    }

    it("typing for a while, with the event of each save, also a late one", async () => {
      const app = await mountApp();
      await open(app, notes);
      const check = noNotice();
      for (const key of ["a", "b", "c"]) {
        await type(key);
        await autosave();
        await type(".");
        await changed(app);
      }
      await autosave();
      check();
      expect(state(app)).toEqual({ disk: "notesa.b.c.", screen: "notesa.b.c.", unsaved: false, notice: null });
    });

    it("a slow save that is on the disk before its answer, with more text and another save", async () => {
      const app = await mountApp();
      await open(app, notes);
      const check = noNotice();
      const answers = slowDisk();
      await type("1");
      void app.folder.handleEditorSave();
      await settle();
      disk.set(NOTES, "notes1");
      await type("2");
      const looking = app.loader.handleWatcherChange([NOTES], "recursive");
      void app.folder.handleEditorSave();
      await settle();
      expect(written().map(([, text]) => text)).toEqual(["notes1", "notes12"]);
      for (const answer of answers) answer(null);
      await looking;
      await settle(100);
      check();
      expect(state(app)).toEqual({ disk: "notes12", screen: "notes12", unsaved: false, notice: null });
    });

    it("a rename with unsaved text, and an included file that changed", async () => {
      const app = await mountApp();
      await open(app, notes);
      app.manager.activePane().tabs.updateTabContent(app.manager.activePane().tabs.activeTabId()!, { includePaths: ["doc.md"] });
      const check = noNotice();
      await type("!");
      disk.set(`${ROOT}/doc.md`, "included, changed");
      await changed(app, `${ROOT}/doc.md`);
      await app.folder.handleRename(notes, ROOT, "renamed.md");
      await changed(app, NOTES);
      await changed(app, `${ROOT}/renamed.md`);
      await autosave();
      check();
      expect(disk.get(`${ROOT}/renamed.md`)).toBe("notes!");
      expect(disk.has(NOTES)).toBe(false);
    });

    it("the save of the other pane, also after a rename: only a Save there asks", async () => {
      const app = await mountApp();
      await open(app, notes);
      await bothPanes(app);
      await type(" one", 0);
      await type(" two", 1);
      await focusPane(app, 0);
      await app.folder.handleEditorSave();
      expect(disk.get(NOTES)).toBe("notes one");
      await changed(app);
      await app.folder.handleRename(notes, ROOT, "renamed.md");
      await changed(app, `${ROOT}/renamed.md`);
      expect([noticeText(0), noticeText(1)]).toEqual([null, null]);
      await focusPane(app, 1);
      await app.folder.handleEditorSave();
      await settle();
      expect([noticeText(0), noticeText(1), disk.get(`${ROOT}/renamed.md`)]).toEqual([null, CHANGED("renamed.md"), "notes one"]);
    });

    it("but our old text written back by somebody else, after a third one was read, is a change", async () => {
      const app = await mountApp();
      await open(app, notes);
      await type("!");
      await autosave();
      disk.set(NOTES, "third");
      await changed(app);
      expect(app.manager.activePane().editorContent()).toBe("third");
      await type("?");
      disk.set(NOTES, "notes!");
      await autosave();
      expect(state(app)).toEqual({ disk: "notes!", screen: "third?", unsaved: true, notice: CHANGED() });
    });
  });

  describe("our own text, put back by somebody else, is not ours any more", () => {
    /** We save v2; `git stash` puts v1 back and the clean tab shows it; the person
     *  types; `git stash pop` brings v2 back. */
    async function popped() {
      const app = await mountApp();
      await open(app, notes);
      await type(" v2");
      await autosave();
      await changed(app);
      disk.set(NOTES, "notes");
      await changed(app);
      expect(state(app)).toEqual({ disk: "notes", screen: "notes", unsaved: false, notice: null });
      await type(" typed");
      return app;
    }
    const pop = () => { disk.set(NOTES, "notes v2"); };
    const heldBack = { disk: "notes v2", screen: "notes typed", unsaved: true, notice: CHANGED() };

    it("the autosave holds", async () => {
      const app = await popped();
      pop();
      await autosave();
      expect(state(app)).toEqual(heldBack);
    });

    it("the event gives the notice at once, and the autosave holds", async () => {
      const app = await popped();
      pop();
      await changed(app);
      expect(state(app)).toEqual(heldBack);
      await autosave();
      expect(state(app)).toEqual(heldBack);
    });

    it("Save and close holds, and the tab stays open", async () => {
      const app = await popped();
      pop();
      app.answers.push("confirm");
      const pane = app.manager.activePane();
      await done(app.closeTab(pane, pane.tabs.activeTabId()!));
      expect(state(app)).toEqual(heldBack);
    });

    it("in Preview the event gives the notice, and Edit saves nothing", async () => {
      const app = await popped();
      app.manager.activePane().setEditorMode("preview");
      await settle();
      pop();
      await changed(app);
      expect(state(app)).toEqual(heldBack);
      app.manager.activePane().setEditorMode("edit");
      await autosave();
      expect(state(app)).toEqual(heldBack);
    });

    it("the exit asks, and the notice is there after Cancel", async () => {
      const app = await popped();
      pop();
      await done(app.leaving.quit());
      expect([app.asked, app.exits]).toEqual([[["notes.md"]], []]);
      expect(state(app)).toEqual(heldBack);
    });

    it("a clean tab just shows it", async () => {
      const app = await popped();
      await undo();
      pop();
      await changed(app);
      expect(state(app)).toEqual({ disk: "notes v2", screen: "notes v2", unsaved: false, notice: null });
    });

    it("the other pane, with its text typed over v1, holds too", async () => {
      const app = await mountApp();
      await open(app, notes);
      await bothPanes(app);
      await type(" two", 1);
      await focusPane(app, 0);
      await type(" v2", 0);
      await autosave();
      await changed(app);
      // Our own write so far: no notice in the other pane.
      expect([disk.get(NOTES), noticeText(1)]).toEqual(["notes v2", null]);
      disk.set(NOTES, "notes");
      await changed(app);
      pop();
      await changed(app);
      expect([noticeText(1), app.manager.panes()[1]!.editorContent()]).toEqual([CHANGED(), "notes two"]);
    });

    it("a text whose write failed and left nothing, written by somebody else later", async () => {
      const app = await mountApp();
      await open(app, notes);
      const view = editor();
      view.dispatch({ changes: { from: 0, insert: "v2 " }, userEvent: "input.type" });
      refuse = () => FULL;
      await autosave();
      // The disk still has the old text, and the app sees it.
      await changed(app);
      refuse = () => null;
      disk.set(NOTES, "v2 notes");
      await type(" more");
      await autosave();
      expect(state(app)).toEqual({ disk: "v2 notes", screen: "v2 notes more", unsaved: true, notice: CHANGED() });
    });
  });

  describe("the writes of the exit and of Save and close are ours", () => {
    it("two panes with different texts, Quit writes one, Cancel: what is typed in the other does not replace it, and the notice asks", async () => {
      const app = await mountApp();
      await open(app, notes);
      await bothPanes(app);
      await type(" one", 0);
      await type(" two", 1);
      await focusPane(app, 1);
      await done(app.leaving.quit());
      expect([app.exits, disk.get(NOTES)]).toEqual([[], "notes two"]);
      await changed(app);
      expect([noticeText(0), noticeText(1)]).toEqual([CHANGED(), null]);
      await focusPane(app, 0);
      await type("?", 0);
      await autosave();
      expect([disk.get(NOTES), noticeText(0)]).toEqual(["notes two", CHANGED()]);
    });

    it("what is typed in the other pane during Save and close goes on alone", async () => {
      const app = await mountApp();
      await open(app, notes);
      await bothPanes(app);
      await type(" same", 0);
      await type(" same", 1);
      const answers = slowDisk();
      app.answers.push("confirm");
      const [first] = app.manager.panes();
      const closing = app.closeTab(first!, first!.tabs.activeTabId()!);
      await settle();
      await type(" more", 1);
      answers[0]!(null);
      await done(closing);
      refuse = () => null;
      expect(disk.get(NOTES)).toBe("notes same");
      await changed(app);
      expect(noticeText(1)).toBeNull();
      await autosave();
      expect([disk.get(NOTES), noticeText(1)]).toEqual(["notes same more", null]);
    });

    it("the watcher holds the tab while Save and close reads the file: nothing is written", async () => {
      const app = await mountApp();
      await open(app, notes);
      await type(" mine");
      const answer = Promise.withResolvers<void>();
      const real = invoke.getMockImplementation()!;
      let slow = true;
      invoke.mockImplementation(async (command, args) => {
        if (command !== "read_file" || !slow) return real(command, args);
        slow = false;
        await answer.promise;
        return "notes";
      });
      app.answers.push("confirm");
      const pane = app.manager.activePane();
      const closing = app.closeTab(pane, pane.tabs.activeTabId()!);
      await settle();
      disk.set(NOTES, "outside");
      await changed(app);
      expect(noticeText()).toBe(CHANGED());
      answer.resolve();
      await done(closing);
      expect(state(app)).toEqual({ disk: "outside", screen: "notes mine", unsaved: true, notice: CHANGED() });
    });
  });

  describe("around our read and our write", () => {
    it("typing during the read: the text of the save is written, and then the newer one", async () => {
      const app = await mountApp();
      await open(app, notes);
      const read = Promise.withResolvers<void>();
      const real = invoke.getMockImplementation()!;
      let slow = true;
      invoke.mockImplementation(async (command, args) => {
        if (command === "read_file" && slow) { slow = false; await read.promise; }
        return real(command, args);
      });
      await type("1");
      void app.folder.handleEditorSave();
      await type("2");
      // A newer save whose read answers first: the older text never lands after it.
      await app.folder.handleEditorSave();
      expect(disk.get(NOTES)).toBe("notes12");
      read.resolve();
      await settle();
      await autosave();
      expect(written().map(([, text]) => text)).toEqual(["notes12"]);
      expect(state(app)).toEqual({ disk: "notes12", screen: "notes12", unsaved: false, notice: null });
    });

    it("the read of an older save answers while a newer one is being written: the older text is not written after it", async () => {
      const app = await mountApp();
      await open(app, notes);
      const read = Promise.withResolvers<void>();
      const real = invoke.getMockImplementation()!;
      let slow = true;
      invoke.mockImplementation(async (command, args) => {
        if (command === "read_file" && slow) { slow = false; await read.promise; return "notes"; }
        return real(command, args);
      });
      const answers = slowDisk();
      await type("1");
      void app.folder.handleEditorSave();
      await type("2");
      void app.folder.handleEditorSave();
      await settle();
      read.resolve();
      await settle();
      expect(written().map(([, text]) => text)).toEqual(["notes12"]);
      for (const answer of answers) answer(null);
      await settle();
      expect(state(app)).toEqual({ disk: "notes12", screen: "notes12", unsaved: false, notice: null });
    });

    it("somebody else writes during the read: nothing is written", async () => {
      const app = await mountApp();
      await open(app, notes);
      const read = Promise.withResolvers<void>();
      const real = invoke.getMockImplementation()!;
      invoke.mockImplementation(async (command, args) => {
        if (command === "read_file") await read.promise;
        return real(command, args);
      });
      await type(" mine");
      void app.folder.handleEditorSave();
      await settle();
      disk.set(NOTES, "outside");
      read.resolve();
      await settle();
      expect(written()).toEqual([]);
      expect(state(app)).toEqual({ disk: "outside", screen: "notes mine", unsaved: true, notice: CHANGED() });
    });

    it("somebody else writes right after our write, before its answer: the next save holds", async () => {
      const app = await mountApp();
      await open(app, notes);
      const answers = slowDisk();
      await type("1");
      void app.folder.handleEditorSave();
      await settle();
      const landed = disk.set.bind(disk);
      disk.set = (path) => landed(path, "outside");
      answers[0]!(null);
      await settle();
      disk.set = landed;
      refuse = () => null;
      await type("2");
      await autosave();
      expect(state(app)).toEqual({ disk: "outside", screen: "notes12", unsaved: true, notice: CHANGED() });
    });

    it("a disk that takes long to be read is told, as one that takes long to write", async () => {
      const app = await mountApp();
      await open(app, notes);
      const real = invoke.getMockImplementation()!;
      invoke.mockImplementation((command, args) => (command === "read_file" ? new Promise(() => {}) : real(command, args)));
      await type("1");
      void app.folder.handleEditorSave();
      await settle(1_500);
      expect(noticeText()).toContain("still being saved");
    });
  });

  it("the other pane finds a change while our write is on its way: the pane that wrote is held no more", async () => {
    const app = await mountApp();
    await open(app, notes);
    await bothPanes(app);
    await type(" one", 0);
    await type(" two", 1);
    await focusPane(app, 0);
    const answers = slowDisk();
    void app.folder.handleEditorSave();
    await settle();
    disk.set(NOTES, "outside");
    await focusPane(app, 1);
    await app.folder.handleEditorSave();
    await settle();
    expect([noticeText(0), noticeText(1)]).toEqual([CHANGED(), CHANGED()]);
    await type(" more", 0);
    answers[0]!(null);
    await settle();
    refuse = () => null;
    expect(noticeText(0)).toBeNull();
    await focusPane(app, 0);
    await autosave();
    expect(state(app)).toEqual({ disk: "notes one more", screen: "notes one more", unsaved: false, notice: null });
    expect([app.manager.panes()[1]!.editorContent(), noticeText(1)]).toEqual(["notes two", CHANGED()]);
  });

  describe("the file in two panes", () => {
    /** Different unsaved text in each pane, and "outside" on the disk. */
    async function both() {
      const app = await mountApp();
      await open(app, notes);
      await bothPanes(app);
      await type(" one", 0);
      await type(" two", 1);
      disk.set(NOTES, "outside");
      return app;
    }
    const screens = (app: App) => app.manager.panes().map((_pane, index) => {
      const { screen, unsaved, notice } = state(app, index);
      return [screen, unsaved, notice];
    });

    for (const how of ["the watcher", "a save of one of them"] as const) {
      it(`both say it after ${how}`, async () => {
        const app = await both();
        if (how === "the watcher") await changed(app);
        else await app.folder.handleEditorSave();
        await settle();
        expect(screens(app)).toEqual([["notes one", true, CHANGED()], ["notes two", true, CHANGED()]]);
        expect(written()).toEqual([]);
      });
    }

    for (const pressed of [0, 1]) {
      const mine = ["notes one", "notes two"][pressed]!;
      const theirs = ["notes one", "notes two"][1 - pressed]!;
      it(`Keep my text in pane ${pressed + 1} settles both, and Undo in the other brings its text back`, async () => {
        const app = await both();
        await changed(app);
        const active = app.manager.activePaneIndex();
        await press("Keep my text", pressed);
        expect(disk.get(NOTES)).toBe(mine);
        expect(screens(app)).toEqual([[mine, false, null], [mine, false, null]]);
        // The text of the other pane changed, and the person stays where they were.
        expect(app.manager.activePaneIndex()).toBe(active);
        await undo(1 - pressed);
        expect(screens(app)[1 - pressed]).toEqual([theirs, true, null]);
      });

      it(`Use the one on disk in pane ${pressed + 1} settles both, and Undo brings back the text of each`, async () => {
        const app = await both();
        await changed(app);
        await press("Use the one on disk", pressed);
        expect(screens(app)).toEqual([["outside", false, null], ["outside", false, null]]);
        await undo(0);
        await undo(1);
        expect(screens(app)).toEqual([["notes one", true, null], ["notes two", true, null]]);
        expect(disk.get(NOTES)).toBe("outside");
      });
    }

    it("the same text in both: Keep my text settles both", async () => {
      const app = await both();
      await setText("notes one", 1);
      await changed(app);
      await press("Keep my text", 1);
      await settle(20);
      expect(screens(app)).toEqual([["notes one", false, null], ["notes one", false, null]]);
    });

    for (const choice of ["Keep my text", "Use the one on disk"]) {
      it(`${choice} asks before it drops a text that only another tab has: No changes nothing`, async () => {
        const app = await both();
        await changed(app);
        const [first] = app.manager.panes();
        await focusPane(app, 0);
        const id = first!.tabs.activeTabId()!;
        await open(app, doc, first);
        await press(choice, 1);
        expect(app.asked).toEqual([["drop notes.md"]]);
        expect(disk.get(NOTES)).toBe("outside");
        expect(first!.tabs.getTab(id)!.editorContent).toBe("notes one");
        expect(noticeText(1)).toBe(CHANGED());

        app.answers.push("confirm");
        await press(choice, 1);
        const kept = choice === "Keep my text" ? "notes two" : "outside";
        expect([disk.get(NOTES), noticeText(1), app.manager.panes()[1]!.editorContent()]).toEqual([kept, null, kept]);
        await showTab(app, first!, id);
        expect(state(app, 0)).toEqual({ disk: kept, screen: kept, unsaved: false, notice: null });
      });
    }
  });

  describe("what the disk can have", () => {
    it("the file was deleted: the save makes it again, as before", async () => {
      const app = await mountApp();
      await open(app, notes);
      await type("!");
      disk.delete(NOTES);
      await autosave();
      expect(state(app)).toEqual({ disk: "notes!", screen: "notes!", unsaved: false, notice: null });
    });

    for (const [what, text] of [["nothing", ""], ["a very large text", `${"a long line ".repeat(1_000)}\n`.repeat(100)], ["a text without a last line end", "a\nb"], ["a text with a BOM", "\uFEFFoutside"], ["only \\r", "a\rb\r"]] as const) {
      it(`${what}: it is not replaced, and it can be used`, async () => {
        const app = await edited();
        disk.set(NOTES, text);
        await autosave();
        expect([written(), noticeText()]).toEqual([[], CHANGED()]);
        await press("Use the one on disk");
        expect(disk.get(NOTES)).toBe(text);
        expect([app.manager.activePane().editorContent() === text.replaceAll("\r", "\n"), isUnsaved(app, 0), strip()]).toEqual([true, false, null]);
        await undo();
        expect(app.manager.activePane().editorContent()).toBe("notes mine");
      });
    }

    it("no text at all: nothing is written until the person keeps theirs", async () => {
      const app = await edited();
      const real = invoke.getMockImplementation()!;
      invoke.mockImplementation(async (command, args) => {
        if (command === "read_file" && disk.get(args.path!) === "outside") throw "stream did not contain valid UTF-8";
        return real(command, args);
      });
      await autosave();
      expect([written(), buttons()]).toEqual([[], CHOICES]);
      expect(noticeText()).toContain("valid UTF-8");
      await press("Use the one on disk");
      expect([app.manager.activePane().editorContent(), isUnsaved(app, 0), buttons()]).toEqual(["notes mine", true, CHOICES]);
      await press("Keep my text");
      expect(state(app)).toEqual({ disk: "notes mine", screen: "notes mine", unsaved: false, notice: null });
    });

    it("a read that is refused says nothing about the disk: nothing is written, and Try again does it later", async () => {
      const app = await mountApp();
      await open(app, notes);
      await type("!");
      const real = invoke.getMockImplementation()!;
      let refused = true;
      invoke.mockImplementation(async (command, args) => {
        if (command === "read_file" && refused) throw DENIED;
        return real(command, args);
      });
      await autosave();
      expect([written(), noticeText(), buttons()]).toEqual([[], deniedText("notes.md"), ["Try again", "Save a copy…"]]);
      refused = false;
      await press("Try again");
      expect(state(app)).toEqual({ disk: "notes!", screen: "notes!", unsaved: false, notice: null });
    });
  });

  describe("line ends (MRK-239)", () => {
    const CRLF = "one\r\ntwo\r\nthree\r\n";
    const replaceLine = async (from: string, to: string, index = 0) => {
      const view = editor(index);
      const at = view.state.doc.toString().indexOf(from);
      view.dispatch({ changes: { from: at, to: at + from.length, insert: to }, userEvent: "input.type" });
      await settle();
    };
    async function openWith(raw: string) {
      disk.set(NOTES, raw);
      const app = await mountApp();
      await open(app, doc);
      await open(app, notes);
      return app;
    }

    for (const [name, run] of Object.entries({
      "the autosave": async () => { await autosave(); },
      "Save and close": async (app: App) => {
        app.answers.push("confirm");
        const pane = app.manager.activePane();
        await done(app.closeTab(pane, pane.tabs.activeTabId()!));
      },
      "the exit": async (app: App) => { await done(app.leaving.quit()); expect(app.exits).toEqual([0]); },
    })) {
      it(`${name}: one letter changes one line of the disk`, async () => {
        const app = await openWith(CRLF);
        await replaceLine("two", "twO");
        await run(app);
        await settle();
        expect(disk.get(NOTES)).toBe("one\r\ntwO\r\nthree\r\n");
      });
    }

    it("a file just opened is not unsaved, and undoing everything takes the mark off", async () => {
      const app = await openWith(CRLF);
      expect(isUnsaved(app, 0)).toBe(false);
      await replaceLine("two", "2");
      expect(isUnsaved(app, 0)).toBe(true);
      await undo();
      expect(isUnsaved(app, 0)).toBe(false);
      await autosave();
      expect([written(), disk.get(NOTES)]).toEqual([[], CRLF]);
    });

    it("mixed ends: the lines nobody touched keep theirs, the changed one gets the most common", async () => {
      const app = await openWith("a\nb\r\nc\nd\r\ne\r\n");
      await replaceLine("c", "C");
      await autosave();
      expect(disk.get(NOTES)).toBe("a\nb\r\nC\r\nd\r\ne\r\n");
      expect(isUnsaved(app, 0)).toBe(false);
    });

    it("the comparison with the disk works: no notice for our writes, one for the others, and it leaves by itself", async () => {
      const app = await openWith(CRLF);
      await replaceLine("two", "2");
      await changed(app);
      await autosave();
      await replaceLine("three", "3");
      await changed(app);
      expect(strip()).toBeNull();
      disk.set(NOTES, "one\r\nTWO\r\n");
      await changed(app);
      expect(noticeText()).toBe(CHANGED());
      disk.set(NOTES, "one\r\n2\r\nthree\r\n");
      await changed(app);
      expect(strip()).toBeNull();
      await autosave();
      expect(disk.get(NOTES)).toBe("one\r\n2\r\n3\r\n");
    });

    it("only the line ends changed outside: no question, and the file keeps the new ones", async () => {
      const app = await openWith("one\ntwo\n");
      await replaceLine("two", "2");
      disk.set(NOTES, "one\r\ntwo\r\n");
      await changed(app);
      await autosave();
      expect([strip(), disk.get(NOTES)]).toEqual([null, "one\r\n2\r\n"]);
    });

    it("a file that is gone, or that a failed save cut, gets back the ends it had, also under another name", async () => {
      const app = await openWith(CRLF);
      await app.folder.handleRename(notes, ROOT, "renamed.md");
      await settle();
      const path = `${ROOT}/renamed.md`;
      await replaceLine("two", "2");
      disk.delete(path);
      await autosave();
      expect(disk.get(path)).toBe("one\r\n2\r\nthree\r\n");
      refuse = () => { disk.set(path, "one"); return FULL; };
      await replaceLine("three", "3");
      await autosave();
      refuse = () => null;
      await press("Try again");
      expect(disk.get(path)).toBe("one\r\n2\r\n3\r\n");
    });

    it("mixed ends, and a failed save that cut the file after its first line: the rest has the ends it had", async () => {
      const app = await openWith("a\nb\r\nc\r\nd\r\n");
      refuse = () => { disk.set(NOTES, "a\n"); return FULL; };
      await replaceLine("c", "C");
      await autosave();
      refuse = () => null;
      await press("Try again");
      expect(disk.get(NOTES)).toBe("a\nb\r\nC\r\nd\r\n");
    });

    it("Keep my text and Save a copy write the ends of the file", async () => {
      const app = await openWith(CRLF);
      await replaceLine("two", "2");
      disk.set(NOTES, "one\r\nTWO\r\nthree\r\n");
      await changed(app);
      picked = "/elsewhere/copy.md";
      await press("Save a copy…");
      expect(disk.get("/elsewhere/copy.md")).toBe("one\r\n2\r\nthree\r\n");
      await press("Keep my text");
      expect(disk.get(NOTES)).toBe("one\r\n2\r\nthree\r\n");
    });
  });

  it("speaks the three languages", async () => {
    await noticed();
    switchLocale("pt-BR");
    flush();
    expect(buttons()).toEqual(["Manter o meu texto", "Usar o do disco", "Salvar uma cópia…"]);
    switchLocale("es");
    flush();
    expect(buttons()).toEqual(["Conservar mi texto", "Usar el del disco", "Guardar una copia…"]);
  });
});

describe("a text is saved a second after the last key, wherever the person goes (MRK-250)", () => {
  const NOTES = `${ROOT}/notes.md`;
  const DOC = `${ROOT}/doc.md`;
  const changedText = "“notes.md” could not be saved. The file was changed somewhere else after the last save. Your text is still here.";
  const after = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); flush(); await vi.advanceTimersByTimeAsync(0); flush(); };
  const tabOf = (app: App, name: string) => {
    for (const pane of app.manager.panes()) {
      const tab = pane.tabs.tabs().find((each) => each.filePath === name);
      if (!tab) continue;
      const shown = pane.tabs.activeTabId() === tab.id;
      const [text, saved] = shown ? [pane.editorContent(), pane.savedContent()] : [tab.editorContent, tab.savedContent];
      return { text, unsaved: text !== saved };
    }
    return null;
  };

  /** notes.md in pane 1 and doc.md in pane 2; the person is in pane 1. */
  async function twoFiles() {
    const app = await mountApp();
    await open(app, notes);
    app.manager.splitFromActive();
    flush();
    await open(app, doc);
    await focusPane(app, 0);
    return app;
  }

  const exits: Record<string, (app: App) => Promise<void> | void> = {
    "the other pane": (app) => { app.manager.setActivePane(1); },
    "another tab": async (app) => { void app.actions.openFile(file("third.md"), ROOT, true); },
    "a file that takes the place of a preview": async (app) => { void app.actions.openFile(file("third.md"), ROOT, false); },
    "Preview": (app) => { app.manager.activePane().setEditorMode("preview"); },
    "Split": (app) => { app.manager.activePane().setEditorMode("split"); },
    "nowhere": () => {},
  };
  for (const [where, go] of Object.entries(exits)) {
    it(`then goes to: ${where}`, async () => {
      disk.set(`${ROOT}/third.md`, "third");
      const app = await twoFiles();
      await type(" typed", 0);
      await after(500);
      await go(app);
      await after(400);
      expect(disk.get(NOTES)).toBe("notes");
      expect(tabOf(app, "notes.md")).toEqual({ text: "notes typed", unsaved: true });
      await after(200);
      expect(disk.get(NOTES)).toBe("notes typed");
      expect(tabOf(app, "notes.md")).toEqual({ text: "notes typed", unsaved: false });
      await after(5_000);
      expect(written()).toEqual([[NOTES, "notes typed"]]);
      expect(disk.get(DOC)).toBe("doc");
    });
  }

  it("each file keeps its own time and its own mark: typing in the other pane delays and clears nothing", async () => {
    const app = await twoFiles();
    await type(" a", 0);
    await focusPane(app, 1);
    for (let i = 0; i < 8; i += 1) { await type("b", 1); await after(200); }
    expect([disk.get(NOTES), disk.get(DOC)]).toEqual(["notes a", "doc"]);
    expect([tabOf(app, "notes.md")!.unsaved, tabOf(app, "doc.md")!.unsaved]).toEqual([false, true]);
    await after(1_000);
    expect([disk.get(DOC), tabOf(app, "doc.md")!.unsaved]).toEqual(["docbbbbbbbb", false]);
  });

  it("a write in progress of one pane while the other becomes active: each text goes to its file", async () => {
    const app = await twoFiles();
    const answers = slowDisk();
    await type(" a", 0);
    await after(1_050);
    await focusPane(app, 1);
    await type(" b", 1);
    await after(1_050);
    for (const answer of answers) answer(null);
    await after(100);
    expect([disk.get(NOTES), disk.get(DOC)]).toEqual(["notes a", "doc b"]);
    expect([tabOf(app, "notes.md")!.unsaved, tabOf(app, "doc.md")!.unsaved]).toEqual([false, false]);
  });

  describe("the pane in the background never writes over an outside change", () => {
    for (const how of ["with no event", "with the event"] as const) {
      it(`it holds, and the notice waits there, ${how}`, async () => {
        const app = await twoFiles();
        await type(" mine", 0);
        app.manager.setActivePane(1);
        flush();
        disk.set(NOTES, "outside");
        if (how === "with the event") await changed(app);
        await after(5_000);
        expect([disk.get(NOTES), written()]).toEqual(["outside", []]);
        expect(noticeText(0)).toContain("changed somewhere else");
        expect([noticeText(1), app.manager.activePaneIndex()]).toEqual([null, 1]);
        button("Keep my text", 0).click();
        await settle();
        expect([disk.get(NOTES), noticeText(0)]).toEqual(["notes mine", null]);
      });
    }

    it("a tab in the background: the notice is there when the person comes back", async () => {
      const app = await twoFiles();
      const [first] = app.manager.panes();
      const id = first!.tabs.activeTabId()!;
      await type(" mine", 0);
      await open(app, doc, first);
      disk.set(NOTES, "outside");
      await after(2_000);
      expect([disk.get(NOTES), noticeText(0)]).toEqual(["outside", null]);
      await showTab(app, first!, id);
      expect(noticeText(0)).toContain("changed somewhere else");
    });
  });

  describe("the same file in two panes, with one text each", () => {
    async function twoTexts() {
      const app = await mountApp();
      await open(app, notes);
      await bothPanes(app);
      await type(" one", 0);
      await type(" two", 1);
      return app;
    }

    it("the one being edited is saved once; the other is asked about, and nothing alternates", async () => {
      const app = await twoTexts();
      for (let i = 0; i < 5; i += 1) {
        await after(1_100);
        await changed(app);
      }
      expect(written()).toEqual([[NOTES, "notes two"]]);
      expect([isUnsaved(app, 0), isUnsaved(app, 1), noticeText(0), noticeText(1)]).toEqual([true, false, changedText, null]);
      await done(app.leaving.quit());
      expect([app.asked, app.exits]).toEqual([[["notes.md"]], []]);
    });

    it("the other is not saved when the person goes back to it: it is asked about", async () => {
      const app = await twoTexts();
      await after(1_100);
      await focusPane(app, 0);
      await after(1_100);
      expect(written()).toEqual([[NOTES, "notes two"]]);
      expect([noticeText(0), noticeText(1)]).toEqual([changedText, null]);
    });

    for (const refresh of [true, false]) {
      it(`a copy that is only older does not stop it, automatic refresh ${refresh ? "on" : "off"}`, async () => {
        const app = await mountApp();
        if (!refresh) app.state.setAutoRefresh(false);
        await open(app, notes);
        // With the refresh on, only a tab in the background stays older.
        if (refresh) await open(app, doc);
        app.manager.splitFromActive();
        flush();
        await open(app, notes);
        await type(" a", 1);
        await after(1_100);
        await changed(app);
        await type(" b", 1);
        await after(300);
        app.manager.setActivePane(0);
        flush();
        await after(1_100);
        expect(written()).toEqual([[NOTES, "notes a"], [NOTES, "notes a b"]]);
        expect(noticeText(1)).toBeNull();
      });
    }

    it("both in the background: the one edited last is saved, and the other asks", async () => {
      const app = await twoTexts();
      await open(app, doc, app.manager.panes()[1]);
      await after(5_000);
      expect([written(), noticeText(0)]).toEqual([[[NOTES, "notes two"]], changedText]);
    });

    it("the other text is saved: the one that waited asks by itself, and replaces nothing", async () => {
      const app = await twoTexts();
      await after(1_050);
      expect([written(), noticeText(0)]).toEqual([[[NOTES, "notes two"]], null]);
      await after(1_050);
      expect([written(), noticeText(0), noticeText(1)]).toEqual([[[NOTES, "notes two"]], changedText, null]);
      button("Keep my text", 0).click();
      await settle();
      expect([disk.get(NOTES), noticeText(0)]).toEqual(["notes one", null]);
    });

    it("the other text is undone: the one that waited is saved by itself", async () => {
      const app = await twoTexts();
      undoEdit(editor(1));
      await after(900);
      expect(written()).toEqual([]);
      await after(200);
      expect(written()).toEqual([[NOTES, "notes one"]]);
      expect([app.manager.activePaneIndex(), isUnsaved(app, 0), noticeText(0)]).toEqual([1, false, null]);
    });

    it("the tab with the other text closes with Discard: the one that waited is saved by itself", async () => {
      const app = await twoTexts();
      const second = app.manager.panes()[1]!;
      app.answers.push("deny");
      await done(app.closeTab(second, second.tabs.activeTabId()!));
      await after(1_100);
      expect(written()).toEqual([[NOTES, "notes one"]]);
    });

    it("a pane with no text of its own does not stop the one in the background", async () => {
      const app = await mountApp();
      await open(app, notes);
      await bothPanes(app);
      await type(" one", 0);
      app.manager.setActivePane(1);
      await after(1_100);
      expect(written()).toEqual([[NOTES, "notes one"]]);
    });
  });

  describe("the time is not over yet, and", () => {
    const pending = async () => {
      const app = await twoFiles();
      await type(" typed", 0);
      await after(500);
      app.manager.setActivePane(1);
      flush();
      return app;
    };

    it("the tab closes with Discard: nothing is written", async () => {
      const app = await pending();
      app.answers.push("deny");
      const [first] = app.manager.panes();
      await done(app.closeTab(first!, first!.tabs.activeTabId()!));
      await after(3_000);
      expect(written()).toEqual([]);
    });

    it("the folder closes with Discard: nothing is written", async () => {
      const app = await pending();
      app.answers.push("deny");
      await done(app.folder.requestCloseRoot(ROOT));
      await after(3_000);
      expect(written()).toEqual([]);
    });

    it("the file is renamed: only the new name is written, in the same time", async () => {
      const app = await pending();
      await app.folder.handleRename(notes, ROOT, "renamed.md");
      await after(600);
      expect(written()).toEqual([[`${ROOT}/renamed.md`, "notes typed"]]);
      expect(disk.has(NOTES)).toBe(false);
    });

    it("the file goes to the Trash: the text in the other pane does not bring it back", async () => {
      const app = await pending();
      await app.folder.handleDelete(notes, ROOT);
      await after(3_000);
      expect([disk.has(NOTES), written()]).toEqual([false, []]);
    });

    it("its folder goes to the Trash", async () => {
      disk.set(`${ROOT}/docs/deep.md`, "deep");
      const app = await mountApp();
      await open(app, { kind: "file", name: "deep.md", path: "docs/deep.md" });
      await type(" typed");
      await open(app, doc);
      const real = invoke.getMockImplementation()!;
      invoke.mockImplementation(async (command, args) => {
        if (command === "trash_path") { disk.delete(`${ROOT}/docs/deep.md`); return; }
        return real(command, args);
      });
      await app.folder.handleDelete({ kind: "directory", name: "docs", path: "docs", children: [] }, ROOT);
      await after(3_000);
      expect([disk.has(`${ROOT}/docs/deep.md`), written()]).toEqual([false, []]);
    });

    for (const works of [true, false]) {
      it(`the Trash is slow, and ${works ? "takes the file" : "refuses it: the text is saved"}`, async () => {
        const app = await pending();
        const answer = Promise.withResolvers<void>();
        const real = invoke.getMockImplementation()!;
        invoke.mockImplementation(async (command, args) => {
          if (command !== "trash_path") return real(command, args);
          await answer.promise;
          if (!works) throw "refused";
          return real(command, args);
        });
        const deleting = app.folder.handleDelete(notes, ROOT).catch(() => {});
        await after(1_000);
        // Not said before it is true.
        expect([written(), noticeText(0)]).toEqual([[], null]);
        answer.resolve();
        await done(deleting);
        await after(1_000);
        expect(written()).toEqual(works ? [] : [[NOTES, "notes typed"]]);
        expect(noticeText(0) !== null).toBe(works);
      });
    }

    it("a file put back after the Trash is saved as any other", async () => {
      const app = await pending();
      await app.folder.handleDelete(notes, ROOT);
      const [first] = app.manager.panes();
      app.answers.push("deny");
      await done(app.closeTab(first!, first!.tabs.activeTabId()!));
      disk.set(NOTES, "back");
      await app.folder.refreshRoot(ROOT);
      app.manager.setActivePane(0);
      flush();
      await open(app, notes);
      await type(" again", 0);
      app.manager.setActivePane(app.manager.panes().length - 1);
      await after(1_100);
      expect(disk.get(NOTES)).toBe("back again");
    });

    it("the app quits: written once, by the exit", async () => {
      const app = await pending();
      await done(app.leaving.quit());
      await after(3_000);
      expect([written(), app.exits]).toEqual([[[NOTES, "notes typed"]], [0]]);
    });
  });

  it("a draft has no file, and is never written", async () => {
    const app = await twoFiles();
    const pane = app.manager.activePane();
    const path = "scratch://draft.md";
    pane.tabs.openTab({ kind: "file", name: "draft.md", path }, SCRATCH_ROOT_ID);
    pane.setSelectedFile({ kind: "file", name: "draft.md", path });
    pane.setSelectedRootId(SCRATCH_ROOT_ID);
    pane.setEditorContent("a draft");
    pane.setSavedContent("");
    pane.setEditorMode("edit");
    flush();
    await after(500);
    app.manager.setActivePane(1);
    await after(3_000);
    expect([written(), tabOf(app, path)]).toEqual([[], { text: "a draft", unsaved: true }]);
  });

  it("a tab closed and opened again starts its own time", async () => {
    const app = await mountApp();
    await open(app, doc);
    await open(app, notes);
    await type(" dropped");
    await after(300);
    app.answers.push("deny");
    const pane = app.manager.activePane();
    await done(app.closeTab(pane, pane.tabs.activeTabId()!));
    await open(app, notes);
    await after(300);
    await type(" new");
    await after(700);
    expect(written()).toEqual([]);
    await after(400);
    expect(written()).toEqual([[NOTES, "notes new"]]);
  });

  describe("while a question about the text is open, nothing writes it", () => {
    type Ask = (app: App) => Promise<unknown>;
    const first = (app: App) => app.manager.panes()[0]!;
    const questions: Record<string, Ask> = {
      "the close of its tab": (app) => app.closeTab(first(app), first(app).tabs.activeTabId()!),
      "the close of several tabs": (app) => app.closeTab(first(app), ...first(app).tabs.tabs().map(({ id }) => id)),
      "the close of its folder": (app) => app.folder.requestCloseRoot(ROOT),
      "the close of every folder": (app) => app.folder.requestCloseAllRoots(),
    };
    /** Text in notes.md, and a question that waits for its answer. */
    async function asking(ask: Ask, go: (app: App) => void = () => {}, app?: App) {
      app ??= await twoFiles();
      await type(" unwanted", 0);
      await after(300);
      go(app);
      flush();
      const { promise, resolve } = Promise.withResolvers<"confirm" | "deny" | "cancel">();
      app.answers.push(promise);
      const asked = ask(app);
      await after(3_000);
      expect(app.asked).toEqual([["notes.md"]]);
      expect(written()).toEqual([]);
      return { app, answer: async (choice: "confirm" | "deny" | "cancel") => { resolve(choice); await done(asked); } };
    }
    const states: Record<string, (app: App) => void> = {
      "active, in Edit": () => {},
      "in Preview": (app) => first(app).setEditorMode("preview"),
      "in the other pane": (app) => app.manager.setActivePane(1),
    };

    for (const [what, ask] of Object.entries(questions)) {
      for (const [where, go] of Object.entries(states)) {
        it(`${what}, ${where}: Discard never writes it`, async () => {
          const { answer } = await asking(ask, go);
          await answer("deny");
          await after(5_000);
          expect([disk.get(NOTES), written()]).toEqual(["notes", []]);
        });
      }

      it(`${what}: after Cancel its time starts again`, async () => {
        const { answer } = await asking(ask, states["in the other pane"]);
        await answer("cancel");
        await after(800);
        expect(written()).toEqual([]);
        await after(200);
        expect(written()).toEqual([[NOTES, "notes unwanted"]]);
      });

      it(`${what}: "Save and close" writes it once, also to a slow disk`, async () => {
        const { app, answer } = await asking(ask);
        const slow = Promise.withResolvers<string | null>();
        refuse = () => slow.promise;
        const closing = answer("confirm");
        await after(3_000);
        slow.resolve(null);
        await closing;
        await after(3_000);
        expect(written()).toEqual([[NOTES, "notes unwanted"]]);
        expect(app.manager.panes().flatMap((pane) => pane.tabs.tabs()).some((tab) => tab.filePath === "notes.md")).toBe(false);
      });
    }

    it("a tab in the background of its pane: Discard never writes it", async () => {
      const app = await mountApp();
      await open(app, notes);
      const id = first(app).tabs.activeTabId()!;
      await type(" unwanted");
      await showTabOf(app, doc);
      const { promise, resolve } = Promise.withResolvers<"deny">();
      app.answers.push(promise);
      const closing = app.closeTab(first(app), id);
      await after(3_000);
      resolve("deny");
      await done(closing);
      await after(3_000);
      expect([app.asked, written()]).toEqual([[["notes.md"]], []]);
    });
    const showTabOf = (app: App, entry: FSEntry) => open(app, entry);

    it("the other pane goes on: another file is saved, and typing in the same file is not", async () => {
      const app = await mountApp();
      await open(app, notes);
      await bothPanes(app);
      await open(app, doc);
      const { answer } = await asking(questions["the close of its tab"]!, undefined, app);
      await type(" b", 1);
      await after(1_100);
      expect(written()).toEqual([[DOC, "doc b"]]);
      await showTab(app, app.manager.panes()[1]!, app.manager.panes()[1]!.tabs.tabs().find((tab) => tab.filePath === "notes.md")!.id);
      await type(" other", 1);
      await after(3_000);
      expect(written()).toHaveLength(1);
      await answer("deny");
      await after(1_100);
      expect(written().slice(1)).toEqual([[NOTES, "notes other"]]);
    });

    for (const choice of ["cancel", "deny"] as const) {
      it(`the file changes outside meanwhile, and the answer is "${choice}": the text of the disk stays`, async () => {
        const { app, answer } = await asking(questions["the close of its tab"]!);
        disk.set(NOTES, "outside");
        await changed(app);
        await answer(choice);
        await after(3_000);
        expect([disk.get(NOTES), written()]).toEqual(["outside", []]);
        if (choice === "cancel") expect(noticeText(0)).toBe(changedText);
      });
    }

    it("a second question about it: the first answer does not let it be written", async () => {
      const { app, answer } = await asking(questions["the close of its tab"]!);
      const { promise, resolve } = Promise.withResolvers<"cancel">();
      app.answers.push(promise);
      const second = app.folder.requestCloseRoot(ROOT);
      await after(100);
      await answer("cancel");
      await after(3_000);
      expect(written()).toEqual([]);
      resolve("cancel");
      await done(second);
      await after(1_100);
      expect(written()).toEqual([[NOTES, "notes unwanted"]]);
    });

    for (const [when, choice] of [["while it is open", "deny"], ["after Cancel", "cancel"]] as const) {
      it(`a save that was reading the disk when it opened, and ends ${when}, writes nothing by itself`, async () => {
        const app = await twoFiles();
        const real = invoke.getMockImplementation()!;
        const slow = Promise.withResolvers<void>();
        let reads = 0;
        invoke.mockImplementation(async (command, args) => {
          if (command === "read_file" && args.path === NOTES && (reads += 1) === 1) await slow.promise;
          return real(command, args);
        });
        await type(" unwanted", 0);
        await after(1_050);
        expect(reads).toBe(1);
        const { promise, resolve } = Promise.withResolvers<"deny" | "cancel">();
        app.answers.push(promise);
        const closing = app.closeTab(first(app), first(app).tabs.activeTabId()!);
        await after(100);
        if (choice === "deny") slow.resolve();
        await after(100);
        expect(written()).toEqual([]);
        resolve(choice);
        await done(closing);
        slow.resolve();
        await after(500);
        expect(written()).toEqual([]);
        await after(1_000);
        expect(written()).toEqual(choice === "deny" ? [] : [[NOTES, "notes unwanted"]]);
      });
    }

    /** The next read of notes.md answers when the test says. */
    function slowRead() {
      const real = invoke.getMockImplementation()!;
      const { promise, resolve } = Promise.withResolvers<void>();
      invoke.mockImplementation(async (command, args) => {
        if (command === "read_file" && args.path === NOTES) await promise;
        return real(command, args);
      });
      return resolve;
    }

    it("Keep my text that was reading the disk when it opened: Discard leaves the text of the disk", async () => {
      const app = await mountApp();
      await open(app, notes);
      await type(" mine");
      disk.set(NOTES, "outside");
      await after(1_200);
      const answerRead = slowRead();
      button("Keep my text").click();
      await settle();
      const { promise, resolve } = Promise.withResolvers<"deny">();
      app.answers.push(promise);
      const closing = app.closeTab(first(app), first(app).tabs.activeTabId()!);
      await after(200);
      answerRead();
      await after(500);
      expect([app.asked, written()]).toEqual([[["notes.md"]], []]);
      resolve("deny");
      await done(closing);
      await after(3_000);
      expect([disk.get(NOTES), written()]).toEqual(["outside", []]);
    });

    it("the other pane mends what a failed save cut, and its read ends while it is open: nothing is written", async () => {
      const app = await mountApp();
      await open(app, notes);
      await bothPanes(app);
      refuse = (path, text) => { disk.set(path, text.slice(0, 2)); return FULL; };
      await type("!", 0);
      await after(1_050);
      undoEdit(editor(0));
      await settle();
      refuse = () => null;
      await type(" two", 1);
      const answerRead = slowRead();
      void app.folder.handleEditorSave({ pane: first(app), tabId: first(app).tabs.activeTabId()! });
      await settle();
      invoke.mockClear();
      const { promise, resolve } = Promise.withResolvers<"deny">();
      app.answers.push(promise);
      const second = app.manager.panes()[1]!;
      const closing = app.closeTab(second, second.tabs.activeTabId()!);
      await after(100);
      answerRead();
      await after(2_000);
      expect([app.asked, disk.get(NOTES), written()]).toEqual([[["notes.md"]], "no", []]);
      resolve("deny");
      await done(closing);
    });

    it("the second question of Save and close, about a file typed in during the write", async () => {
      const app = await twoFiles();
      await type(" one", 0);
      const slow = Promise.withResolvers<string | null>();
      refuse = () => slow.promise;
      const { promise, resolve } = Promise.withResolvers<"deny">();
      app.answers.push("confirm", promise);
      const closing = app.folder.requestCloseRoot(ROOT);
      await after(100);
      await type(" two", 1);
      await after(300);
      slow.resolve(null);
      await after(3_000);
      expect([app.asked, written()]).toEqual([[["notes.md"], ["doc.md"]], [[NOTES, "notes one"]]]);
      resolve("deny");
      await done(closing);
      await after(3_000);
      expect([disk.get(DOC), written()]).toEqual(["doc", [[NOTES, "notes one"]]]);
    });

    it("a write that began before it: Save and close waits for it, and writes nothing more", async () => {
      const app = await twoFiles();
      const slow = Promise.withResolvers<string | null>();
      refuse = () => slow.promise;
      await type(" typed", 0);
      await after(1_050);
      expect(written()).toHaveLength(1);
      app.answers.push("confirm");
      const closing = app.closeTab(first(app), first(app).tabs.activeTabId()!);
      await after(500);
      slow.resolve(null);
      await done(closing);
      await after(3_000);
      expect([written(), app.asked]).toEqual([[[NOTES, "notes typed"]], [["notes.md"]]]);
    });

    describe("the exit", () => {
      const leaves: Record<string, Ask> = {
        "Quit": (app) => app.leaving.quit(),
        "an update": (app) => app.leaving.update(async (before) => { app.install.running = true; await before(); }),
      };
      /** The disk refuses the write of the exit, so it asks. */
      async function refused(ask: Ask, go = states["in the other pane"]!) {
        const app = await twoFiles();
        await type(" mine", 0);
        go(app);
        flush();
        refuse = () => DENIED;
        const { promise, resolve } = Promise.withResolvers<"confirm" | "cancel">();
        app.answers.push(promise);
        const leaving = ask(app);
        await after(100);
        refuse = () => null;
        invoke.mockClear();
        await after(3_000);
        expect([app.asked, written()]).toEqual([[["notes.md"]], []]);
        return { app, answer: async (choice: "confirm" | "cancel") => { resolve(choice); await done(leaving); } };
      }
      for (const [what, ask] of Object.entries(leaves)) {
        it(`${what}: what the person accepts to lose is never written`, async () => {
          const { answer } = await refused(ask);
          await answer("confirm");
          await after(5_000);
          expect(written()).toEqual([]);
        });
        it(`${what}: after Cancel its time starts again`, async () => {
          const { answer } = await refused(ask);
          await answer("cancel");
          await after(800);
          expect(written()).toEqual([]);
          await after(200);
          expect(written()).toEqual([[NOTES, "notes mine"]]);
        });
      }

      it("an update that downloads: what was accepted stays out, and is saved when the update fails", async () => {
        const download = Promise.withResolvers<void>();
        const { answer, app } = await refused((app) => app.leaving.update(async () => {
          app.install.running = true;
          await download.promise;
          app.install.running = false;
        }));
        const answered = answer("confirm");
        await after(5_000);
        expect(written()).toEqual([]);
        await type(" b", 1);
        await after(1_100);
        expect(written()).toEqual([[DOC, "doc b"]]);
        download.resolve();
        await answered;
        await after(1_100);
        expect(written().slice(1)).toEqual([[NOTES, "notes mine"]]);
        expect(app.exits).toEqual([]);
      });

      it("a Quit that fails: what was accepted is saved after all", async () => {
        const { answer, app } = await refused((each) => each.leaving.quit());
        app.exits.push = () => { throw new Error("no exit"); };
        await answer("confirm");
        await after(1_100);
        expect(written()).toEqual([[NOTES, "notes mine"]]);
      });
    });
  });

  it("the disk refuses the save of a background pane: its notice, one try, and no loop", async () => {
    const app = await twoFiles();
    refuse = () => DENIED;
    await type(" typed", 0);
    app.manager.setActivePane(1);
    await after(10_000);
    expect(noticeText(0)).toBe(deniedText("notes.md"));
    expect(invoke.mock.calls.filter(([command]) => command === "write_file")).toHaveLength(1);
  });
});

describe("text typed after the file went to the Trash (MRK-235)", () => {
  const NOTES = `${ROOT}/notes.md`;
  const TRASHED = (name = "notes.md") => `“${name}” was moved to the Trash. What you type is not being saved.`;
  const BUTTONS = ["Save it again", "Save a copy…"];
  const deep: FSEntry = { kind: "file", name: "deep.md", path: "docs/deep.md" };
  const DEEP = `${ROOT}/docs/deep.md`;
  const docs: FSEntry = { kind: "directory", name: "docs", path: "docs", children: [] };
  const wait = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); flush(); await settle(); };

  /** notes.md in pane 1; the person deletes it from pane 2. */
  async function deletedFromTheOther(typed = "") {
    const app = await mountApp();
    await open(app, notes);
    app.manager.splitFromActive();
    flush();
    await open(app, doc);
    if (typed) await type(typed, 0);
    await app.folder.handleDelete(notes, ROOT);
    await settle();
    return app;
  }

  it("the first key brings the notice, nothing is written, and nothing is said before it", async () => {
    const app = await deletedFromTheOther();
    expect([noticeText(0), noticeText(1)]).toEqual([null, null]);
    await focusPane(app, 0);
    await type(" new", 0);
    expect([noticeText(0), buttons(0), noticeText(1)]).toEqual([TRASHED(), BUTTONS, null]);
    expect(strip(0)!.querySelector('[role="alert"]')).not.toBeNull();
    await wait(5_000);
    expect([disk.has(NOTES), written(), noticeText(0)]).toEqual([false, [], TRASHED()]);
    expect(editor(0).state.doc.toString()).toBe("notes new");
  });

  it("Save it again makes the file with the text on the screen, and the tab saves alone from then on", async () => {
    const app = await deletedFromTheOther();
    await focusPane(app, 0);
    await type(" new", 0);
    button("Save it again", 0).focus();
    button("Save it again", 0).click();
    await settle();
    expect([disk.get(NOTES), noticeText(0), isUnsaved(app, 0)]).toEqual(["notes new", null, false]);
    expect(editor(0).hasFocus).toBe(true);
    await type("!", 0);
    expect(noticeText(0)).toBeNull();
    await wait(1_100);
    expect(written()).toEqual([[NOTES, "notes new"], [NOTES, "notes new!"]]);
    expect(noticeText(0)).toBeNull();
  });

  it("the Save command is the person who asks: it makes the file too", async () => {
    const app = await deletedFromTheOther();
    await focusPane(app, 0);
    await type(" new", 0);
    await done(app.folder.handleEditorSave());
    expect([disk.get(NOTES), noticeText(0)]).toEqual(["notes new", null]);
  });

  it.each(["before", "after"])("a save that was reading the file when it went to the Trash, with the answer of %s it, does not bring it back", async (when) => {
    const app = await mountApp();
    await open(app, notes);
    await type(" typed");
    const real = invoke.getMockImplementation()!;
    const slow = Promise.withResolvers<void>();
    invoke.mockImplementation(async (command, args) => {
      const answer = when === "before" ? await real(command, args) : undefined;
      if (command === "read_file" && args.path === NOTES) await slow.promise;
      return when === "before" ? answer : real(command, args);
    });
    await wait(1_050);
    await app.folder.handleDelete(notes, ROOT);
    slow.resolve();
    await wait(3_000);
    expect([disk.has(NOTES), written(), noticeText()]).toEqual([false, [], TRASHED()]);
  });

  it("Save it again that the disk refuses tells why, and Try again makes the file", async () => {
    const app = await deletedFromTheOther();
    await focusPane(app, 0);
    await type(" new", 0);
    refuse = () => FULL;
    button("Save it again", 0).click();
    await settle();
    expect([noticeText(0), buttons(0)]).toEqual([fullText("notes.md"), ["Try again", "Save a copy…"]]);
    refuse = () => null;
    button("Try again", 0).click();
    await settle();
    expect([disk.get(NOTES), noticeText(0)]).toEqual(["notes new", null]);
  });

  it("a notice about a failed save becomes the one of the Trash", async () => {
    const app = await failed();
    app.manager.splitFromActive();
    flush();
    await app.folder.handleDelete(notes, ROOT);
    await settle();
    expect(noticeText(0)).toBe(TRASHED());
  });

  it("a text held because of an outside change: the notice of the Trash, and Save it again writes it", async () => {
    const app = await mountApp();
    await open(app, notes);
    await type(" mine");
    disk.set(NOTES, "outside");
    await autosave();
    expect(buttons()).toEqual(CHOICES);
    await app.folder.handleDelete(notes, ROOT);
    await wait(2_000);
    expect([noticeText(), buttons(), disk.has(NOTES)]).toEqual([TRASHED(), BUTTONS, false]);
    button("Save it again").click();
    await settle();
    expect([disk.get(NOTES), noticeText()]).toEqual(["notes mine", null]);
  });

  it("Save a copy… writes the copy, and the notice stays", async () => {
    const app = await deletedFromTheOther();
    await focusPane(app, 0);
    await type(" new", 0);
    picked = "/elsewhere/copy.md";
    button("Save a copy…", 0).click();
    await settle();
    expect([disk.get("/elsewhere/copy.md"), disk.has(NOTES), noticeText(0)]).toEqual(["notes new", false, TRASHED()]);
    picked = NOTES;
    button("Save a copy…", 0).click();
    await settle();
    expect([disk.get(NOTES), noticeText(0), isUnsaved(app, 0)]).toEqual(["notes new", null, false]);
  });

  for (const where of ["the other pane", "the active pane"] as const) {
    it(`a text that waited at the delete, in ${where}: the notice, and nothing is written`, async () => {
      const app = where === "the other pane" ? await deletedFromTheOther(" waiting") : await mountApp();
      if (where === "the active pane") {
        await open(app, notes);
        await type(" waiting");
        await app.folder.handleDelete(notes, ROOT);
        await settle();
      }
      await wait(5_000);
      expect([noticeText(0), disk.has(NOTES), written()]).toEqual([TRASHED(), false, []]);
      expect(editor(0).state.doc.toString()).toBe("notes waiting");
      // The tree is read again, as after every event.
      await focusPane(app, 0);
      await app.folder.refreshRoot(ROOT);
      await app.folder.refreshAllRoots();
      await settle();
      expect([noticeText(0), editor(0).state.doc.toString()]).toEqual([TRASHED(), "notes waiting"]);
    });
  }

  for (const all of [false, true]) {
    it(`in Preview the document stays under the notice when ${all ? "every folder is" : "its folder is"} read again`, async () => {
      const app = await mountApp();
      await open(app, notes);
      await type(" waiting");
      app.manager.activePane().setEditorMode("preview");
      await wait(500);
      await app.folder.handleDelete(notes, ROOT);
      await (all ? app.folder.refreshAllRoots() : app.folder.refreshRoot(ROOT));
      await wait(1_500);
      expect([app.manager.activePane().html(), noticeText()]).toEqual(["<p>notes waiting</p>", TRASHED()]);
    });
  }

  it("opened in the other pane while a slow delete runs: the file does not come back", async () => {
    const app = await mountApp();
    await open(app, doc);
    const real = invoke.getMockImplementation()!;
    const slow = Promise.withResolvers<void>();
    invoke.mockImplementation(async (command, args) => {
      if (command === "trash_path") await slow.promise;
      return real(command, args);
    });
    const deleting = app.folder.handleDelete(notes, ROOT);
    app.manager.splitFromActive();
    flush();
    await open(app, notes);
    await type(" typed", 1);
    await focusPane(app, 0);
    slow.resolve();
    await done(deleting);
    await wait(3_000);
    expect([disk.has(NOTES), written(), noticeText(1)]).toEqual([false, [], TRASHED()]);
  });

  describe("inside a folder that went to the Trash", () => {
    async function deepDeleted() {
      disk.set(DEEP, "deep");
      const app = await mountApp();
      const real = invoke.getMockImplementation()!;
      invoke.mockImplementation(async (command, args) => {
        if (command === "trash_path") {
          for (const path of [...disk.keys()]) if (`${path}/`.startsWith(`${args.root}/${args.relative}/`)) disk.delete(path);
          return;
        }
        return real(command, args);
      });
      await open(app, deep);
      app.manager.splitFromActive();
      flush();
      await open(app, doc);
      await type(" text", 0);
      return app;
    }

    it("the notice, and Save it again makes the file in its place", async () => {
      const app = await deepDeleted();
      await app.folder.handleDelete(docs, ROOT);
      await wait(3_000);
      expect([noticeText(0), written()]).toEqual([TRASHED("deep.md"), []]);
      button("Save it again", 0).click();
      await settle();
      expect([disk.get(DEEP), noticeText(0)]).toEqual(["deep text", null]);
    });

    it("the folder above it gets another name: the notice stays, and the file is made under the new one", async () => {
      const app = await deepDeleted();
      await app.folder.handleDelete(deep, ROOT);
      await app.folder.handleRename(docs, ROOT, "papers");
      await wait(3_000);
      expect([noticeText(0), written()]).toEqual([TRASHED("deep.md"), []]);
      button("Save it again", 0).click();
      await settle();
      expect([disk.get(`${ROOT}/papers/deep.md`), disk.has(DEEP)]).toEqual(["deep text", false]);
    });
  });

  describe("the file is put back", () => {
    for (const how of ["with the event", "with no event, at the next key"] as const) {
      it(`${how}: the notice leaves, and the text that waited is saved`, async () => {
        const app = await deletedFromTheOther(" waiting");
        await wait(2_000);
        disk.set(NOTES, "notes");
        if (how === "with the event") await changed(app);
        else await type("!", 0);
        if (how === "with the event") expect(noticeText(0)).toBeNull();
        await wait(2_100);
        const text = how === "with the event" ? "notes waiting" : "notes waiting!";
        expect([noticeText(0), written()]).toEqual([null, [[NOTES, text]]]);
      });
    }

    it("the event names its folder", async () => {
      disk.set(DEEP, "deep");
      const app = await mountApp();
      await open(app, deep);
      await type(" text");
      await app.folder.handleDelete(deep, ROOT);
      await settle();
      expect(noticeText()).toBe(TRASHED("deep.md"));
      disk.set(DEEP, "deep");
      await changed(app, `${ROOT}/docs`);
      await wait(1_100);
      expect([noticeText(), disk.get(DEEP)]).toEqual([null, "deep text"]);
    });

    it("with the text of somebody else: nothing is replaced, and the notice asks", async () => {
      const app = await deletedFromTheOther(" waiting");
      disk.set(NOTES, "another");
      await changed(app);
      await wait(2_000);
      expect([disk.get(NOTES), written(), buttons(0)]).toEqual(["another", [], CHOICES]);
    });
  });

  it("Undo of what was typed takes the notice away, and Redo brings it", async () => {
    const app = await deletedFromTheOther();
    await focusPane(app, 0);
    await type(" new", 0);
    undoEdit(editor(0));
    await settle();
    expect([noticeText(0), isUnsaved(app, 0)]).toEqual([null, false]);
    await type(" more", 0);
    expect(noticeText(0)).toBe(TRASHED());
  });

  it("another tab and back: the text and the notice are there", async () => {
    const app = await deletedFromTheOther(" waiting");
    const [pane] = app.manager.panes();
    const id = pane!.tabs.activeTabId()!;
    await focusPane(app, 0);
    await open(app, doc, pane);
    expect(noticeText(0)).toBeNull();
    await showTab(app, pane!, id);
    expect([noticeText(0), pane!.editorContent(), pane!.selectedFile()?.path]).toEqual([TRASHED(), "notes waiting", "notes.md"]);
    expect(editor(0).state.doc.toString()).toBe("notes waiting");
    button("Save it again", 0).click();
    await settle();
    expect(disk.get(NOTES)).toBe("notes waiting");
  });

  it("both panes with a text each: each has the notice, and Save it again of one asks about the other", async () => {
    const app = await mountApp();
    await open(app, notes);
    await bothPanes(app);
    await type(" one", 0);
    await type(" two", 1);
    await app.folder.handleDelete(notes, ROOT);
    await wait(3_000);
    expect([noticeText(0), noticeText(1), written()]).toEqual([TRASHED(), TRASHED(), []]);
    button("Save it again", 1).click();
    await settle();
    expect([disk.get(NOTES), noticeText(1)]).toEqual(["notes two", null]);
    await wait(2_000);
    expect([disk.get(NOTES), buttons(0)]).toEqual(["notes two", CHOICES]);
  });

  for (const [choice, onDisk, stays] of [["cancel", undefined, true], ["deny", undefined, false], ["confirm", "notes waiting", false]] as const) {
    it(`the tab closes: it asks, and "${choice}" does what it says`, async () => {
      const app = await deletedFromTheOther(" waiting");
      const [pane] = app.manager.panes();
      app.answers.push(choice);
      await done(app.closeTab(pane!, pane!.tabs.activeTabId()!));
      await wait(3_000);
      expect([app.asked, disk.get(NOTES)]).toEqual([[["notes.md"]], onDisk]);
      expect(pane!.tabs.tabs().length > 0).toBe(stays);
      if (stays) expect(noticeText(0)).toBe(TRASHED());
    });
  }

  it("Quit asks, writes nothing, and Cancel leaves the notice", async () => {
    const app = await deletedFromTheOther(" waiting");
    await done(app.leaving.quit());
    await wait(3_000);
    expect([app.asked, app.exits, disk.has(NOTES), noticeText(0)]).toEqual([[["notes.md"]], [], false, TRASHED()]);
  });

  it("a delete made by another program is not the Trash: the next save makes the file again", async () => {
    const app = await mountApp();
    await open(app, notes);
    await type(" typed");
    disk.delete(NOTES);
    await wait(1_100);
    expect([disk.get(NOTES), noticeText(), app.toasts]).toEqual(["notes typed", null, []]);
  });

  it("speaks the language of the app", async () => {
    await deletedFromTheOther(" waiting");
    const shown: unknown[] = [];
    for (const locale of ["pt-BR", "es"] as const) {
      switchLocale(locale);
      flush();
      shown.push([noticeText(0), buttons(0)]);
    }
    expect(shown).toEqual([
      ["“notes.md” foi para a Lixeira. O que você digita não está sendo salvo.", ["Salvar de novo", "Salvar uma cópia…"]],
      ["“notes.md” se movió a la papelera. Lo que escribes no se está guardando.", ["Guardar de nuevo", "Guardar una copia…"]],
    ]);
  });
});

describe("the file is deleted by another program while the person types", () => {
  const NOTES = `${ROOT}/notes.md`;
  const wait = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); flush(); await settle(); };
  /** The event of the system: the tree is read again before the autosave. */
  async function gone(app: App, all = false) {
    disk.delete(NOTES);
    await changed(app);
    await (all ? app.folder.refreshAllRoots() : app.folder.refreshRoot(ROOT));
    await settle();
  }
  const onScreen = (app: App, index = 0) => {
    const pane = app.manager.panes()[index]!;
    return [pane.selectedFile()?.path ?? null, pane.editorContent()];
  };

  for (const all of [false, true]) {
    it(`the text stays on the screen, and makes the file about a second later, ${all ? "every folder" : "the folder"} read again`, async () => {
      const app = await mountApp();
      await open(app, notes);
      await type(" typed");
      const view = editor();
      await gone(app, all);
      expect([onScreen(app), written(), noticeText()]).toEqual([["notes.md", "notes typed"], [], null]);
      // The same editor: the caret, the focus and Undo are still there.
      expect(editor()).toBe(view);
      await type("!");
      await wait(1_100);
      expect([disk.get(NOTES), isUnsaved(app, 0), onScreen(app)]).toEqual(["notes typed!", false, ["notes.md", "notes typed!"]]);
    });

    it(`with nothing unsaved the screen is cleared as before, ${all ? "every folder" : "the folder"} read again`, async () => {
      const app = await mountApp();
      await open(app, notes);
      await gone(app, all);
      await wait(2_000);
      expect([app.manager.activePane().selectedFile(), written()]).toEqual([null, []]);
    });

    it.each(["saved", "typed"])(`%s while ${all ? "every folder is" : "the folder is"} read: that tree does not clear it`, async (what) => {
      const app = await mountApp();
      await open(app, notes);
      const view = editor();
      if (what === "saved") await type(" typed");
      disk.delete(NOTES);
      const real = invoke.getMockImplementation()!;
      const slow = Promise.withResolvers<void>();
      invoke.mockImplementation(async (command, args) => {
        const answer = await real(command, args);
        if (command === "read_dir") await slow.promise;
        return answer;
      });
      const reading = all ? app.folder.refreshAllRoots() : app.folder.refreshRoot(ROOT);
      if (what === "saved") await wait(1_100);
      else await type(" typed");
      expect(disk.get(NOTES)).toBe(what === "saved" ? "notes typed" : undefined);
      slow.resolve();
      await reading;
      await settle();
      expect(onScreen(app)).toEqual(["notes.md", "notes typed"]);
      expect(editor()).toBe(view);
      await wait(1_100);
      expect(written()).toEqual([[NOTES, "notes typed"]]);
    });
  }

  describe.each([["the folder", false], ["every folder", true]] as const)("the person changes tab while %s is read (MRK-259)", (_what, all) => {
    const DOC = `${ROOT}/doc.md`;
    /** Reads the tree as it is now, and answers when the test says so. */
    function slowTree(app: App) {
      const real = invoke.getMockImplementation()!;
      const slow = Promise.withResolvers<void>();
      invoke.mockImplementation(async (command, args) => {
        const answer = await real(command, args);
        if (command === "read_dir") await slow.promise;
        return answer;
      });
      const reading = all ? app.folder.refreshAllRoots() : app.folder.refreshRoot(ROOT);
      return async () => { slow.resolve(); await reading; await settle(); };
    }
    /** doc.md and notes.md, in this order, in one pane. */
    async function twoTabs() {
      const app = await mountApp();
      await open(app, doc);
      await open(app, notes);
      const pane = app.manager.activePane();
      const idOf = (name: string) => pane.tabs.tabs().find((tab) => tab.filePath === name)!.id;
      return { app, pane, idOf };
    }

    it("from unsaved text to a clean document whose file is gone too: that one is cleared", async () => {
      const { app, pane, idOf } = await twoTabs();
      await type(" typed");
      disk.delete(NOTES);
      disk.delete(DOC);
      const answer = slowTree(app);
      await showTab(app, pane, idOf("doc.md"));
      expect(pane.selectedFile()?.path).toBe("doc.md");
      await answer();
      expect([pane.selectedFile(), pane.html()]).toEqual([null, ""]);
      expect(pane.tabs.getTab(idOf("notes.md"))!.editorContent).toBe("notes typed");
    });

    it("from a clean document to unsaved text, which is saved meanwhile: it stays", async () => {
      const { app, pane, idOf } = await twoTabs();
      await type(" typed");
      await showTab(app, pane, idOf("doc.md"));
      disk.delete(NOTES);
      const answer = slowTree(app);
      await showTab(app, pane, idOf("notes.md"));
      await wait(1_100);
      expect([disk.get(NOTES), isUnsaved(app, 0)]).toEqual(["notes typed", false]);
      await answer();
      expect(onScreen(app)).toEqual(["notes.md", "notes typed"]);
    });

    it("unsaved text, renamed and saved meanwhile: it stays, with its new name", async () => {
      const { app } = await twoTabs();
      await type(" typed");
      const answer = slowTree(app);
      const renaming = app.folder.handleRename(notes, ROOT, "new.md");
      await wait(1_100);
      await answer();
      await done(renaming);
      expect(onScreen(app)).toEqual(["new.md", "notes typed"]);
      expect(disk.get(`${ROOT}/new.md`)).toBe("notes typed");
    });
  });

  it("another tab and back: the text is there, and is saved", async () => {
    const app = await mountApp();
    await open(app, notes);
    const pane = app.manager.activePane();
    const id = pane.tabs.activeTabId()!;
    await type(" typed");
    refuse = () => DENIED;
    await gone(app);
    await open(app, doc);
    await wait(1_100);
    refuse = () => null;
    await showTab(app, pane, id);
    expect(onScreen(app)).toEqual(["notes.md", "notes typed"]);
    expect(editor().state.doc.toString()).toBe("notes typed");
    await wait(1_100);
    expect(disk.get(NOTES)).toBe("notes typed");
  });

  for (const closed of [true, false]) {
    it(`another tab and back, ${closed ? "the folder closed while the person typed" : "the folder still open"}: the text is shown`, async () => {
      const app = await mountApp();
      const OTHER = "/other";
      disk.set(`${OTHER}/third.md`, "third");
      await app.folder.openFolderPath(OTHER);
      await open(app, file("third.md"), undefined, OTHER);
      const pane = app.manager.activePane();
      const third = pane.tabs.activeTabId()!;
      const real = invoke.getMockImplementation()!;
      const slow = Promise.withResolvers<void>();
      invoke.mockImplementation(async (command, args) => {
        if (closed && command === "mcp_set_roots") await slow.promise;
        return real(command, args);
      });
      const closing = closed ? app.folder.requestCloseRoot(ROOT) : undefined;
      await settle();
      await open(app, notes);
      const id = pane.tabs.activeTabId()!;
      await type(" typed late");
      if (!closed) await gone(app);
      slow.resolve();
      await (closing && done(closing));
      await showTab(app, pane, third);
      await showTab(app, pane, id);
      expect(pane.tabs.activeTabId()).toBe(id);
      // Also with its folder closed (MRK-278), which stays closed.
      expect([pane.selectedFile()?.path ?? null, pane.selectedRootId()]).toEqual(["notes.md", ROOT]);
      expect(app.state.roots().has(ROOT)).toBe(!closed);
      expect(pane.editorContent()).toBe("notes typed late");
    });
  }

  it("the other pane has the same file with nothing unsaved: the text makes the file, once", async () => {
    const app = await mountApp();
    await open(app, notes);
    await bothPanes(app);
    await type(" typed", 0);
    await gone(app);
    expect(onScreen(app)).toEqual(["notes.md", "notes typed"]);
    await wait(2_000);
    expect([written(), noticeText(0), noticeText(1)]).toEqual([[[NOTES, "notes typed"]], null, null]);
  });

  it("put back with other text before the save: nothing is replaced, and the notice asks", async () => {
    const app = await mountApp();
    await open(app, notes);
    await type(" typed");
    await gone(app);
    disk.set(NOTES, "another");
    await changed(app);
    await app.folder.refreshRoot(ROOT);
    await wait(2_000);
    expect([disk.get(NOTES), written(), buttons(), onScreen(app)]).toEqual(["another", [], CHOICES, ["notes.md", "notes typed"]]);
  });
});

describe("our own older text, while another file is saved (MRK-198)", () => {
  it("a save of doc.md that ends during the read of notes.md does not make our older text ours again", async () => {
    const NOTES = `${ROOT}/notes.md`;
    const app = await mountApp();
    await open(app, notes);
    app.manager.splitFromActive();
    flush();
    await open(app, doc);
    await type(" v2", 0);
    await autosave();
    await changed(app);
    disk.set(NOTES, "notes");
    const real = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command, args) => {
      const answer = await real(command, args);
      // Every read of notes.md is still on its way when doc.md is written.
      if (command === "read_file" && args.path === NOTES) await app.folder.documentDisk.wrote(`${ROOT}/doc.md`, "doc");
      return answer;
    });
    await changed(app);
    invoke.mockImplementation(real);
    expect(editor(0).state.doc.toString()).toBe("notes");
    await type(" typed", 0);
    disk.set(NOTES, "notes v2");
    await changed(app);
    await autosave();
    expect([disk.get(NOTES), buttons(0)]).toEqual(["notes v2", CHOICES]);
  });
});

describe("the newest of two unsaved texts of a file (MRK-256)", () => {
  const NOTES = `${ROOT}/notes.md`;
  const DOC = `${ROOT}/doc.md`;
  const CHANGED = (name = "notes.md") => `“${name}” could not be saved. The file was changed somewhere else after the last save. Your text is still here.`;
  const after = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); flush(); await vi.advanceTimersByTimeAsync(0); flush(); };
  const screens = (app: App) => app.manager.panes().map((pane, index) => [pane.editorContent(), isUnsaved(app, index), noticeText(index)]);
  const texts = () => written().map(([, text]) => text);
  const OLDER_ASKS = [["notes one", true, CHANGED()], ["notes two", false, null]];

  /** " one" typed in pane 1 and then, before any save, " two" in pane 2. */
  async function twoTexts() {
    const app = await mountApp();
    await open(app, notes);
    await bothPanes(app);
    await type(" one", 0);
    await after(300);
    await type(" two", 1);
    await after(300);
    return app;
  }
  const first = (app: App) => app.manager.panes()[0]!;

  const visits: Record<string, (app: App) => Promise<unknown>> = {
    "a click in its pane": (app) => focusPane(app, 0),
    "a click in each pane, twice": async (app) => { for (const index of [0, 1, 0, 1, 0]) await focusPane(app, index); },
    "another tab and back": async (app) => {
      const id = first(app).tabs.activeTabId()!;
      await focusPane(app, 0);
      await open(app, doc, first(app));
      await showTab(app, first(app), id);
    },
    "Preview and Edit": async (app) => {
      await focusPane(app, 0);
      for (const mode of ["preview", "split", "edit"] as const) { first(app).setEditorMode(mode); await settle(); }
    },
  };
  for (const [what, visit] of Object.entries(visits)) {
    for (const [when, ms] of [["before the newer is saved", 0], ["after it is saved, before the notice", 800]] as const) {
      it(`${what}, ${when}: the older is not written, and asks`, async () => {
        const app = await twoTexts();
        await after(ms);
        expect(texts()).toEqual(ms ? ["notes two"] : []);
        await visit(app);
        await after(5_000);
        expect(texts()).toEqual(["notes two"]);
        expect(screens(app)).toEqual(OLDER_ASKS);
        expect(buttons(0)).toEqual(CHOICES);
        await focusPane(app, 1);
        await focusPane(app, 0);
        await after(5_000);
        expect(texts()).toEqual(["notes two"]);
      });
    }
  }

  it("a key in the older before any save: it is saved, and the other keeps its text and asks", async () => {
    const app = await twoTexts();
    await focusPane(app, 0);
    await type("!", 0);
    await after(1_050);
    expect(texts()).toEqual(["notes one!"]);
    await after(5_000);
    expect(texts()).toEqual(["notes one!"]);
    expect(screens(app)).toEqual([["notes one!", false, null], ["notes two", true, CHANGED()]]);
  });

  for (const [when, ms] of [["before the notice", 800], ["with the notice there", 3_000]] as const) {
    it(`a key in the older after the newer is saved, ${when}: nothing is replaced, and it asks`, async () => {
      const app = await twoTexts();
      await after(ms);
      await focusPane(app, 0);
      await type("!", 0);
      await after(5_000);
      expect(texts()).toEqual(["notes two"]);
      expect(screens(app)).toEqual([["notes one!", true, CHANGED()], ["notes two", false, null]]);
      button("Keep my text", 0).click();
      await after(100);
      await changed(app);
      expect([disk.get(NOTES), screens(app)]).toEqual(["notes one!", [["notes one!", false, null], ["notes one!", false, null]]]);
    });
  }

  it("typed in a pane that still has the text from before the save of the other: that save is not replaced, and it asks", async () => {
    const app = await mountApp();
    app.state.setAutoRefresh(false);
    await open(app, notes);
    await bothPanes(app);
    await type(" two", 1);
    await after(1_100);
    await changed(app);
    await focusPane(app, 0);
    await type(" one", 0);
    await after(5_000);
    expect(texts()).toEqual(["notes two"]);
    expect(screens(app)).toEqual(OLDER_ASKS);
  });

  it("three texts, and the older one is typed in again: the disk keeps the one of the other program, and both ask", async () => {
    const app = await twoTexts();
    disk.set(NOTES, "outside");
    await changed(app);
    await focusPane(app, 0);
    await type("!", 0);
    await after(5_000);
    expect([disk.get(NOTES), texts()]).toEqual(["outside", []]);
    expect(screens(app)).toEqual([["notes one!", true, CHANGED()], ["notes two", true, CHANGED()]]);
  });

  it("the same text in both, and more typed in one while the other saves it: an ordinary edit, saved with no question", async () => {
    const app = await mountApp();
    await open(app, notes);
    await bothPanes(app);
    await type(" same", 0);
    await type(" same", 1);
    const answers = slowDisk();
    await focusPane(app, 0);
    void app.folder.handleEditorSave();
    await settle();
    await type(" more", 1);
    answers[0]!(null);
    refuse = () => null;
    await after(5_000);
    expect(texts()).toEqual(["notes same", "notes same more"]);
    expect([isUnsaved(app, 1), noticeText(1)]).toEqual([false, null]);
  });

  for (const [which, other] of [[0, 1], [1, 0]] as const) {
    it(`Save in pane ${which + 1} writes its text; the other text stays on its screen and asks`, async () => {
      const app = await twoTexts();
      const mine = ["notes one", "notes two"];
      await focusPane(app, which);
      await done(app.folder.handleEditorSave());
      expect(texts()).toEqual([mine[which]]);
      await changed(app);
      await after(5_000);
      expect(texts()).toEqual([mine[which]]);
      expect(screens(app)[which]).toEqual([mine[which], false, null]);
      expect(screens(app)[other]).toEqual([mine[other], true, CHANGED()]);
    });
  }

  it("Save in the older while the autosave of the newer reads the disk: the newer replaces nothing, and asks", async () => {
    const app = await twoTexts();
    await focusPane(app, 0);
    const real = invoke.getMockImplementation()!;
    const slow = Promise.withResolvers<void>();
    let reads = 0;
    invoke.mockImplementation(async (command, args) => {
      const answer = await real(command, args);
      if (command === "read_file" && (reads += 1) === 1) await slow.promise;
      return answer;
    });
    await after(750);
    expect(reads).toBe(1);
    await done(app.folder.handleEditorSave());
    expect(texts()).toEqual(["notes one"]);
    slow.resolve();
    await after(5_000);
    expect(texts()).toEqual(["notes one"]);
    expect(screens(app)).toEqual([["notes one", false, null], ["notes two", true, CHANGED()]]);
  });

  it("Save in the older is still being written when the newer looks at the disk: the newer replaces nothing, and asks", async () => {
    const app = await twoTexts();
    await focusPane(app, 0);
    const answers = slowDisk();
    void app.folder.handleEditorSave();
    await after(2_000);
    expect(texts()).toEqual(["notes one"]);
    answers[0]!(null);
    refuse = () => null;
    await after(5_000);
    expect(texts()).toEqual(["notes one"]);
    expect(screens(app)).toEqual([["notes one", false, null], ["notes two", true, CHANGED()]]);
  });

  describe("Save in the older after the newer was saved, before the notice", () => {
    const save = (app: App) => app.folder.handleEditorSave();
    /** "two" is on the disk, and no notice is there yet. */
    async function newerSaved() {
      const app = await twoTexts();
      await after(800);
      expect([texts(), noticeText(0), noticeText(1)]).toEqual([["notes two"], null, null]);
      await focusPane(app, 0);
      return app;
    }
    /** The next read of the file answers when the test says so, with what it found. */
    function slowRead() {
      const real = invoke.getMockImplementation()!;
      const { promise, resolve } = Promise.withResolvers<void>();
      let first = true;
      invoke.mockImplementation(async (command, args) => {
        if (command !== "read_file" || !first) return real(command, args);
        first = false;
        const answer = await real(command, args);
        await promise;
        return answer;
      });
      return resolve;
    }

    it("writes nothing, and asks at once; Keep my text writes", async () => {
      const app = await newerSaved();
      await save(app);
      await after(0);
      expect([texts(), screens(app), buttons(0)]).toEqual([["notes two"], OLDER_ASKS, CHOICES]);
      await save(app);
      await after(5_000);
      expect(texts()).toEqual(["notes two"]);
      button("Keep my text", 0).click();
      await after(100);
      expect([disk.get(NOTES), noticeText(0)]).toEqual(["notes one", null]);
    });

    it("the save of the newer still runs: it waits for it, writes nothing, and asks", async () => {
      const app = await twoTexts();
      const answers = slowDisk();
      await after(750);
      await focusPane(app, 0);
      const saving = save(app);
      await after(100);
      expect(texts()).toEqual(["notes two"]);
      answers[0]!(null);
      await done(saving);
      expect([texts(), screens(app)]).toEqual([["notes two"], OLDER_ASKS]);
    });

    it("the newer is saved while Save reads the disk: it writes nothing, and asks", async () => {
      const app = await twoTexts();
      await focusPane(app, 0);
      const answer = slowRead();
      const saving = save(app);
      await after(750);
      expect(texts()).toEqual(["notes two"]);
      answer();
      await done(saving);
      expect([texts(), screens(app)]).toEqual([["notes two"], OLDER_ASKS]);
    });

    it("the notice comes while Save reads the disk: it writes nothing, and the notice stays", async () => {
      const app = await newerSaved();
      const answer = slowRead();
      const saving = save(app);
      await after(3_000);
      expect(noticeText(0)).toBe(CHANGED());
      answer();
      await done(saving);
      await after(3_000);
      expect([texts(), screens(app)]).toEqual([["notes two"], OLDER_ASKS]);
    });

    for (const when of ["before Save", "while Save reads the disk"] as const) {
      it(`the file is renamed ${when}: nothing is written to either name, and it asks`, async () => {
        const app = await newerSaved();
        const answer = when === "before Save" ? undefined : slowRead();
        const early = answer && save(app);
        await app.folder.handleRename(notes, ROOT, "new.md");
        answer?.();
        await done(early ?? save(app));
        expect([...disk.entries()].sort()).toEqual([[DOC, "doc"], [`${ROOT}/new.md`, "notes two"]]);
        expect(texts()).toEqual(["notes two"]);
        expect(screens(app)).toEqual([["notes one", true, CHANGED("new.md")], ["notes two", false, null]]);
      });
    }

    const closes: Record<string, (app: App) => Promise<unknown>> = {
      "Save and close": (app) => app.closeTab(first(app), first(app).tabs.activeTabId()!),
      "the close of the folder": (app) => app.folder.requestCloseRoot(ROOT),
    };
    for (const [what, close] of Object.entries(closes)) {
      it(`${what}, with the newer in its pane: writes nothing, and the older stays open and asks`, async () => {
        const app = await newerSaved();
        app.answers.push("confirm");
        await done(close(app));
        await after(2_000);
        expect([texts(), screens(app)]).toEqual([["notes two"], OLDER_ASKS]);
      });

      it(`${what}, with the tab of the newer closed: writes nothing, and the older stays open and asks at once`, async () => {
        const app = await newerSaved();
        const second = app.manager.panes()[1]!;
        await app.closeTab(second, second.tabs.activeTabId()!);
        await focusPane(app, 0);
        app.answers.push("confirm");
        const closing = close(app);
        await after(0);
        await closing;
        await after(0);
        expect([app.asked, texts()]).toEqual([[["notes.md"]], ["notes two"]]);
        expect([screens(app)[0], buttons(0)]).toEqual([OLDER_ASKS[0], CHOICES]);
      });
    }

    it("Quit from the older: writes nothing, asks, and after Cancel the notice is there", async () => {
      const app = await newerSaved();
      await done(app.leaving.quit());
      expect([app.asked, app.exits, texts()]).toEqual([[["notes.md"]], [], ["notes two"]]);
      expect(screens(app)).toEqual(OLDER_ASKS);
    });
  });

  describe("a pane that follows its own save is never asked", () => {
    const save = (app: App) => app.folder.handleEditorSave();
    /** Counts every notice, also one that leaves at once. */
    async function onePane() {
      const app = await mountApp();
      await open(app, notes);
      let seen = 0;
      const watch = new MutationObserver(() => { if (document.querySelector('[data-slot="pane-notice"]')) seen += 1; });
      watch.observe(document.body, { childList: true, subtree: true });
      disposers.push(async () => watch.disconnect());
      return { app, notices: async () => { await after(3_000); return seen; } };
    }
    /** As the queue of the backend: each write is on the disk before its answer,
     *  and the next one waits for that answer. */
    function slowAnswers() {
      const real = invoke.getMockImplementation()!;
      const open = Promise.withResolvers<void>();
      let last: Promise<unknown> = Promise.resolve();
      invoke.mockImplementation((command, args) => {
        if (command !== "write_file") return real(command, args);
        const turn = last.then(() => real(command, args)).then(() => open.promise);
        last = turn;
        return turn;
      });
      return open.resolve;
    }

    it("Save twice with nothing typed between, and with the text of the disk", async () => {
      const { app, notices } = await onePane();
      await type(" a", 0);
      await Promise.all([save(app), save(app)].map(done));
      await done(save(app));
      expect([disk.get(NOTES), isUnsaved(app, 0), await notices()]).toEqual(["notes a", false, 0]);
      await type(" b", 0);
      disk.set(NOTES, "notes a b");
      await done(save(app));
      expect([isUnsaved(app, 0), await notices()]).toEqual([false, 0]);
      expect(texts().filter((text) => text === "notes a b")).toEqual([]);
    });

    it.each(["Save", "the autosave"])("Save with more text while %s of the same pane runs", async (running) => {
      const { app, notices } = await onePane();
      const answer = slowAnswers();
      await type(" a", 0);
      const saves: Promise<unknown>[] = [];
      if (running === "Save") saves.push(save(app));
      else await after(1_050);
      await after(10);
      expect([disk.get(NOTES), isUnsaved(app, 0)]).toEqual(["notes a", true]);
      for (const key of [" b", " c"]) { await type(key, 0); saves.push(save(app)); await after(10); }
      answer();
      await done(Promise.all(saves));
      expect([disk.get(NOTES), isUnsaved(app, 0), await notices()]).toEqual(["notes a b c", false, 0]);
    });

    it("Save and close with more text while its own save runs: it is written, and the tab closes", async () => {
      const { app, notices } = await onePane();
      const answer = slowAnswers();
      await type(" a", 0);
      void save(app);
      await after(10);
      await type(" b", 0);
      app.answers.push("confirm");
      const closing = app.closeTab(first(app), first(app).tabs.activeTabId()!);
      await after(100);
      answer();
      await done(closing);
      expect([disk.get(NOTES), first(app).tabs.tabs().length, await notices()]).toEqual(["notes a b", 0, 0]);
    });

    it("the other pane is clean and older, and follows the disk: no notice in any pane", async () => {
      const app = await mountApp();
      await open(app, notes);
      await bothPanes(app);
      for (const key of [" a", " b"]) {
        await type(key, 1);
        await done(save(app));
        await changed(app);
      }
      expect(screens(app)).toEqual([["notes a b", false, null], ["notes a b", false, null]]);
    });
  });

  describe("a tab that waits for an answer makes no other text wait", () => {
    /** Keys in the pane without the notice and, within a second, in the one with it. */
    async function typeInBoth(app: App) {
      await focusPane(app, 1);
      await type(" MORE", 1);
      await after(400);
      await focusPane(app, 0);
      await type("!", 0);
    }

    it("the other tab saved: its next text is saved too, with no return to its pane", async () => {
      const app = await twoTexts();
      await after(4_000);
      await changed(app);
      expect(screens(app)).toEqual(OLDER_ASKS);
      await typeInBoth(app);
      await after(1_500);
      expect(texts()).toEqual(["notes two", "notes two MORE"]);
      expect(screens(app)).toEqual([["notes one!", true, CHANGED()], ["notes two MORE", false, null]]);
    });

    it("another program changed the file, and the other pane follows the disk: its text is saved", async () => {
      const app = await mountApp();
      await open(app, notes);
      await bothPanes(app);
      await focusPane(app, 0);
      await type(" one", 0);
      disk.set(NOTES, "outside");
      await changed(app);
      await after(2_000);
      expect(screens(app)).toEqual([["notes one", true, CHANGED()], ["outside", false, null]]);
      await typeInBoth(app);
      await after(1_500);
      expect(texts()).toEqual(["outside MORE"]);
      expect(screens(app)).toEqual([["notes one!", true, CHANGED()], ["outside MORE", false, null]]);
    });

    it("the same as two tabs of one pane", async () => {
      const app = await twoTexts();
      await after(4_000);
      await changed(app);
      await focusPane(app, 1);
      await type(" MORE", 1);
      app.manager.collapseRightPane();
      await settle();
      const pane = first(app);
      const held = pane.tabs.tabs().find((tab) => tab.held)!.id;
      const other = pane.tabs.tabs().find((tab) => !tab.held)!.id;
      await showTab(app, pane, held);
      await type("!", 0);
      await after(1_500);
      expect([texts(), screens(app)]).toEqual([["notes two", "notes two MORE"], [["notes one!", true, CHANGED()]]]);
      await showTab(app, pane, other);
      expect(screens(app)).toEqual([["notes two MORE", false, null]]);
    });

    it("the tab with the last keystroke is of a folder that closed: the text of the other folder is saved", async () => {
      const app = await mountApp();
      const SUB = `${ROOT}/sub`;
      disk.set(`${SUB}/a.md`, "base");
      await app.folder.openFolderPath(SUB);
      await open(app, { kind: "file", name: "a.md", path: "sub/a.md" });
      app.manager.splitFromActive();
      flush();
      const real = invoke.getMockImplementation()!;
      const slow = Promise.withResolvers<void>();
      invoke.mockImplementation(async (command, args) => {
        if (command === "mcp_set_roots") await slow.promise;
        return real(command, args);
      });
      // Its tabs close at once: this one is opened while the folder still closes.
      const closing = app.folder.requestCloseRoot(SUB);
      await settle();
      await open(app, file("a.md"), undefined, SUB);
      await type(" one", 0);
      await type(" late", 1);
      slow.resolve();
      await done(closing);
      await after(3_000);
      expect(written()).toEqual([[`${SUB}/a.md`, "base one"]]);
      expect([isUnsaved(app, 0), app.manager.panes()[1]!.editorContent()]).toEqual([false, "base late"]);
    });
  });

  describe("merging two texts by hand: keys that alternate between the panes", () => {
    /** Every text is saved, or its pane asks. */
    const settled = (app: App) => screens(app).map(([text, unsaved, notice]) =>
      (unsaved ? notice === CHANGED() : notice === null && disk.get(NOTES) === text));

    for (const notice of [false, true]) {
      for (const pause of [200, 700, 1_300]) {
        it(`${notice ? "with" : "without"} the notice there, one key each ${pause} ms: every text ends saved, or with a notice`, async () => {
          const app = await twoTexts();
          if (notice) { await after(4_000); await changed(app); }
          for (let i = 0; i < 12; i += 1) {
            const index = i % 2;
            await focusPane(app, index);
            await type(`${i % 10}`, index);
            await after(pause);
          }
          await after(4_000);
          expect(settled(app)).toEqual([true, true]);
          expect(screens(app).map(([text]) => text)).toEqual(["notes one02468" + "0", "notes two13579" + "1"]);
          // One of them is the text of the disk, and the keys went on being saved.
          expect(["notes one024680", "notes two135791"]).toContain(disk.get(NOTES));
        });
      }
    }
  });

  describe("a tab that changes pane while its save runs, with more text", () => {
    const moves: Record<string, (app: App) => void> = {
      "the split closes": (app) => app.manager.collapseRightPane(),
      "the tab is dragged": (app) => app.actions.moveTab(app.manager.panes()[1]!.tabs.activeTabId()!, 1),
    };
    for (const [what, move] of Object.entries(moves)) {
      for (const shown of [true, false]) {
        it(`${what}, and the tab is ${shown ? "shown" : "in the background"}: its text is saved, with no notice`, async () => {
          const app = await mountApp();
          await open(app, notes);
          const other = first(app).tabs.activeTabId()!;
          app.manager.splitFromActive();
          flush();
          await open(app, doc);
          const answers = slowDisk();
          await type(" a", 1);
          await after(1_050);
          await type(" b", 1);
          move(app);
          await settle();
          const pane = first(app);
          const moved = pane.tabs.tabs().find((tab) => tab.filePath === "doc.md")!.id;
          await showTab(app, pane, shown ? moved : other);
          answers[0]!(null);
          refuse = () => null;
          await after(5_000);
          expect(written()).toEqual([[DOC, "doc a"], [DOC, "doc a b"]]);
          await showTab(app, pane, moved);
          expect([pane.editorContent(), isUnsaved(app, 0), noticeText(0)]).toEqual(["doc a b", false, null]);
        });
      }
    }

    it("the tab closes instead: its write is not taken for one of the other tab", async () => {
      const app = await twoTexts();
      const answers = slowDisk();
      await after(750);
      expect(texts()).toEqual(["notes two"]);
      const second = app.manager.panes()[1]!;
      app.answers.push("deny");
      await done(app.closeTab(second, second.tabs.activeTabId()!));
      answers[0]!(null);
      refuse = () => null;
      await after(5_000);
      expect([texts(), noticeText(0)]).toEqual([["notes two"], CHANGED()]);
    });
  });

  it("the disk has only the first part of the running save of this tab: more text is saved, with no notice", async () => {
    const app = await mountApp();
    await open(app, notes);
    const real = invoke.getMockImplementation()!;
    const slow = Promise.withResolvers<void>();
    let writes = 0;
    invoke.mockImplementation(async (command, args) => {
      if (command === "write_file" && (writes += 1) === 1) disk.set(NOTES, "notes lo");
      if (command === "write_file") await slow.promise;
      return real(command, args);
    });
    await type(" long text", 0);
    await after(1_050);
    await type(" and more", 0);
    await after(1_050);
    expect([disk.get(NOTES), noticeText(0)]).toEqual(["notes lo", null]);
    slow.resolve();
    await after(3_000);
    expect([texts(), screens(app)]).toEqual([["notes long text", "notes long text and more"], [["notes long text and more", false, null]]]);
  });

  describe("Quit with two unsaved texts writes the one of the last keystroke", () => {
    for (const accept of [false, true]) {
      it(`a click in the older, Quit, and ${accept ? "the loss is accepted" : "Cancel"}`, async () => {
        const app = await twoTexts();
        await focusPane(app, 0);
        app.answers.push(accept ? "confirm" : "cancel");
        await done(app.leaving.quit());
        expect([texts(), app.asked, app.exits]).toEqual([["notes two"], [["notes.md"]], accept ? [0] : []]);
        if (accept) return;
        await after(3_000);
        expect([texts(), screens(app)]).toEqual([["notes two"], OLDER_ASKS]);
      });
    }

    it("a key in the older makes it the last one", async () => {
      const app = await twoTexts();
      await focusPane(app, 0);
      await type("!", 0);
      await focusPane(app, 1);
      await done(app.leaving.quit());
      expect([texts(), app.asked]).toEqual([["notes one!"], [["notes.md"]]]);
    });

    it("the update does the same", async () => {
      const app = await twoTexts();
      await focusPane(app, 0);
      await done(app.leaving.update(async () => {}));
      expect([texts(), app.asked]).toEqual([["notes two"], [["notes.md"]]]);
    });
  });

  it("Save and close of the older, through the folder above, does not replace the newer that was saved and typed in again", async () => {
    const app = await mountApp();
    const SUB = `${ROOT}/sub`;
    disk.set(`${SUB}/a.md`, "base");
    await app.folder.openFolderPath(SUB);
    await open(app, file("a.md"), undefined, SUB);
    app.manager.splitFromActive();
    flush();
    await open(app, { kind: "file", name: "a.md", path: "sub/a.md" });
    await type(" one", 0);
    await after(300);
    await type(" two", 1);
    await after(1_100);
    expect(texts()).toEqual(["base two"]);
    await type(" MORE", 1);
    await focusPane(app, 0);
    app.answers.push("confirm");
    const closing = app.closeTab(first(app), first(app).tabs.activeTabId()!);
    await after(0);
    await closing;
    await after(0);
    expect([texts(), first(app).tabs.tabs().length, noticeText(0)]).toEqual([["base two"], 1, CHANGED("a.md")]);
    await after(3_000);
    expect([texts(), noticeText(1)]).toEqual([["base two", "base two MORE"], null]);
  });

  // The queue of the backend (file_queue.rs): the second write waits for the first.
  it("the autosave finds its own text on the disk before the answer of that write: the newer text is saved, with no notice", async () => {
    const app = await mountApp();
    await open(app, notes);
    const real = invoke.getMockImplementation()!;
    const slow = Promise.withResolvers<void>();
    let writes = 0;
    invoke.mockImplementation(async (command, args) => {
      if (command !== "write_file") return real(command, args);
      if ((writes += 1) > 1) await slow.promise;
      await real(command, args);
      await slow.promise;
    });
    await type(" a", 0);
    await after(1_050);
    await type(" b", 0);
    await after(1_050);
    expect([disk.get(NOTES), isUnsaved(app, 0), noticeText(0)]).toEqual(["notes a", true, null]);
    slow.resolve();
    await after(3_000);
    expect([texts(), screens(app)]).toEqual([["notes a", "notes a b"], [["notes a b", false, null]]]);
  });

  describe("as two tabs of one pane", () => {
    async function twoTabs() {
      const app = await twoTexts();
      app.manager.collapseRightPane();
      await settle();
      const pane = first(app);
      const textOf = (id: string) => (id === pane.tabs.activeTabId() ? pane.editorContent() : pane.tabs.getTab(id)!.editorContent);
      const id = (text: string) => pane.tabs.tabs().find((tab) => textOf(tab.id) === text)!.id;
      return { app, pane, older: id("notes one"), newer: id("notes two") };
    }
    for (const visits of [["older"], ["newer", "older"], ["older", "newer"]] as const) {
      it(`shown: ${visits.join(", then ")}: only the newer is written, and the older asks`, async () => {
        const { app, pane, ...ids } = await twoTabs();
        for (const which of visits) await showTab(app, pane, ids[which]);
        await after(5_000);
        expect(texts()).toEqual(["notes two"]);
        await showTab(app, pane, ids.newer);
        expect(screens(app)).toEqual([["notes two", false, null]]);
        await showTab(app, pane, ids.older);
        await after(5_000);
        expect([texts(), screens(app)]).toEqual([["notes two"], [["notes one", true, CHANGED()]]]);
      });
    }
  });

  it("the split closes while the newer is being written: it is written once, and the older asks", async () => {
    const app = await twoTexts();
    const answers = slowDisk();
    await after(750);
    expect(texts()).toEqual(["notes two"]);
    app.manager.collapseRightPane();
    await settle();
    answers[0]!(null);
    refuse = () => null;
    await after(5_000);
    expect(texts()).toEqual(["notes two"]);
    const pane = first(app);
    const older = pane.tabs.tabs().find((tab) => (tab.id === pane.tabs.activeTabId() ? pane.editorContent() : tab.editorContent) === "notes one")!;
    await showTab(app, pane, older.id);
    await after(5_000);
    expect([texts(), screens(app)]).toEqual([["notes two"], [["notes one", true, CHANGED()]]]);
  });

  describe("a question is open", () => {
    const asks: Record<string, (app: App) => Promise<unknown>> = {
      "the close of the older": (app) => app.closeTab(first(app), first(app).tabs.activeTabId()!),
      "the close of the folder": (app) => app.folder.requestCloseRoot(ROOT),
    };
    for (const [what, ask] of Object.entries(asks)) {
      it(`${what}, and Cancel after a click in the older: the newer is saved, and the older asks`, async () => {
        const app = await twoTexts();
        const { promise, resolve } = Promise.withResolvers<"cancel">();
        app.answers.push(promise);
        const asked = ask(app);
        await focusPane(app, 0);
        await after(3_000);
        expect([app.asked.length, texts()]).toEqual([1, []]);
        resolve("cancel");
        await done(asked);
        await after(5_000);
        expect([texts(), screens(app)]).toEqual([["notes two"], OLDER_ASKS]);
      });
    }

    it("Discard of the newer: the older is saved, because it is the only one left", async () => {
      const app = await twoTexts();
      const second = app.manager.panes()[1]!;
      app.answers.push("deny");
      await done(app.closeTab(second, second.tabs.activeTabId()!));
      await after(5_000);
      expect([texts(), noticeText(0)]).toEqual([["notes one"], null]);
    });

    // Quit writes the text of the pane in use. The other one is what it asks about.
    it("Quit from the newer, and Cancel: a click in the older writes nothing, and it asks", async () => {
      const app = await twoTexts();
      await focusPane(app, 1);
      await done(app.leaving.quit());
      expect([app.asked, app.exits, texts()]).toEqual([[["notes.md"]], [], ["notes two"]]);
      await focusPane(app, 0);
      await after(5_000);
      expect([texts(), screens(app)]).toEqual([["notes two"], OLDER_ASKS]);
    });
  });

  describe("while both texts wait, and the person clicks in the older", () => {
    it("the file is renamed: the newer goes to the new name, and the older asks", async () => {
      const app = await twoTexts();
      await done(app.folder.handleRename(notes, ROOT, "new.md"));
      await focusPane(app, 0);
      await after(5_000);
      expect(written()).toEqual([[`${ROOT}/new.md`, "notes two"]]);
      expect(screens(app)).toEqual([["notes one", true, CHANGED("new.md")], ["notes two", false, null]]);
    });

    it("the file goes to the Trash: nothing is written, and both say it", async () => {
      const app = await twoTexts();
      await done(app.folder.handleDelete(notes, ROOT));
      await focusPane(app, 0);
      await after(5_000);
      expect([disk.has(NOTES), texts()]).toEqual([false, []]);
      expect(app.manager.panes().map((_, index) => buttons(index))).toEqual([["Save it again", "Save a copy…"], ["Save it again", "Save a copy…"]]);
      expect(screens(app).map(([text]) => text)).toEqual(["notes one", "notes two"]);
    });

    it("another program deletes the file: the newer makes it again, and the older asks", async () => {
      const app = await twoTexts();
      disk.delete(NOTES);
      await changed(app);
      await app.folder.refreshRoot(ROOT);
      await focusPane(app, 0);
      await after(5_000);
      expect([texts(), screens(app)]).toEqual([["notes two"], OLDER_ASKS]);
    });

    // The tree does not have the file: its tab shows nothing for a moment.
    it("another program deletes the file, and the person goes to another tab and back: the newer makes it again, and the older asks", async () => {
      const app = await twoTexts();
      const id = first(app).tabs.activeTabId()!;
      disk.delete(NOTES);
      await changed(app);
      await app.folder.refreshRoot(ROOT);
      await focusPane(app, 0);
      await open(app, doc, first(app));
      await showTab(app, first(app), id);
      expect(texts()).toEqual([]);
      await after(5_000);
      expect([texts(), screens(app)]).toEqual([["notes two"], OLDER_ASKS]);
    });

    it("another program writes a third text: nothing is replaced, and both ask", async () => {
      const app = await twoTexts();
      disk.set(NOTES, "outside");
      await focusPane(app, 0);
      await after(5_000);
      expect([disk.get(NOTES), texts()]).toEqual(["outside", []]);
      expect(screens(app)).toEqual([["notes one", true, CHANGED()], ["notes two", true, CHANGED()]]);
    });

    it("the disk refuses the newer: the older is not written in its place; Try again saves the newer, and the older asks", async () => {
      const app = await twoTexts();
      refuse = () => DENIED;
      await focusPane(app, 0);
      await after(5_000);
      expect([texts(), noticeText(1)]).toEqual([["notes two"], deniedText("notes.md")]);
      refuse = () => null;
      await focusPane(app, 1);
      await focusPane(app, 0);
      button("Try again", 1).click();
      await after(5_000);
      expect([disk.get(NOTES), texts().includes("notes one"), screens(app)]).toEqual(["notes two", false, OLDER_ASKS]);
    });

    it("the newer is in Preview: it is saved, and the older asks", async () => {
      const app = await twoTexts();
      app.manager.panes()[1]!.setEditorMode("preview");
      await focusPane(app, 0);
      await after(5_000);
      expect([texts(), screens(app)]).toEqual([["notes two"], OLDER_ASKS]);
    });
  });
});
