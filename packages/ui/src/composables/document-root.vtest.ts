// MRK-167: with two folders open, the document of one is never read, written,
// cleared, renamed or named through the other. The real pane manager, app
// state, tab actions, file loader, folder store, autosave, PaneView and
// ExcalidrawFrame run here; only the IPC is a double, over a disk in memory.
//
// Folder A is `/a`, folder B is `/b`, and both hold `notes.md` and
// `sketch.excalidraw`. Opening a folder selects it in the tree, so after
// "B opened" the tree points at B while the document on screen is still A's.
import { createComponent, createMemo, createRoot, createSignal, flush, Show } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@solidjs/testing-library";
import type { FSEntry } from "@markdraw/core/types.ts";
import { createFileAutosave } from "../../../../apps/desktop/src/lib/file-autosave.ts";
import { createFileLoader } from "../../../../apps/desktop/src/lib/file-loader.ts";
import { createFolder } from "../../../../apps/desktop/src/lib/folder.ts";
import { savedFileIndexTarget } from "../../../../apps/desktop/src/lib/index-target.ts";
import { captureMcpState } from "../../../../apps/desktop/src/lib/mcp-live-state.ts";
import { createNavigation } from "../../../../apps/desktop/src/lib/navigation.ts";
import { createTabActions } from "../../../../apps/desktop/src/lib/tab-actions.ts";
import { FileWatcher } from "../../../../apps/desktop/src/lib/watcher.ts";
import { SCRATCH_ROOT_ID, scratchPath } from "../../../../apps/desktop/src/lib/scratch.ts";
import type { OwnWrites } from "../../../../apps/desktop/src/lib/external-reload.ts";
import { ExcalidrawFrame } from "../../../../apps/desktop/src/components/excalidraw-frame.tsx";
import { PaneView } from "../components/pane-view.tsx";
import { createAppState, type AppState } from "./create-app-state.ts";
import { createPaneManager } from "./create-pane-manager.ts";
import type { PaneStore } from "./create-pane-store.ts";

vi.mock("../lib/dnd/index.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/dnd/index.ts")>(),
  useDroppable: () => ({ ref: () => {}, isDropTarget: () => false }),
}));

const file = (path: string): FSEntry => ({ kind: "file", name: path.slice(path.lastIndexOf("/") + 1), path });
const notes = file("notes.md");
const other = file("other.md");
const sketch = file("sketch.excalidraw");
const photo = file("photo.png");
const page = file("page.html");
const data = file("data.txt");
const scene = (id: string) => JSON.stringify({ elements: [{ id }], appState: {}, files: {} });

let disk: Map<string, string>;
let holds: Map<string, Promise<void>>;
let writeHold: Promise<void> | null;
let registryHold: Promise<void> | null;
let writeFails: string | null;
const invoke = vi.fn<(command: string, args: Record<string, unknown>) => Promise<unknown>>();
const disposers: (() => void)[] = [];

/** The files right under `dir`, and one level of folders below it. */
function readDir(dir: string): FSEntry[] {
  const names = [...disk.keys()].filter((path) => path.startsWith(`${dir}/`)).map((path) => path.slice(dir.length + 1));
  const folders = new Set(names.filter((name) => name.includes("/")).map((name) => name.split("/")[0]!));
  return [
    ...[...folders].map((name): FSEntry => ({
      kind: "directory", name, path: name,
      children: names.filter((path) => path.startsWith(`${name}/`)).map(file),
    })),
    ...names.filter((name) => !name.includes("/")).map(file),
  ];
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  disk = new Map([
    ["/a/notes.md", "text of A"], ["/a/other.md", "other of A"], ["/a/sketch.excalidraw", scene("from-A")],
    ["/a/photo.png", ""], ["/a/page.html", "<p>page of A</p>"],
    ["/a/data.txt", "data of A"], ["/b/data.txt", "data of B"],
    ["/b/notes.md", "text of B"], ["/b/sketch.excalidraw", scene("from-B")],
  ]);
  holds = new Map();
  writeHold = null;
  registryHold = null;
  writeFails = null;
  invoke.mockReset();
  invoke.mockImplementation(async (command, args) => {
    const path = args?.path as string;
    switch (command) {
      case "read_dir": return readDir(path);
      case "plugin:event|listen": return 1;
      case "reply_link_destination": return { exists: disk.has((args.links as string[])[0]!), folder: false, looked: true };
      case "mcp_set_roots": return registryHold;
      case "read_file": {
        await holds.get(path);
        const text = disk.get(path);
        if (text === undefined) throw new Error("No such file or directory (os error 2)");
        return text;
      }
      case "read_file_relative": return disk.get(`${args.root}/${args.relativePath}`) ?? null;
      case "write_file":
        await writeHold;
        if (path === writeFails) throw new Error("Permission denied (os error 13)");
        disk.set(path, args.content as string);
        return;
      case "rename_file":
        disk.set(`${args.root}/${args.newRelative}`, disk.get(`${args.root}/${args.oldRelative}`)!);
        disk.delete(`${args.root}/${args.oldRelative}`);
        return;
      case "move_path":
        disk.set(`${args.dstRoot}/${args.dstRelative}`, disk.get(`${args.srcRoot}/${args.srcRelative}`)!);
        disk.delete(`${args.srcRoot}/${args.srcRelative}`);
        return;
      case "trash_path":
        disk.delete(`${args.root}/${args.relative}`);
        return;
    }
  });
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke, transformCallback: () => 1, convertFileSrc: (path: string) => `asset:${path}` });
  vi.stubGlobal("__TAURI_EVENT_PLUGIN_INTERNALS__", { unregisterListener: vi.fn() });
});

afterEach(() => {
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
  vi.clearAllTimers();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Lets reads, conversions and their timers finish, but not an autosave. */
const settle = async (ms = 20) => {
  for (let i = 0; i < 3; i += 1) { await vi.advanceTimersByTimeAsync(ms); flush(); }
};
/** Longer than the autosave debounce of 1 s. */
const autosave = () => settle(500);
const hold = (path: string) => {
  const gate = Promise.withResolvers<void>();
  holds.set(path, gate.promise);
  return () => { holds.delete(path); gate.resolve(); };
};

type Answer = "confirm" | "deny" | "cancel";
function app() {
  const watcher = new FileWatcher(() => {});
  const marks: string[] = [];
  const asked: string[][] = [];
  const answers: Answer[] = [];
  const readers: ((path: string) => Promise<string | null>)[] = [];
  const writes: OwnWrites = {
    mark: (path) => { marks.push(path); }, matches: async () => false, forget: () => {}, revision: () => marks.length,
  };
  return createRoot((dispose) => {
    disposers.push(dispose);
    const paneManager: ReturnType<typeof createPaneManager> = createPaneManager({
      onTabSelected: (pane, tab) => { void actions.selectTab(pane, tab); },
    });
    const state: AppState = createAppState({
      paneManager, getStoredTheme: () => "system", applyTheme: () => {},
      convertAdoc: async () => { throw new Error("unexpected"); },
      convertMarkdown: async ({ fileContent, readFile }) => {
        if (readFile) readers.push(readFile);
        return { html: `<p>${fileContent}</p>`, frontmatter: null, toc: null, meta: {} };
      },
    });
    const [rootPaths, setRootPaths] = createSignal(new Map<string, string>());
    const loader = createFileLoader({ state, rootPaths, watcher });
    const actions: ReturnType<typeof createTabActions> = createTabActions({ state, rootPaths, ...loader });
    const folder = createFolder({
      state, rootPaths, setRootPaths, watcher,
      onRootClosed: actions.closeRootTabs, onFileRenamed: actions.renameOpenTab,
      confirmUnsavedRootClose: async (tabs) => {
        asked.push(tabs.map((tab) => tab.path));
        return answers.shift() ?? "cancel";
      },
    });
    const navigation = createNavigation({
      state, rootPaths, loadFileContent: loader.loadFileContent,
      tabStore: () => paneManager.activePane().tabs,
      onActivateTab: (id) => { void actions.activateTab(paneManager.activePane(), id); },
      onOpenFile: actions.openFile,
    });
    createFileAutosave(state, folder.handleEditorSave, () => {}, { writes, rootPath: (id) => id ? rootPaths().get(id) : undefined });
    return { state, paneManager, rootPaths, actions, folder, loader, navigation, watcher, marks, asked, answers, readers };
  });
}
type App = ReturnType<typeof app>;

/** Types in the pane the way the editor does, with the mode it shows. */
function type(pane: PaneStore, text: string) {
  pane.setEditorMode("edit");
  pane.setEditorContent(text);
  flush();
}
async function open(t: App, entry: FSEntry, rootId: string) {
  void t.actions.openFile(entry, rootId, true);
  await settle();
}
async function openRoot(t: App, path: string) {
  await t.folder.openFolderPath(path);
  await settle();
}
/** Folder A open with `entries`, then folder B opened: the tree points at B. */
async function documentOfAWithBSelected(...entries: FSEntry[]) {
  const t = app();
  await openRoot(t, "/a");
  for (const entry of entries) await open(t, entry, "/a");
  await openRoot(t, "/b");
  const pane = t.paneManager.activePane();
  // The premise of every case below, and what the tree must keep showing.
  expect([pane.selectedRootId(), pane.tabs.getActiveTab()?.rootId]).toEqual(["/b", "/a"]);
  return { ...t, pane };
}
const shown = (pane: PaneStore) => [pane.selectedFile()?.path, pane.editorContent()];
const reads = (path: string) => invoke.mock.calls.filter(([command, args]) => command === "read_file" && args.path === path).length;

describe("text of the open document", () => {
  for (const order of ["during", "after"] as const) {
    it(`is saved in its own folder when another one opens ${order} its load`, async () => {
      const t = app();
      await openRoot(t, "/a");
      const release = hold("/a/notes.md");
      void t.actions.openFile(notes, "/a", true);
      await settle();
      if (order === "during") await openRoot(t, "/b");
      release();
      await settle();
      if (order === "after") await openRoot(t, "/b");
      const pane = t.paneManager.activePane();
      expect([pane.selectedRootId(), ...shown(pane)]).toEqual(["/b", "notes.md", "text of A"]);
      type(pane, "edited A");
      await autosave();
      expect([disk.get("/a/notes.md"), disk.get("/b/notes.md")]).toEqual(["edited A", "text of B"]);
      // The watcher recognizes the save by the path that was written.
      expect(t.marks).toEqual(["/a/notes.md"]);
    });
  }

  it("is saved once when another folder opens inside the autosave delay", async () => {
    const t = app();
    await openRoot(t, "/a");
    await open(t, notes, "/a");
    const pane = t.paneManager.activePane();
    type(pane, "edited A");
    await settle(200);
    await openRoot(t, "/b");
    // 660 ms after the edit: opening the folder must not start the delay again.
    await settle(130);
    expect(disk.get("/a/notes.md")).toBe("edited A");
  });

  it("a save that ends after another folder opened clears the dirty mark", async () => {
    const t = app();
    await openRoot(t, "/a");
    await open(t, notes, "/a");
    const pane = t.paneManager.activePane();
    type(pane, "edited A");
    const gate = Promise.withResolvers<void>();
    writeHold = gate.promise;
    const saving = t.folder.handleEditorSave();
    await openRoot(t, "/b");
    gate.resolve();
    await saving;
    flush();
    expect(pane.savedContent()).toBe("edited A");
    expect([disk.get("/a/notes.md"), disk.get("/b/notes.md")]).toEqual(["edited A", "text of B"]);
  });

  it("a late answer for A does not enter the loaded tab of the same path in B", async () => {
    const t = app();
    await openRoot(t, "/a");
    await openRoot(t, "/b");
    await open(t, notes, "/b");
    const pane = t.paneManager.activePane();
    const tabB = pane.tabs.activeTabId()!;
    const release = hold("/a/notes.md");
    void t.actions.openFile(notes, "/a", true);
    await settle();
    void t.actions.activateTab(pane, tabB);
    await settle();
    release();
    await settle();
    expect(pane.tabs.activeTabId()).toBe(tabB);
    expect(shown(pane)).toEqual(["notes.md", "text of B"]);
  });

  it("keeps its preview: a conversion that waited while another folder opened is shown", async () => {
    const t = app();
    await openRoot(t, "/a");
    await open(t, notes, "/a");
    const pane = t.paneManager.activePane();
    const fallback = vi.fn(async () => null);
    t.state.debouncedConvert("edited A", "notes.md", fallback, pane);
    flush();
    await openRoot(t, "/b");
    await settle(150);
    expect(pane.html()).toBe("<p>edited A</p>");
  });

  it("converts an edit with the reader of its own folder", async () => {
    const t = await documentOfAWithBSelected(notes);
    disk.set("/a/part.md", "part of A");
    disk.set("/b/part.md", "part of B");
    const fallback = vi.fn(async () => null);
    t.state.debouncedConvert("edited A", "notes.md", fallback, t.pane);
    flush();
    await settle(150);
    expect(t.pane.html()).toBe("<p>edited A</p>");
    expect(await t.readers.at(-1)!("part.md")).toBe("part of A");
    expect(fallback).not.toHaveBeenCalled();
  });

  it("takes a change made on disk while another folder is selected", async () => {
    const t = await documentOfAWithBSelected(notes);
    disk.set("/a/notes.md", "changed elsewhere");
    void t.loader.handleWatcherChange(["/a/notes.md"], "focused");
    await settle();
    expect(shown(t.pane)).toEqual(["notes.md", "changed elsewhere"]);
    // Nobody opened anything: the tree keeps the folder that was selected.
    expect(t.pane.selectedRootId()).toBe("/b");
  });

  it("takes a change made on disk when another folder opens during the read", async () => {
    const t = app();
    await openRoot(t, "/a");
    await open(t, notes, "/a");
    disk.set("/a/notes.md", "changed elsewhere");
    const release = hold("/a/notes.md");
    void t.loader.handleWatcherChange(["/a/notes.md"], "focused");
    await settle();
    await openRoot(t, "/b");
    release();
    await settle();
    expect(shown(t.paneManager.activePane())).toEqual(["notes.md", "changed elsewhere"]);
  });

  it("a refresh with no folder given reads the folder of the document", async () => {
    const t = await documentOfAWithBSelected(notes);
    disk.set("/a/notes.md", "changed elsewhere");
    void t.loader.refreshFromDisk(notes);
    await settle();
    expect(shown(t.pane)).toEqual(["notes.md", "changed elsewhere"]);
  });

  it("clicking its row again neither reads the file nor drops what was typed", async () => {
    const t = await documentOfAWithBSelected(data);
    expect(reads("/a/data.txt")).toBe(1);
    void t.actions.openFile(data, "/a");
    await settle();
    expect(reads("/a/data.txt")).toBe(1);
    // Opening the file selects its folder again.
    expect(t.pane.selectedRootId()).toBe("/a");
    await openRoot(t, "/b");
    type(t.pane, "typed in A");
    void t.actions.openFile(data, "/a");
    await settle();
    expect(shown(t.pane)).toEqual(["data.txt", "typed in A"]);
  });

  it("a file shown again keeps its read when another folder opens meanwhile", async () => {
    const t = app();
    await openRoot(t, "/a");
    await open(t, data, "/a");
    await open(t, other, "/a");
    disk.set("/a/data.txt", "changed elsewhere");
    const release = hold("/a/data.txt");
    void t.actions.openFile(data, "/a", true);
    await settle();
    await openRoot(t, "/b");
    release();
    await settle();
    expect(shown(t.paneManager.activePane())).toEqual(["data.txt", "changed elsewhere"]);
  });

  it("selecting its tab again after a change on disk keeps the text typed and its preview", async () => {
    const t = await documentOfAWithBSelected(notes);
    t.state.setAutoRefresh(false);
    t.state.debouncedConvert("typed in A", "notes.md", async () => null, t.pane);
    flush();
    await settle(150);
    disk.set("/a/notes.md", "changed elsewhere");
    void t.loader.handleWatcherChange(["/a/notes.md"], "focused");
    await settle();
    void t.actions.activateTab(t.pane, t.pane.tabs.activeTabId()!);
    flush();
    expect([...shown(t.pane), t.pane.html()]).toEqual(["notes.md", "typed in A", "<p>typed in A</p>"]);
    await settle();
    expect([...shown(t.pane), t.pane.html()]).toEqual(["notes.md", "typed in A", "<p>typed in A</p>"]);
  });
});

describe("a tab with no file", () => {
  it("filed under the scratch folder and shown again writes nothing when another folder opens", async () => {
    const t = app();
    await openRoot(t, "/a");
    const pane = t.paneManager.activePane();
    // app.tsx opens a scratch and then `handleNewTab` files the empty tab under
    // the folder selected at that moment: the scratch one.
    const show = (entry: FSEntry, selected: FSEntry | null) => {
      pane.tabs.snapshotActiveTab();
      pane.tabs.openTab(entry, SCRATCH_ROOT_ID);
      pane.setSelectedFile(selected);
      pane.setSelectedRootId(SCRATCH_ROOT_ID);
      pane.setEditorContent("");
      pane.setSavedContent("");
      flush();
      return pane.tabs.activeTabId()!;
    };
    const scratch = { kind: "file" as const, name: "one.md", path: scratchPath("one.md") };
    const draft = show(scratch, scratch);
    const empty = show({ kind: "file", name: "New Tab", path: "" }, null);
    void t.actions.activateTab(pane, draft);
    await settle();
    void t.actions.activateTab(pane, empty);
    await settle();
    await openRoot(t, "/b");
    // The premise: the pane holds an entry with no path, and B is selected.
    expect([pane.selectedFile()?.path, pane.selectedRootId()]).toEqual(["", "/b"]);
    type(pane, "typed in the empty tab");
    await autosave();
    await t.folder.handleEditorSave();
    expect(invoke.mock.calls.filter(([command]) => command === "write_file")).toEqual([]);
    expect(pane.editorContent()).toBe("typed in the empty tab");
  });
});

describe("files of the other folder", () => {
  it("a refresh of B during the load of A does not leave A empty", async () => {
    const t = app();
    await openRoot(t, "/a");
    const release = hold("/a/other.md");
    void t.actions.openFile(other, "/a", true);
    await settle();
    await openRoot(t, "/b");
    await t.folder.refreshRoot("/b");
    await t.folder.refreshAllRoots();
    await settle();
    release();
    await settle();
    const pane = t.paneManager.activePane();
    expect([pane.tabs.getActiveTab()?.needsLoad, ...shown(pane)]).toEqual([false, "other.md", "other of A"]);
  });

  it("a refresh of A clears a document of A that left the disk", async () => {
    for (const refresh of ["refreshRoot", "refreshAllRoots"] as const) {
      const t = await documentOfAWithBSelected(other);
      disk.delete("/a/other.md");
      await (refresh === "refreshRoot" ? t.folder.refreshRoot("/a") : t.folder.refreshAllRoots());
      flush();
      expect(t.pane.selectedFile()).toBeNull();
      disk.set("/a/other.md", "other of A");
    }
  });

  for (const op of ["rename", "delete", "move"] as const) {
    it(`${op} of B/notes.md does not touch the open A/notes.md`, async () => {
      const t = await documentOfAWithBSelected(notes);
      disk.set("/b/sub/x.md", "x");
      if (op === "rename") await t.folder.handleRename(notes, "/b", "renamed.md");
      else if (op === "delete") await t.folder.handleDelete(notes, "/b");
      else await t.folder.handleMove(notes, "sub", "/b");
      await settle();
      expect(shown(t.pane)).toEqual(["notes.md", "text of A"]);
      type(t.pane, "edited A");
      await autosave();
      expect(disk.get("/a/notes.md")).toBe("edited A");
      expect([disk.get("/b/notes.md"), disk.get("/b/renamed.md"), disk.get("/b/sub/notes.md")]).toEqual(
        op === "rename" ? [undefined, "text of B", undefined] : op === "move" ? [undefined, undefined, "text of B"] : [undefined, undefined, undefined],
      );
    });
  }

  it("a delete of A/notes.md clears the open document of A", async () => {
    const t = await documentOfAWithBSelected(notes);
    const deleting = t.folder.handleDelete(notes, "/a");
    await settle();
    await deleting;
    flush();
    expect(shown(t.pane)).toEqual([undefined, ""]);
  });

  it("a rename of A/notes.md that ends after B opened moves the document to its new name", async () => {
    const t = app();
    await openRoot(t, "/a");
    await open(t, notes, "/a");
    const renaming = t.folder.handleRename(notes, "/a", "renamed.md");
    await openRoot(t, "/b");
    await renaming;
    await settle();
    const pane = t.paneManager.activePane();
    expect(shown(pane)).toEqual(["renamed.md", "text of A"]);
    type(pane, "edited A");
    await autosave();
    expect([disk.get("/a/renamed.md"), disk.get("/b/notes.md")]).toEqual(["edited A", "text of B"]);
  });

  it("a folder of A renamed keeps the open document that lives in it", async () => {
    disk.set("/a/sub/deep.md", "deep of A");
    const t = await documentOfAWithBSelected(file("sub/deep.md"));
    t.state.rewriteTabPaths("/a", "sub", "moved");
    flush();
    expect(t.pane.selectedFile()?.path).toBe("moved/deep.md");
  });
});

describe("closing a folder", () => {
  it("B: the document of A, its edits, its preview and its undo steps stay, and the tree goes back to A", async () => {
    const t = await documentOfAWithBSelected(other, notes);
    const id = t.pane.tabs.activeTabId()!;
    const undo = { doc: "steps" } as never;
    t.state.saveEditorHistory(t.pane, id, undo);
    t.state.debouncedConvert("typed in A", "notes.md", async () => null, t.pane);
    flush();
    await settle(150);
    expect(await t.folder.requestCloseRoot("/b")).toBe(true);
    await settle();
    expect(t.asked).toEqual([]);
    expect([...shown(t.pane), t.pane.savedContent(), t.pane.html(), t.pane.selectedRootId()])
      .toEqual(["notes.md", "typed in A", "text of A", "<p>typed in A</p>", "/a"]);
    expect(t.state.loadEditorHistory(t.pane, id)).toBe(undo);

    void t.actions.activateTab(t.pane, t.pane.tabs.tabs()[0]!.id);
    await settle();
    void t.actions.activateTab(t.pane, id);
    await settle();
    expect(shown(t.pane)).toEqual(["notes.md", "typed in A"]);
    type(t.pane, "typed in Ax");
    await autosave();
    expect([disk.get("/a/notes.md"), disk.get("/b/notes.md")]).toEqual(["typed in Ax", "text of B"]);
  });

  for (const active of [0, 1] as const) {
    it(`B, with pane ${active} active: the pane of A keeps its document and the pane of B is cleared`, async () => {
      const t = app();
      await openRoot(t, "/a");
      await open(t, notes, "/a");
      await openRoot(t, "/b");
      const right = t.paneManager.splitFromActive()!;
      flush();
      await open(t, notes, "/b");
      const left = t.paneManager.panes()[0]!;
      t.paneManager.setActivePane(active);
      flush();
      expect([left.selectedRootId(), right.selectedRootId()]).toEqual(["/b", "/b"]);
      expect(await t.folder.requestCloseRoot("/b")).toBe(true);
      await settle();
      expect([left.selectedRootId(), ...shown(left)]).toEqual(["/a", "notes.md", "text of A"]);
      expect([right.selectedRootId(), ...shown(right), right.tabs.tabs()]).toEqual([null, undefined, "", []]);
      t.paneManager.setActivePane(0);
      type(left, "edited A");
      await autosave();
      expect([disk.get("/a/notes.md"), disk.get("/b/notes.md")]).toEqual(["edited A", "text of B"]);
    });
  }

  it("what was cut in a folder leaves the clipboard with that folder, and only with it", async () => {
    const t = app();
    await openRoot(t, "/a");
    await openRoot(t, "/b");
    t.state.setMoveClipboard({ entry: notes, rootId: "/a", mode: "cut" });
    flush();
    t.state.removeRoot("/b");
    flush();
    expect(t.state.moveClipboard()?.rootId).toBe("/a");
    t.state.removeRoot("/a");
    flush();
    expect(t.state.moveClipboard()).toBeNull();
  });

  it("a pane with no tab, in either position, is cleared only by its own folder", async () => {
    const t = app();
    await openRoot(t, "/a");
    t.paneManager.splitFromActive();
    flush();
    const [left, right] = t.paneManager.panes() as [PaneStore, PaneStore];
    for (const pane of [left, right]) {
      pane.setSelectedRootId("/a");
      pane.setSelectedFile(notes);
      pane.setEditorContent("no tab");
    }
    flush();
    t.state.removeRoot("/b");
    flush();
    expect([shown(left), shown(right)]).toEqual([["notes.md", "no tab"], ["notes.md", "no tab"]]);
    t.state.removeRoot("/a");
    flush();
    expect([shown(left), shown(right)]).toEqual([[undefined, ""], [undefined, ""]]);
    expect([left.selectedRootId(), right.selectedRootId()]).toEqual([null, null]);
  });

  for (const answer of ["cancel", "confirm", "deny"] as const) {
    it(`A with its document unsaved asks once, and "${answer}" does what it says`, async () => {
      const t = await documentOfAWithBSelected(notes);
      type(t.pane, "typed in A");
      t.answers.push(answer);
      const closed = await t.folder.requestCloseRoot("/a");
      await settle();
      expect(t.asked).toEqual([["/a/notes.md"]]);
      expect(closed).toBe(answer !== "cancel");
      expect(disk.get("/a/notes.md")).toBe(answer === "confirm" ? "typed in A" : "text of A");
      expect(disk.get("/b/notes.md")).toBe("text of B");
      expect(shown(t.pane)).toEqual(answer === "cancel" ? ["notes.md", "typed in A"] : [undefined, ""]);
      expect([...t.rootPaths().keys()]).toEqual(answer === "cancel" ? ["/a", "/b"] : ["/b"]);
    });
  }

  it("A with a save that fails keeps it open, and the file that was saved is no longer unsaved", async () => {
    const t = await documentOfAWithBSelected(notes);
    type(t.pane, "typed in A");
    t.pane.tabs.openTab(other, "/a", { background: true });
    flush();
    t.pane.tabs.updateTabContent(t.pane.tabs.tabs()[1]!.id, { editorContent: "typed too", savedContent: "other of A", needsLoad: false });
    flush();
    writeFails = "/a/other.md";
    t.answers.push("confirm");
    const failure = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await t.folder.requestCloseRoot("/a")).toBe(false);
    flush();
    expect(failure).toHaveBeenCalledOnce();
    failure.mockRestore();
    expect([disk.get("/a/notes.md"), t.pane.editorContent(), t.pane.savedContent()]).toEqual(["typed in A", "typed in A", "typed in A"]);
  });

  for (const pane of ["active", "inactive"] as const) {
    it(`a file opened and typed in while the close was being applied is not emptied (${pane} pane)`, async () => {
      const t = await documentOfAWithBSelected(notes);
      const gate = Promise.withResolvers<void>();
      registryHold = gate.promise;
      const closing = t.folder.requestCloseRoot("/a");
      await settle();
      await open(t, other, "/a");
      type(t.pane, "typed late");
      await openRoot(t, "/b");
      if (pane === "inactive") { t.paneManager.splitFromActive(); flush(); }
      const stop = vi.spyOn(t.watcher, "stop");
      gate.resolve();
      expect(await closing).toBe(true);
      await settle();
      expect([...t.rootPaths().keys()]).toEqual(["/b"]);
      expect(shown(t.pane)).toEqual(["other.md", "typed late"]);
      expect(t.pane.tabs.tabs().map((tab) => tab.filePath)).toEqual(["other.md"]);
      // Its folder is closed: nothing follows the file on disk any more.
      if (pane === "active") expect(stop).toHaveBeenCalled();
    });
  }

  it("a nested folder: the document of the outer one stays, with the same file open in both", async () => {
    disk.set("/a/sub/deep.md", "deep");
    const t = app();
    await openRoot(t, "/a");
    await open(t, file("sub/deep.md"), "/a");
    await openRoot(t, "/a/sub");
    const pane = t.paneManager.activePane();
    expect(pane.selectedRootId()).toBe("/a/sub");
    await open(t, file("deep.md"), "/a/sub");
    expect(pane.tabs.tabs().map((tab) => [tab.rootId, tab.filePath])).toEqual([["/a", "sub/deep.md"], ["/a/sub", "deep.md"]]);
    void t.actions.activateTab(pane, pane.tabs.tabs()[0]!.id);
    await settle();
    expect(await t.folder.requestCloseRoot("/a/sub")).toBe(true);
    await settle();
    expect(pane.tabs.tabs().map((tab) => tab.rootId)).toEqual(["/a"]);
    expect([pane.selectedRootId(), ...shown(pane)]).toEqual(["/a", "sub/deep.md", "deep"]);
    type(pane, "deeper");
    await autosave();
    expect(disk.get("/a/sub/deep.md")).toBe("deeper");
  });

  it("with an empty tab on screen, only the selected folder counts", async () => {
    const t = await documentOfAWithBSelected(notes);
    // app.tsx `handleNewTab`: a tab with no file, filed under the selected folder.
    t.pane.tabs.snapshotActiveTab();
    t.pane.tabs.openTab({ kind: "file", name: "New Tab", path: "" }, "/b");
    t.pane.setSelectedFile(null);
    t.pane.setEditorContent("");
    t.pane.setSavedContent("");
    flush();
    expect(t.state.documentRootName()).toBe("b");
    expect(await t.folder.requestCloseRoot("/b")).toBe(true);
    await settle();
    // The empty tab goes with B, and the document of A comes back whole.
    expect([t.pane.selectedRootId(), ...shown(t.pane)]).toEqual(["/a", "notes.md", "text of A"]);
  });

  it("an empty tab made before B opened does not answer for its old folder", async () => {
    const t = app();
    await openRoot(t, "/a");
    t.paneManager.activePane().tabs.openTab({ kind: "file", name: "New Tab", path: "" }, "/a");
    flush();
    expect(t.state.documentRootName()).toBe("a");
    await openRoot(t, "/b");
    expect(t.state.documentRootName()).toBe("b");
  });
});

describe("what the app says about the open document", () => {
  it("back, forward and a link stay in the folder of the document", async () => {
    const t = await documentOfAWithBSelected(notes, other);
    t.navigation.handleGoBack();
    await settle();
    expect([t.pane.tabs.getActiveTab()?.rootId, ...shown(t.pane)]).toEqual(["/a", "notes.md", "text of A"]);
    await openRoot(t, "/b");
    t.navigation.handleGoForward();
    await settle();
    expect([t.pane.tabs.getActiveTab()?.rootId, ...shown(t.pane)]).toEqual(["/a", "other.md", "other of A"]);
    await openRoot(t, "/b");
    // Both folders hold a notes.md: the link means the one beside the document.
    await t.navigation.handleNavigate("notes.md");
    await settle();
    expect([t.pane.tabs.getActiveTab()?.rootId, ...shown(t.pane)]).toEqual(["/a", "notes.md", "text of A"]);
  });

  it("the status bar and the chat context name the folder of the document", async () => {
    const t = await documentOfAWithBSelected(notes);
    expect(t.state.documentRootName()).toBe("a");
    expect(t.state.sentContextItems().map((item) => [item.path, item.rootId, item.content])).toEqual([["notes.md", "/a", "text of A"]]);
    // The folder just opened still answers for the tree (recent files use it).
    expect(t.state.rootName()).toBe("b");
  });

  it("the document of the active pane counts, not the one of the other pane", async () => {
    const t = app();
    await openRoot(t, "/a");
    await open(t, notes, "/a");
    await openRoot(t, "/b");
    t.paneManager.splitFromActive();
    flush();
    await open(t, notes, "/b");
    expect(t.state.documentRootName()).toBe("b");
    expect(t.state.sentContextItems().map((item) => item.rootId)).toEqual(["/b"]);
    t.paneManager.setActivePane(0);
    flush();
    expect(t.state.documentRootName()).toBe("a");
    expect(t.state.sentContextItems().map((item) => item.rootId)).toEqual(["/a"]);
  });

  it("the search index reads the saved file from the folder of the document", async () => {
    const t = await documentOfAWithBSelected(notes);
    expect(savedFileIndexTarget(t.pane, t.rootPaths())).toEqual({ root: "/a", path: "notes.md" });
  });

  it("the search index skips a scratch, a picture and a pane with no file", async () => {
    const t = app();
    await openRoot(t, "/a");
    const pane = t.paneManager.activePane();
    expect(savedFileIndexTarget(pane, t.rootPaths())).toBeNull();
    await open(t, photo, "/a");
    expect(pane.selectedFile()?.path).toBe("photo.png");
    expect(savedFileIndexTarget(pane, t.rootPaths())).toBeNull();
    pane.tabs.openTab({ kind: "file", name: "one.md", path: scratchPath("one.md") }, SCRATCH_ROOT_ID);
    pane.setSelectedFile({ kind: "file", name: "one.md", path: scratchPath("one.md") });
    flush();
    expect(savedFileIndexTarget(pane, t.rootPaths())).toBeNull();
  });

  it("the MCP server answers with the document of A", async () => {
    const t = await documentOfAWithBSelected(notes);
    const live = captureMcpState(t.paneManager, t.rootPaths(), document, "active_document");
    expect(live.active_document.document).toMatchObject({ filePath: "/a/notes.md", text: "text of A" });
  });

  it("the watcher follows the file of A when its pane takes the focus", async () => {
    const t = await documentOfAWithBSelected(notes);
    t.paneManager.splitFromActive();
    flush();
    await settle();
    const target = vi.spyOn(t.watcher, "setTarget");
    const stop = vi.spyOn(t.watcher, "stop");
    t.paneManager.setActivePane(0);
    await settle();
    expect(target.mock.calls.map(([params]) => [params.filePath, params.rootPath])).toEqual([["/a/notes.md", "/a"]]);
    expect(stop).not.toHaveBeenCalled();
  });
});

describe("what is on screen", () => {
  type Hosts = Partial<Parameters<typeof PaneView>[0]>;
  const mount = (t: App, hosts: Hosts) => render(() => createComponent(PaneView, {
    pane: t.paneManager.activePane(), state: t.state, paneIndex: 0, isActive: true, ...hosts,
  } as Parameters<typeof PaneView>[0]));
  interface Guest extends HTMLElement {
    drawingData?: { elements: { id: string }[] };
    save: (scene: unknown) => Promise<unknown>;
  }

  it("an Excalidraw frame stays the same, in the same file, while folders open, close and refresh", async () => {
    const t = app();
    await openRoot(t, "/a");
    await open(t, sketch, "/a");
    const asked: string[][] = [];
    const { container } = mount(t, {
      renderExcalidraw: (entry, rootId) => {
        asked.push([rootId, entry.path]);
        const path = createMemo(() => t.rootPaths().has(rootId) ? `${t.rootPaths().get(rootId)}/${entry.path}` : null);
        return createComponent(Show, {
          get when() { return path(); },
          children: createComponent(ExcalidrawFrame, { get filePath() { return path() ?? ""; } }),
        } as never);
      },
    });
    await settle();
    const guest = () => container.querySelector("z-frame") as unknown as Guest;
    const first = guest();
    expect(first.drawingData!.elements[0]!.id).toBe("from-A");
    expect(asked).toEqual([["/a", "sketch.excalidraw"]]);

    const same = (readsOfA = 1) => {
      expect(guest()).toBe(first);
      expect(first.drawingData!.elements[0]!.id).toBe("from-A");
      expect(asked).toEqual([["/a", "sketch.excalidraw"]]);
      expect([reads("/a/sketch.excalidraw"), reads("/b/sketch.excalidraw")]).toEqual([readsOfA, 0]);
    };
    await openRoot(t, "/b");
    same();
    // A tab update that has nothing to do with the folder of the document.
    t.paneManager.activePane().tabs.openTab(notes, "/b", { background: true });
    await t.folder.refreshAllRoots();
    await settle();
    same();
    await first.save({ elements: [{ id: "drawn" }], appState: {}, files: {} });
    await settle(200);
    expect([disk.get("/a/sketch.excalidraw")!.includes("drawn"), disk.get("/b/sketch.excalidraw")]).toEqual([true, scene("from-B")]);
    expect(await t.folder.requestCloseRoot("/b")).toBe(true);
    await settle();
    // The write read the file first, to compare it (MRK-198).
    same(2);
  });

  it("an image and an HTML page are read from the folder of the document", async () => {
    const t = await documentOfAWithBSelected(photo);
    const src = vi.fn((rootId: string, path: string) => `asset://${rootId}/${path}`);
    const blob = vi.fn(() => null);
    const register = vi.fn(async (_root: string, path: string) => ({ token: "t", entryRel: path, ownRoot: false }));
    const { container } = mount(t, {
      resolveFileSrc: src,
      resolveFileBlob: blob,
      htmlPreviewHost: { docOrigin: () => "markdraw-preview://t", register, setOverlay: async () => {}, clearOverlay: async () => {} },
    });
    await settle();
    expect(container.querySelector("img")?.getAttribute("src")).toBe("asset:///a/photo.png");
    await open(t, page, "/a");
    await openRoot(t, "/b");
    await settle();
    expect(register.mock.calls).toEqual([["/a", "page.html"]]);
    expect([...new Set([...src.mock.calls, ...blob.mock.calls].map(([rootId]) => rootId as string))]).toEqual(["/a"]);
  });

  it("an anchor of the HTML page of A stays on it when B opens", async () => {
    const t = app();
    await openRoot(t, "/a");
    await open(t, page, "/a");
    mount(t, {
      htmlPreviewHost: { docOrigin: () => "markdraw-preview://t", register: async () => null, setOverlay: async () => {}, clearOverlay: async () => {} },
    });
    await settle();
    const { paneId } = t.paneManager.activePane();
    t.state.setPendingHtmlNavigation(paneId, { rootId: "/a", path: "page.html", fragment: "part" });
    flush();
    t.state.consumePendingHtmlNavigation(paneId, { rootId: "/a", path: "page.html", fragment: "part" });
    flush();
    await openRoot(t, "/b");
    expect(t.state.appliedHtmlNavigation()[paneId]).toEqual({ rootId: "/a", path: "page.html", fragment: "part" });
  });
});
