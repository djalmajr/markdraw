// DJA-41 — pin per-doc target before await across folder handlers.
//
// Round 4 Lesson 6 (wiki/testing/strategies.md) established that
// any handler doing `await something(); state.setX(...)` for
// per-document fields is racey: the AppState proxy resolves
// `paneManager.activePane()` at write time, so if the user flips
// panes between the await and the set, the write lands on the wrong
// pane. Lesson 5 fixed `file-loader.ts`; this suite audits +
// regression-locks the same fix on `folder.ts` handlers.

import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { createRoot, flush } from "solid-js";
import { installLocalStorageMock } from "@markdraw/core/test-utils.ts";
import { createPaneManager } from "@markdraw/ui/composables/create-pane-manager.ts";
import type { AppState } from "@markdraw/ui/composables/create-app-state.ts";

installLocalStorageMock();

// `folder.ts` imports `./fs.ts` (which talks to Tauri commands) and
// the Tauri clipboard plugin — neither is available in bun. We stub
// them with controllable promises so the tests can park the await
// and flip panes between request and response.
let restoreMcpInvoke: (() => void) | undefined;
let mcpRootsCalls: Array<Array<{ path: string; name: string }>> = [];

let resolveWrite: (() => void) | undefined;
let resolveRename: (() => void) | undefined;
let resolveTrash: (() => void) | undefined;
let resolveReadTree: ((entries: unknown[]) => void) | undefined;
let rejectReadTree: ((error: unknown) => void) | undefined;
// Per-path override of the parked `readTree`: lets a test hold, fail or answer
// each root separately (restore reads several roots, some twice).
let readTreeFor: ((path: string) => Promise<unknown[]> | undefined) | undefined;
let readTreeCalls: Array<{ path: string; opened: readonly string[] }> = [];
let readChangesFor: ((path: string) => Promise<unknown> | undefined) | undefined;
let readChangesCalls: Array<{ path: string; opened: readonly string[]; changed: string[] }> = [];
// What a read of the root path itself answers (`readFileContent(root)`): a
// directory that exists fails with "is a directory", one that is gone with
// not-found. Only the second confirms an absence.
let goneRoots = new Set<string>();
// When set, answers every `readFileContent` (the real loader reads documents).
let readFileFor: ((path: string) => Promise<string>) | undefined;
let rootQueries: string[] = [];
let writeFileCalls: Array<{ path: string; content: string }> = [];
let renameFileCalls: Array<{ root: string; from: string; to: string }> = [];
let trashCalls: Array<{ root: string; rel: string }> = [];
let copyCalls: Array<{ srcRoot: string; from: string; dstRoot: string; to: string }> = [];
let moveAcrossCalls: Array<{ srcRoot: string; srcRel: string; dstRoot: string; dstRel: string }> = [];
// MRK-108: when set, every `writeFile` rejects instead of parking — the
// "Save and close" write-failure path (a root whose tab cannot be saved
// stays open). Reset in the MRK-108 suite's own beforeEach.
let failWrite = false;
// MRK-108 fix round: when set, every `writeFile` goes through this hook so a
// test controls each write's fate (park it in a deferred, settle it later,
// fail one and not the others). Reset before every test.
let writeHook: ((path: string, content: string) => Promise<void>) | undefined;

mock.module("./fs.ts", () => ({
  writeFile: (path: string, content: string) => {
    writeFileCalls.push({ path, content });
    if (writeHook) return writeHook(path, content);
    if (failWrite) return Promise.reject(new Error("disk full"));
    return new Promise<void>((resolve) => {
      resolveWrite = () => resolve();
    });
  },
  renameFile: (root: string, from: string, to: string) => {
    renameFileCalls.push({ root, from, to });
    return new Promise<void>((resolve) => {
      resolveRename = () => resolve();
    });
  },
  trashPath: (root: string, rel: string) => {
    trashCalls.push({ root, rel });
    return new Promise<void>((resolve) => {
      resolveTrash = () => resolve();
    });
  },
  readTree: (path: string, _hidden = false, _respect = false, opened: readonly string[] = []) => {
    readTreeCalls.push({ path, opened: [...opened] });
    return readTreeFor?.(path) ?? new Promise<unknown[]>((resolve, reject) => {
      resolveReadTree = (entries) => resolve(entries);
      rejectReadTree = (error) => reject(error);
    });
  },
  readTreeChanges: (path: string, _hidden = false, _respect = false, opened: readonly string[] = [], changed: readonly string[] = []) => {
    readChangesCalls.push({ path, opened: [...opened], changed: [...changed] });
    return readChangesFor?.(path) ?? Promise.resolve({ whole: false, folders: [] });
  },
  readFileByPath: async () => null,
  readFilesRelative: async () => new Map<string, string>(),
  readFileContent: async (path: string) => {
    if (readFileFor) return readFileFor(path);
    // A document that no test put on the disk: a save makes it (MRK-198).
    if (/\.\w+$/.test(path)) throw "No such file or directory (os error 2)";
    rootQueries.push(path);
    throw goneRoots.has(path) ? "No such file or directory (os error 2)" : "Is a directory (os error 21)";
  },
  openDirectory: async () => null,
  createFile: async () => {},
  createDir: async () => {},
  copyPath: async (srcRoot: string, from: string, dstRoot: string, to: string) => {
    copyCalls.push({ srcRoot, from, dstRoot, to });
  },
  movePath: async (srcRoot: string, srcRel: string, dstRoot: string, dstRel: string) => {
    moveAcrossCalls.push({ srcRoot, srcRel, dstRoot, dstRel });
  },
}));

mock.module("@tauri-apps/plugin-clipboard-manager", () => ({
  writeText: async () => {},
}));
let revealCalls: string[] = [];
// Same defensive mocks the file-loader.test.ts ships — the
// plugin-clipboard-manager and other Tauri plugins pull in
// `@tauri-apps/api/core` which exports `Resource`. Stubbing core
// + event keeps the import graph happy in bun.
mock.module("@tauri-apps/api/core", () => ({
  // bun shares module mocks across test files: keep every export a module
  // under test may import, or a later file fails to link.
  convertFileSrc: (path: string) => path,
  invoke: async (cmd: string, args?: { paths?: string[] }) => {
    // Reveal goes through the numbered `plugin:opener|reveal_item_in_dir`.
    if (cmd === "plugin:opener|reveal_item_in_dir") revealCalls.push(...(args?.paths ?? []));
  },
  Resource: class {},
  // Channel — see updater-drain.test.ts: plugin-updater statically
  // imports it from this module and the mock must expose it for
  // cross-suite ordering to stay deterministic.
  Channel: class {},
}));
mock.module("@tauri-apps/api/event", () => ({
  listen: async () => () => {},
  // bun shares module mocks across test files: keep every export that
  // `@tauri-apps/api/window` imports (the tray suite loads it).
  once: async () => () => {},
  emit: async () => {},
  emitTo: async () => {},
  TauriEvent: {},
}));
// `plugin-updater` extends Resource from `api/core`; the file-loader
// suite (which runs in the same test process) replaces `api/core`
// with a Resource-less stub. Provide a full stub for plugin-updater
// here so any transitive import resolves cleanly regardless of run
// order.
mock.module("@tauri-apps/plugin-updater", () => ({
  check: async () => null,
  Update: class {},
}));
mock.module("@tauri-apps/plugin-process", () => ({
  relaunch: async () => {},
}));
mock.module("@tauri-apps/plugin-dialog", () => ({
  message: async () => {},
}));

import { createFileLoader } from "./file-loader.ts";
import { createFolder, groupUnsavedRootTabs, pathFrom, type UnsavedRootTab } from "./folder.ts";
import { createSaveFailures, folderOpenFailureText, isRefusedFolder, NO_ANSWER, type SaveFailures } from "./save-failure.ts";
import * as m from "@markdraw/i18n";
import { createTabActions } from "./tab-actions.ts";
import { drawingFiles } from "../components/drawing-files.ts";
import type { FSEntry } from "@markdraw/core/types.ts";
import * as tauriIpc from "./chaos-invoke.ts";
import * as tauriCore from "@tauri-apps/api/core";

/** What the folder told the state that moved on the disk. */
let fileMoves: [string, string][] = [];

function makeState(paneManager: ReturnType<typeof createPaneManager>): AppState {
  // The proxies read `paneManager.activePane()` on each access. Real
  // AppState builds the same shape; tests only need the slots
  // `folder.ts` actually touches.
  return {
    paneManager,
    withoutNavHistory: (run: () => unknown) => run(),
    get selectedRootId() { return paneManager.activePane().selectedRootId; },
    get setSelectedRootId() { return paneManager.activePane().setSelectedRootId; },
    get selectedFile() { return paneManager.activePane().selectedFile; },
    get setSelectedFile() { return paneManager.activePane().setSelectedFile; },
    get setHtml() { return paneManager.activePane().setHtml; },
    get setFrontmatter() { return paneManager.activePane().setFrontmatter; },
    get setEditorContent() { return paneManager.activePane().setEditorContent; },
    get savedContent() { return paneManager.activePane().savedContent; },
    get setSavedContent() { return paneManager.activePane().setSavedContent; },
    get editorContent() { return paneManager.activePane().editorContent; },
    get setLoading() { return paneManager.activePane().setLoading; },
    setSidebarVisible: () => {},
    setShowAllDirs: () => {},
    setShowAllFiles: () => {},
    showHiddenEntries: () => false,
    respectGitignore: () => true,
    pushRecentFolder: () => {},
    noteFileMoved: (from: string, to: string) => { fileMoves.push([from, to]); },
    handleRecentFilesMoved: () => {},
    handleRecentFilesTrashed: () => {},
    addRoot: () => {},
    removeRoot: () => {},
    updateRootEntries: () => {},
    findEntryByPath: () => null,
  } as unknown as AppState;
}

const watcher = {
  setTarget: () => {},
  start: async () => {},
  stop: async () => {},
  destroy: async () => {},
} as never;

function setupTwoPanes() {
  const paneManager = createPaneManager();
  paneManager.splitFromActive();
  paneManager.setActivePane(0);
  flush();
  return paneManager;
}

beforeEach(() => {
  fileMoves = [];
  mcpRootsCalls = [];
  resolveWrite = undefined;
  resolveRename = undefined;
  resolveTrash = undefined;
  resolveReadTree = undefined;
  rejectReadTree = undefined;
  readTreeFor = undefined;
  readTreeCalls = [];
  readChangesFor = undefined;
  readChangesCalls = [];
  readFileFor = undefined;
  goneRoots = new Set();
  rootQueries = [];
  writeFileCalls = [];
  renameFileCalls = [];
  trashCalls = [];
  copyCalls = [];
  moveAcrossCalls = [];
  writeHook = undefined;
  localStorage.clear();
});

afterEach(() => {
  restoreMcpInvoke?.();
  restoreMcpInvoke = undefined;
  localStorage.clear();
});

/** A save reads the disk before it writes (MRK-198): its write starts a few turns
 *  after the call. */
async function writeStarts(count = 1) {
  for (let i = 0; i < 20 && writeFileCalls.length < count; i += 1) { await Promise.resolve(); flush(); }
  expect(writeFileCalls).toHaveLength(count);
}

describe("createFolder.handleEditorSave — pin per-doc target before await (DJA-41)", () => {
  it("writes savedContent to the pane that originated the save, NOT the pane active when writeFile resolves", async () => {
    // Mutation captured: reverting `targetPane.setSavedContent(content)`
    // back to `state.setSavedContent(content)` would surface here —
    // pane 1 would receive the dirty mark clear while pane 0 stays
    // dirty even after persisting.
    const paneManager = setupTwoPanes();
    const pane0 = paneManager.panes()[0]!;
    const pane1 = paneManager.panes()[1]!;
    pane0.tabs.openTab({ name: "a.md", path: "a.md", kind: "file" }, "root1");
    pane0.setSelectedRootId("root1");
    pane0.setSelectedFile({ name: "a.md", path: "a.md", kind: "file" });
    pane0.setEditorContent("v2");
    pane0.setSavedContent("v1");
    pane1.tabs.openTab({ name: "b.md", path: "b.md", kind: "file" }, "root1");
    pane1.setSelectedRootId("root1");
    pane1.setSelectedFile({ name: "b.md", path: "b.md", kind: "file" });
    pane1.setEditorContent("OTHER");
    pane1.setSavedContent("OTHER");

    const state = makeState(paneManager);
    const folder = createFolder({
      rootPaths: () => new Map([["root1", "/work/root1"]]),
      setRootPaths: () => {},
      state,
      watcher,
    });
    flush();
    const savePromise = folder.handleEditorSave();
    // Flip to pane 1 BEFORE the write resolves.
    paneManager.setActivePane(1);
    await writeStarts();
    resolveWrite!();
    await savePromise;
    flush();

    expect(writeFileCalls).toEqual([{ path: "/work/root1/a.md", content: "v2" }]);
    flush();
    expect(pane0.savedContent()).toBe("v2"); // dirty mark cleared on the right pane
    flush();
    expect(pane1.savedContent()).toBe("OTHER"); // and NOT on the wrong pane
  });

  it("saves to the active tab's own root even after the selected root moved to another folder", async () => {
    // Opening a folder selects it while the open tab stays where it was: the
    // save must follow the tab (root + path), never the selected root.
    // Mutation: building the path from `selectedRootId()` again writes the
    // tab's file inside `/work/second`.
    const paneManager = createPaneManager();
    const pane = paneManager.activePane();
    const entry = { name: "a.md", path: "a.md", kind: "file" } as const;
    pane.tabs.openTab(entry, "first");
    pane.setSelectedFile(entry);
    pane.setSelectedRootId("second");
    pane.setEditorContent("edited");
    pane.setSavedContent("saved");
    const folder = createFolder({
      rootPaths: () => new Map([["first", "/work/first"], ["second", "/work/second"]]),
      setRootPaths: () => {},
      state: makeState(paneManager),
      watcher,
    });

    flush();
    const saving = folder.handleEditorSave();
    await writeStarts();
    resolveWrite!();
    await saving;
    flush();

    expect(writeFileCalls).toEqual([{ path: "/work/first/a.md", content: "edited" }]);
    flush();
    expect(pane.savedContent()).toBe("edited");
  });

  it("writes nothing when the pane's file is not the active tab's file", async () => {
    const paneManager = createPaneManager();
    const pane = paneManager.activePane();
    pane.tabs.openTab({ name: "a.md", path: "a.md", kind: "file" }, "first");
    pane.setSelectedFile({ name: "renamed.md", path: "renamed.md", kind: "file" });
    pane.setSelectedRootId("first");
    pane.setEditorContent("edited");
    const folder = createFolder({
      rootPaths: () => new Map([["first", "/work/first"]]),
      setRootPaths: () => {},
      state: makeState(paneManager),
      watcher,
    });
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});

    flush();
    await folder.handleEditorSave();
    warnSpy.mockRestore();

    expect(writeFileCalls).toEqual([]);
  });

  it("noop when no file is selected — does not call writeFile", async () => {
    const paneManager = createPaneManager();
    const state = makeState(paneManager);
    const folder = createFolder({
      rootPaths: () => new Map([["root1", "/work/root1"]]),
      setRootPaths: () => {},
      state,
      watcher,
    });
    flush();
    await folder.handleEditorSave();
    expect(writeFileCalls).toEqual([]);
  });
});

describe("createFolder.refreshRoot — pin per-doc target before await (DJA-41)", () => {
  it("clears the originating pane's selection when the open file vanished, NOT the pane active when readTree resolves", async () => {
    // Mutation captured: replacing `targetPane.setSelectedFile(null)`
    // with `state.setSelectedFile(null)` would clear pane 1 here
    // (because the assertion below flips active to pane 1 mid-await)
    // while leaving the deleted file's pane still pointing at the
    // ghost entry.
    const paneManager = setupTwoPanes();
    const pane0 = paneManager.panes()[0]!;
    const pane1 = paneManager.panes()[1]!;
    pane0.setSelectedRootId("root1");
    pane0.setSelectedFile({ name: "gone.md", path: "gone.md", kind: "file" });
    pane0.setHtml("<p>gone</p>");
    pane1.setHtml("<p>kept</p>");
    pane1.setSelectedRootId("root1");
    pane1.setSelectedFile({ name: "kept.md", path: "kept.md", kind: "file" });

    const state = makeState(paneManager);
    const folder = createFolder({
      rootPaths: () => new Map([["root1", "/work/root1"]]),
      setRootPaths: () => {},
      state,
      watcher,
    });
    flush();
    const refreshPromise = folder.refreshRoot("root1");
    // Flip BEFORE readTree resolves.
    paneManager.setActivePane(1);
    // The disk says that the file is gone.
    const spy = spyOn(tauriIpc, "invoke").mockImplementation((async () => ({ exists: false, folder: false, looked: true })) as never);
    resolveReadTree!([{ name: "kept.md", path: "kept.md", kind: "file" }]);
    await refreshPromise;
    spy.mockRestore();

    flush();
    expect(pane0.selectedFile()).toBeNull(); // gone — cleared on origin pane
    // Its text is in no file and was not typed here: nothing of it stays.
    expect([pane0.html(), pane1.html()]).toEqual(["", "<p>kept</p>"]);
    flush();
    expect(pane1.selectedFile()?.path).toBe("kept.md"); // intact
  });

  it("under an unread folder, a file the disk has stays on the screen", async () => {
    const paneManager = setupTwoPanes();
    const pane0 = paneManager.panes()[0]!;
    pane0.setSelectedRootId("root1");
    pane0.setSelectedFile({ name: "inside.md", path: "huge/inside.md", kind: "file" });
    const state = makeState(paneManager);
    const folder = createFolder({
      rootPaths: () => new Map([["root1", "/work/root1"]]),
      setRootPaths: () => {},
      state,
      watcher,
    });
    flush();
    const refreshPromise = folder.refreshRoot("root1");
    const spy = spyOn(tauriIpc, "invoke").mockImplementation((async () => ({ exists: true, folder: false, looked: true })) as never);
    // The tree did not read `huge`: the file is not in it.
    resolveReadTree!([{ name: "huge", path: "huge", kind: "directory", unread: true }]);
    await refreshPromise;
    spy.mockRestore();
    flush();
    expect(pane0.selectedFile()?.path).toBe("huge/inside.md");
  });

  it("under an unread folder, a file the disk says is gone leaves the screen", async () => {
    const paneManager = setupTwoPanes();
    const pane0 = paneManager.panes()[0]!;
    pane0.setSelectedRootId("root1");
    pane0.setSelectedFile({ name: "inside.md", path: "huge/inside.md", kind: "file" });
    const state = makeState(paneManager);
    const folder = createFolder({
      rootPaths: () => new Map([["root1", "/work/root1"]]),
      setRootPaths: () => {},
      state,
      watcher,
    });
    flush();
    const refreshPromise = folder.refreshRoot("root1");
    const spy = spyOn(tauriIpc, "invoke").mockImplementation((async () => ({ exists: false, folder: false, looked: true })) as never);
    resolveReadTree!([{ name: "huge", path: "huge", kind: "directory", unread: true }]);
    await refreshPromise;
    spy.mockRestore();
    flush();
    expect(pane0.selectedFile()).toBeNull();
  });
});

describe("createFolder.handleMove", () => {
  const turns = async () => {
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  };

  it("moves an entry by renaming it into the target directory, then refreshes", async () => {
    const paneManager = createPaneManager();
    const state = makeState(paneManager);
    const folder = createFolder({
      rootPaths: () => new Map([["root1", "/work/root1"]]),
      setRootPaths: () => {},
      state,
      watcher,
    });

    const movePromise = folder.handleMove(
      { name: "a.md", path: "a.md", kind: "file" },
      "sub",
      "root1",
    );
    await turns();
    resolveRename!();
    await turns();
    resolveReadTree!([]);
    await movePromise;

    expect(renameFileCalls).toEqual([{ root: "/work/root1", from: "a.md", to: "sub/a.md" }]);
  });

  it("rewrites the open file's path when the moved file is the selection", async () => {
    const paneManager = createPaneManager();
    const pane = paneManager.activePane();
    pane.setSelectedRootId("root1");
    pane.setSelectedFile({ name: "a.md", path: "a.md", kind: "file" });
    const state = makeState(paneManager);
    const folder = createFolder({
      rootPaths: () => new Map([["root1", "/work/root1"]]),
      setRootPaths: () => {},
      state,
      watcher,
    });

    const movePromise = folder.handleMove(
      { name: "a.md", path: "a.md", kind: "file" },
      "sub",
      "root1",
    );
    await turns();
    resolveRename!();
    await turns();
    resolveReadTree!([{
      kind: "directory",
      name: "sub",
      path: "sub",
      children: [{ kind: "file", name: "a.md", path: "sub/a.md" }],
    }]);
    await movePromise;

    flush();
    expect(pane.selectedFile()?.path).toBe("sub/a.md");
  });

  it("is a no-op when the target dir already holds the entry (no rename)", async () => {
    const paneManager = createPaneManager();
    const state = makeState(paneManager);
    const folder = createFolder({
      rootPaths: () => new Map([["root1", "/work/root1"]]),
      setRootPaths: () => {},
      state,
      watcher,
    });

    // a.md already lives at root → moving into "" yields the same path.
    await folder.handleMove({ name: "a.md", path: "a.md", kind: "file" }, "", "root1");
    expect(renameFileCalls).toEqual([]);
  });

  it("uses move_path (not rename) when moving across workspace roots", async () => {
    const paneManager = createPaneManager();
    const state = makeState(paneManager);
    const folder = createFolder({
      rootPaths: () => new Map([["root1", "/work/root1"], ["root2", "/work/root2"]]),
      setRootPaths: () => {},
      state,
      watcher,
    });

    const flush = async () => {
      for (let i = 0; i < 20; i++) await Promise.resolve();
    };
    const p = folder.handleMove({ name: "a.md", path: "a.md", kind: "file" }, "sub", "root1", "root2");
    await flush();
    resolveReadTree?.([]); // refreshRoot(root1)
    await flush();
    resolveReadTree?.([]); // refreshRoot(root2)
    await p;

    expect(moveAcrossCalls).toEqual([
      { srcRoot: "/work/root1", srcRel: "a.md", dstRoot: "/work/root2", dstRel: "sub/a.md" },
    ]);
    expect(renameFileCalls).toEqual([]); // not a within-root rename
  });

  it("refuses to move a folder into its own subtree", async () => {
    const paneManager = createPaneManager();
    const state = makeState(paneManager);
    const folder = createFolder({
      rootPaths: () => new Map([["root1", "/work/root1"]]),
      setRootPaths: () => {},
      state,
      watcher,
    });

    await expect(
      folder.handleMove({ name: "docs", path: "docs", kind: "directory" }, "docs/inner", "root1"),
    ).rejects.toThrow(/into itself/);
    expect(renameFileCalls).toEqual([]);
  });
});

// MRK-287: a chat message follows its document, also one that no tab shows.
describe("a file or folder that is not open tells the state its new place", () => {
  const setup = () =>
    createFolder({
      rootPaths: () => new Map([["/w/a", "/w/a"], ["/w/b", "/w/b"]]),
      setRootPaths: () => {},
      state: makeState(createPaneManager()),
      watcher,
    });
  const turns = async () => {
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  };

  it("a rename, once and only after the disk has it", async () => {
    const done = setup().handleRename({ name: "doc.md", path: "sub/doc.md", kind: "file" }, "/w/a", "new.md");
    await turns();
    expect(fileMoves).toEqual([]);
    resolveRename!();
    await turns();
    expect(fileMoves).toEqual([["/w/a/sub/doc.md", "/w/a/sub/new.md"]]);
    resolveReadTree!([]);
    await done;
    flush();
    expect(fileMoves).toHaveLength(1);
  });

  it("a folder moved to another open folder", async () => {
    const done = setup().handleMove({ name: "docs", path: "docs", kind: "directory" }, "sub", "/w/a", "/w/b");
    await turns();
    resolveReadTree?.([]);
    await turns();
    resolveReadTree?.([]);
    await done;
    flush();
    expect(fileMoves).toEqual([["/w/a/docs", "/w/b/sub/docs"]]);
  });
});

// MRK-352: two open folders can have one file, one inside the other or through a
// link of the disk.
describe("one file in more than one open folder", () => {
  /** Holds the answer about where a folder really is. */
  let hold: ((path: string) => Promise<void> | undefined) | undefined;
  /** The drawings that were written. */
  let writes: string[];
  /** The folders opened by the app itself. `links` are links of the disk. */
  async function opened(paths: string[], links: Record<string, string> = {}) {
    hold = undefined;
    writes = [];
    const spy = spyOn(tauriIpc, "invoke").mockImplementation(async (command, args) => {
      if (command !== "reply_link_destination") return undefined as never;
      const path = (args as { links: string[] }).links[0]!;
      await hold?.(path);
      return { path: links[path] ?? path, exists: true, folder: true, looked: true } as never;
    });
    const drawings = spyOn(tauriCore, "invoke").mockImplementation((async (command: string, args: { path: string }) => {
      if (command === "write_file") writes.push(args.path);
      return '{"type":"excalidraw","elements":[]}';
    }) as never);
    restoreMcpInvoke = () => { spy.mockRestore(); drawings.mockRestore(); };
    readTreeFor = async () => [];
    let roots = new Map<string, string>();
    const paneManager = createPaneManager();
    const state = makeState(paneManager);
    const trees: string[] = [];
    state.updateRootEntries = (rootId) => { trees.push(rootId); };
    /** The history, with an entry in each folder. The entries carry the pane of
     *  the document they point at, as in the real stack (MRK-202). */
    let history: { path: string; rootId: string; paneId: string }[] = [];
    state.moveNavHistory = (placeAfter) => {
      history = history.map((entry) => {
        const place = placeAfter(entry);
        return place ? { ...entry, ...place } : entry;
      });
    };
    const tabs: string[] = [];
    const folder = createFolder({
      rootPaths: () => roots,
      setRootPaths: ((next: Map<string, string>) => (roots = next)) as never,
      state,
      watcher,
      onFileRenamed: (_pane, rootId, path, entry, newRootId) => { tabs.push(`${rootId}: ${path} > ${newRootId}: ${entry.path}`); },
    });
    for (const path of paths) await folder.openFolderPath(path);
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    const file = (path: string): FSEntry => ({ kind: "file", name: path.split("/").pop()!, path });
    /** The disk is asked where the folders are before. */
    const renameStarts = async (before: number) => {
      for (let i = 0; i < 200 && renameFileCalls.length === before; i += 1) await Promise.resolve();
      expect(renameFileCalls).toHaveLength(before + 1);
    };
    return {
      folder, paneManager, tabs, trees,
      history: () => history.map(({ path, rootId }) => `${rootId}: ${path}`),
      show(rootId: string, path: string) {
        paneManager.activePane().tabs.openTab(file(path), rootId);
        flush();
        history.push({ path, rootId, paneId: paneManager.activePane().paneId });
      },
      async rename(rootId: string, path: string, name: string) {
        const before = renameFileCalls.length;
        const done = folder.handleRename(file(path), rootId, name);
        await renameStarts(before);
        resolveRename!();
        await done;
        flush();
      },
      async move(rootId: string, path: string, target: string, targetRoot: string) {
        const before = renameFileCalls.length;
        const done = folder.handleMove(file(path), target, rootId, targetRoot);
        if (rootId === targetRoot) await renameStarts(before);
        if (rootId === targetRoot) resolveRename!();
        await done;
        flush();
      },
    };
  }

  describe("a change on the disk is of the trees that have the file, and only of those", () => {
    it.each<[string, string[], string, string[]]>([
      ["names with the same start", ["/w/notas", "/w/notas-2"], "/w/notas-2/a.md", ["/w/notas-2"]],
      ["the shorter name", ["/w/notas", "/w/notas-2"], "/w/notas/a.md", ["/w/notas"]],
      ["one folder inside the other", ["/w", "/w/sub"], "/w/sub/a.md", ["/w", "/w/sub"]],
      ["beside the inner one", ["/w", "/w/sub"], "/w/a.md", ["/w"]],
      ["three, one in the other", ["/w/sub/deep", "/w", "/w/sub"], "/w/sub/a.md", ["/w", "/w/sub"]],
      ["the folder itself", ["/w", "/w/sub"], "/w/sub", ["/w", "/w/sub"]],
      ["a folder above an open one", ["/w", "/w/sub/deep"], "/w/sub", ["/w", "/w/sub/deep"]],
      ["the root of the disk", ["/", "/w"], "/w/a.md", ["/", "/w"]],
      ["a drive and a folder of it", ["D:/", "D:/sub"], "D:/sub/a.md", ["D:/", "D:/sub"]],
      ["another drive", ["C:/", "D:/"], "D:/a.md", ["D:/"]],
      ["a drive with other letters", ["d:/Notes", "D:/notes/sub"], "D:/Notes/Sub/a.md", ["d:/Notes", "D:/notes/sub"]],
      ["other letters where they count", ["/w/Notes", "/w/notes"], "/w/notes/a.md", ["/w/notes"]],
      ["a share", ["//server/notes", "//server/notes-2", "//server/notes/sub"], "//server/notes/sub/a.md", ["//server/notes", "//server/notes/sub"]],
      ["no open folder", ["/w/a"], "/x/a.md", []],
    ])("%s", async (_, folders, changed, expected) => {
      const { folder } = await opened(folders);
      expect(folder.rootsWith([changed])).toEqual(expected);
      // Many files of one event, each folder once.
      expect(folder.rootsWith([changed, `${changed}.2`, changed])).toEqual(expected);
    });

    it.each([["the link", "/links/notes/a.md"], ["the folder", "/w/notes/a.md"]])("a folder open by a link of the disk too, told by the name of %s", async (_, changed) => {
      const { folder } = await opened(["/w/notes", "/links/notes", "/links"], { "/links/notes": "/w/notes" });
      const expected = changed.startsWith("/links") ? ["/w/notes", "/links/notes", "/links"] : ["/w/notes", "/links/notes"];
      expect(folder.rootsWith([changed])).toEqual(expected);
    });

    it("the place of each path in the open folders, and the folder whole when a link hides it", async () => {
      const { folder } = await opened(["/w", "/w/sub", "/link"], { "/link": "/w/sub" });
      const places = (paths: string[]) => Object.fromEntries(folder.placesOf(paths)!);
      expect(places(["/w/a.md"])).toEqual({ "/w": { files: ["a.md"], whole: false } });
      expect(places(["/w/a.md", "/w/sub/b.md"])).toEqual({
        "/w": { files: ["a.md", "sub/b.md"], whole: false },
        "/w/sub": { files: ["b.md"], whole: false },
        "/link": { files: [], whole: true },
      });
      expect(places(["/link/c.md", "/w/sub/b.md"])["/link"]).toEqual({ files: ["c.md"], whole: true });
      expect(places(["/w/sub"])["/w/sub"]).toEqual({ files: [], whole: true });
      expect(places(["/elsewhere/a.md"])).toEqual({});
      expect(folder.placesOf(Array.from({ length: 101 }, (_, i) => `/w/${i}.md`))).toBeUndefined();
    });

    // What `names` says of a file, each folder must be asked about: one that is not in
    // the answer keeps the old text for good.
    it.each<[string, string[], Record<string, string>, string, string[]]>([
      ["the folder that a link inside leads to", ["/w", "/w/link", "/real"], { "/w/link": "/real" }, "/real/a.md", ["/w", "/w/link", "/real"]],
      ["the same, by the name in the link", ["/w", "/w/link", "/real"], { "/w/link": "/real" }, "/w/link/a.md", ["/w", "/w/link", "/real"]],
      ["a folder above where the link leads", ["/w", "/w/link"], { "/w/link": "/disk/real" }, "/disk", ["/w", "/w/link"]],
      ["two folders above the link", ["/w", "/w/sub", "/w/sub/link"], { "/w/sub/link": "/real" }, "/real/a.md", ["/w", "/w/sub", "/w/sub/link"]],
      ["another link to the same folder", ["/w", "/w/link", "/other"], { "/w/link": "/real", "/other": "/real" }, "/other/a.md", ["/w", "/w/link", "/other"]],
      ["Windows, with other letters", ["D:/w", "D:/w/link"], { "D:/w/link": "E:\\Real" }, "e:/real/a.md", ["D:/w", "D:/w/link"]],
      ["beside where the link leads", ["/w", "/w/link"], { "/w/link": "/real" }, "/real-2/a.md", []],
    ])("no open folder is left out: %s", async (_, folders, links, changed, expected) => {
      const { folder } = await opened(folders, links);
      const places = folder.placesOf([changed])!;
      expect([...places.keys()].toSorted()).toEqual(expected.toSorted());
      const { names } = folder.changedIn([changed]);
      for (const root of folders) {
        for (const path of ["a.md", "link/a.md", "sub/link/a.md"]) {
          if (names({ path, rootId: root })) expect(places.has(root), `${root} has ${path}`).toBe(true);
        }
      }
    });

    it("a folder opened by a link inside another open one is told by the innermost name", async () => {
      const { folder } = await opened(["/w", "/w/link", "/real"], { "/w/link": "/real" });
      expect(folder.rootsWith(["/w/link/a.md"])).toEqual(["/w", "/w/link", "/real"]);
      expect(folder.rootsWith(["/real/a.md"])).toEqual(["/w/link", "/real"]);
    });

    it("an event with thousands of files does not hold the screen", async () => {
      const folders = Array.from({ length: 10 }, (_, i) => `/home/person/work/folder-${i}`);
      const { folder } = await opened(folders);
      const paths = Array.from({ length: 10_000 }, (_, i) => `/home/person/work/folder-3/src/part-${i % 100}/file-${i}.md`);
      const times = Array.from({ length: 5 }, () => {
        const start = performance.now();
        expect(folder.rootsWith(paths)).toEqual(["/home/person/work/folder-3"]);
        return performance.now() - start;
      });
      // 40 ms on the computer of the review; the old way took 246.
      expect(Math.min(...times)).toBeLessThan(100);
    });

    it("the real place comes with the slashes of Windows", async () => {
      const { folder } = await opened(["D:/notes", "E:/link"], { "E:/link": "D:\\Notes" });
      expect(folder.rootsWith(["D:/notes/a.md"])).toEqual(["D:/notes", "E:/link"]);
    });
  });

  describe("a tab and an entry of the history follow the file", () => {
    it.each<[string, string, string, string, Record<string, string>?]>([
      ["a folder and one inside it", "/w", "/w/sub", "sub/"],
      ["a drive and a folder of it", "D:/", "D:/sub", "sub/"],
      ["the root of the disk", "/", "/sub", "sub/"],
      ["a drive with other letters", "d:/Notes", "D:/notes/Sub", "Sub/"],
      ["a share and a folder of it", "//server/notes", "//SERVER/notes/sub", "sub/"],
      ["a folder and a link to it", "/w", "/link", "", { "/link": "/w" }],
      ["a folder of Windows and a link to it", "D:/notes", "E:/link", "", { "E:/link": "D:\\Notes" }],
      ["a folder and a link to one inside it", "/w", "/link", "sub/", { "/link": "/w/sub" }],
    ])("%s, renamed by any of them", async (_, outer, inner, between, links) => {
      const renames = [[outer, `${between}a.md`], [inner, "a.md"]] as const;
      for (const [rootId, path] of renames) {
        const app = await opened([outer, inner, "/other"], links);
        app.show(outer, `${between}a.md`);
        app.show(inner, "a.md");
        app.show("/other", "a.md");
        await app.rename(rootId, path, "b.md");
        expect(app.tabs.toSorted(), `renamed by ${rootId}`)
          .toEqual([`${inner}: a.md > ${inner}: b.md`, `${outer}: ${between}a.md > ${outer}: ${between}b.md`].toSorted());
        expect(app.history()).toEqual([`${outer}: ${between}b.md`, `${inner}: b.md`, "/other: a.md"]);
        restoreMcpInvoke?.();
      }
    });

    it("what is kept by the path of the file has the one of each folder", async () => {
      const app = await opened(["D:/", "D:/sub"]);
      await app.rename("D:/", "sub/a.md", "b.md");
      expect(fileMoves).toEqual([["D://sub/a.md", "D://sub/b.md"], ["D:/sub/a.md", "D:/sub/b.md"]]);
    });

    it("and one path is told once", async () => {
      const app = await opened(["/w", "/w/sub"]);
      await app.rename("/w", "sub/a.md", "b.md");
      expect(fileMoves).toEqual([["/w/sub/a.md", "/w/sub/b.md"]]);
    });

    it.each([["/w", "/w/sub"], ["D:/", "D:/sub"]])("moved out of the inner folder (%s)", async (outer, inner) => {
      const app = await opened([outer, inner]);
      app.show(inner, "a.md");
      await app.move(outer, "sub/a.md", "", outer);
      expect(app.tabs).toEqual([`${inner}: a.md > ${outer}: a.md`]);
      expect(app.history()).toEqual([`${outer}: a.md`]);
    });

    it.each([["/w", "/w/sub"], ["D:/", "D:/sub"]])("the inner folder itself gets another name (%s)", async (outer, inner) => {
      const app = await opened([outer, inner]);
      app.show(inner, "deep/a.md");
      await app.rename(outer, "sub", "new");
      expect(app.tabs).toEqual([`${inner}: deep/a.md > ${outer}: new/deep/a.md`]);
      expect(app.history()).toEqual([`${outer}: new/deep/a.md`]);
    });

    it.each<[string, string, Record<string, string>?]>([
      ["/w", "/w/sub/deep"], ["D:/", "D:/sub/deep"], ["/w", "/link", { "/link": "/w/sub/deep" }],
    ])("a folder between the two gets another name (%s, %s)", async (outer, inner, links) => {
      const app = await opened([outer, inner], links);
      app.show(inner, "a.md");
      await app.rename(outer, "sub", "new");
      expect(app.tabs).toEqual([`${inner}: a.md > ${outer}: new/deep/a.md`]);
      expect(app.history()).toEqual([`${outer}: new/deep/a.md`]);
    });

    it("moved by the folder that a link leads to: the tab of the link follows", async () => {
      const links = { "/link": "/w" };
      const app = await opened(["/w", "/link", "/two"], links);
      app.show("/link", "a.md");
      await app.move("/w", "a.md", "sub", "/w");
      expect([app.tabs, app.history()]).toEqual([["/link: a.md > /link: sub/a.md"], ["/link: sub/a.md"]]);
      await app.move("/w", "sub/a.md", "", "/two");
      expect(app.history()).toEqual(["/two: a.md"]);
    });

    it("a link that gets another name takes only what was opened through it", async () => {
      const app = await opened(["/w", "/real", "/w/link"], { "/w/link": "/real" });
      app.show("/real", "a.md");
      app.show("/w/link", "a.md");
      await app.rename("/w", "link", "other");
      expect(app.history()).toEqual(["/real: a.md", "/w: other/a.md"]);
    });

    it("a link opened as a folder inside an open one: the tab of the real folder follows", async () => {
      const app = await opened(["/w", "/w/link", "/real"], { "/w/link": "/real" });
      app.show("/real", "a.md");
      await app.rename("/w/link", "a.md", "b.md");
      expect(app.tabs).toEqual(["/real: a.md > /real: b.md"]);
    });

    it("an entry of a folder with the same start of name stays", async () => {
      const app = await opened(["/w"]);
      app.show("/w", "sub/a.md");
      app.show("/w", "sub2/a.md");
      await app.rename("/w", "sub", "new");
      expect(app.history()).toEqual(["/w: new/a.md", "/w: sub2/a.md"]);
      expect(app.tabs).toEqual(["/w: sub/a.md > /w: new/a.md"]);
    });

    it("what the app wrote by one name is still its own text after a rename by another", async () => {
      const { folder, paneManager, rename, show } = await opened(["D:/", "D:/sub"]);
      show("D:/sub", "a.md");
      const pane = paneManager.activePane();
      const id = pane.tabs.activeTabId()!;
      pane.setSelectedFile({ kind: "file", name: "a.md", path: "a.md" });
      pane.setEditorContent("more");
      pane.setSavedContent("saved");
      flush();
      folder.documentDisk.wrote("D:/sub/a.md", "saved");
      expect(folder.documentDisk.isOurs("D:/sub/a.md", "saved")).toBe(true);
      await rename("D:/", "sub/a.md", "b.md");
      pane.tabs.updateTabFile(id, "b.md", "b.md", "D:/sub");
      pane.setSelectedFile({ kind: "file", name: "b.md", path: "b.md" });
      flush();
      expect(folder.documentDisk.isOurs("D:/sub/b.md", "saved")).toBe(true);
      expect(folder.documentDisk.isOurs("D:/sub/b.md", "of somebody else")).toBe(false);
    });

    it("a tree of the other folder read before the rename says nothing any more", async () => {
      const app = await opened(["/w", "/w/sub"]);
      const old = Promise.withResolvers<unknown[]>();
      readTreeFor = () => old.promise;
      flush();
      const reading = app.folder.refreshRoot("/w/sub");
      readTreeFor = async () => [];
      await app.rename("/w", "sub/a.md", "b.md");
      app.trees.length = 0;
      old.resolve([{ kind: "file", name: "a.md", path: "a.md" }]);
      expect([await reading, app.trees]).toEqual([false, []]);
    });

    it("the inner folder itself gets another name, asked for by the tree: it ends", async () => {
      const app = await opened(["D:/", "D:/sub"]);
      app.show("D:/sub", "a.md");
      const done = app.rename("D:/", "sub", "new");
      expect(await Promise.race([done.then(() => "ended"), new Promise((resolve) => setTimeout(resolve, 1_000, "waits"))])).toBe("ended");
      expect(app.tabs).toEqual(["D:/sub: a.md > D:/: new/a.md"]);
    });

    describe("a link that leads elsewhere later", () => {
      it("closed, asked about by a rename, and opened again: the answer is of now", async () => {
        const links: Record<string, string> = { "/current": "/rel/1" };
        const app = await opened(["/rel/1", "/w", "/current"], links);
        await app.folder.handleCloseRoot("/current");
        await app.rename("/w", "x.md", "y.md");
        links["/current"] = "/rel/2";
        await app.folder.openFolderPath("/current");
        for (let i = 0; i < 20; i += 1) await Promise.resolve();
        expect(app.folder.rootsWith(["/rel/1/a.md"])).toEqual(["/rel/1"]);
      });

      it.each([["closed and opened again", true], ["still open", false]])("the folder was %s: a rename in the old place leaves its tab", async (_, isReopened) => {
        const links: Record<string, string> = { "/current": "/rel/1" };
        const app = await opened(["/rel/1", "/current"], links);
        app.show("/current", "a.md");
        links["/current"] = "/rel/2";
        if (isReopened) {
          await app.folder.handleCloseRoot("/current");
          await app.folder.openFolderPath("/current");
        }
        await app.rename("/rel/1", "a.md", "b.md");
        expect([app.tabs, app.history()]).toEqual([[], ["/current: a.md"]]);
      });

      it("closed and opened again: a change of the old place is not of its tree", async () => {
        const links: Record<string, string> = { "/current": "/rel/1" };
        const app = await opened(["/rel/1", "/current"], links);
        expect(app.folder.rootsWith(["/rel/1/a.md"])).toEqual(["/rel/1", "/current"]);
        links["/current"] = "/rel/2";
        await app.folder.handleCloseRoot("/current");
        const answer = Promise.withResolvers<void>();
        hold = () => answer.promise;
        await app.folder.openFolderPath("/current");
        // The old answer is gone before the new one comes.
        expect(app.folder.rootsWith(["/rel/1/a.md"])).toEqual(["/rel/1"]);
        answer.resolve();
        for (let i = 0; i < 20; i += 1) await Promise.resolve();
        expect(app.folder.rootsWith(["/rel/2/a.md"])).toEqual(["/current"]);
      });

      it("an answer that comes late neither holds the rename nor moves the tab", async () => {
        const app = await opened(["/w", "/link"], { "/link": "/w" });
        app.show("/link", "a.md");
        app.show("/w", "a.md");
        const answer = Promise.withResolvers<void>();
        hold = (path) => (path === "/link" ? answer.promise : undefined);
        const done = app.folder.handleRename({ kind: "file", name: "a.md", path: "a.md" }, "/w", "b.md");
        const start = performance.now();
        while (renameFileCalls.length === 0 && performance.now() - start < 4_000) await new Promise((resolve) => setTimeout(resolve, 20));
        expect(renameFileCalls).toHaveLength(1);
        // It answers while the disk renames the file.
        answer.resolve();
        for (let i = 0; i < 20; i += 1) await Promise.resolve();
        resolveRename!();
        await done;
        flush();
        expect(app.tabs).toEqual(["/w: a.md > /w: b.md"]);
      });
    });

    it.each([["D:/", "D:/sub", "sub/"], ["/w", "/w/sub", "sub/"], ["/w", "/link", ""]])("a drawing shown by %s and %s: a rename by the first waits for the last stroke", async (outer, inner, between) => {
      const app = await opened([outer, inner], { "/link": "/w" });
      app.show(inner, "a.excalidraw");
      app.paneManager.activePane().setSelectedFile({ kind: "file", name: "a.excalidraw", path: "a.excalidraw" });
      app.paneManager.activePane().setSelectedRootId(inner);
      flush();
      const canvas = drawingFiles.open(`${inner}/a.excalidraw`, () => {});
      try {
        await canvas.read();
        const done = app.folder.handleRename({ kind: "file", name: "a.excalidraw", path: `${between}a.excalidraw` }, outer, "b.excalidraw");
        // The page tells the stroke 80 ms after it.
        await new Promise((resolve) => setTimeout(resolve, 80));
        expect(renameFileCalls).toEqual([]);
        canvas.change('{"type":"excalidraw","elements":[{"id":"last"}]}');
        for (let i = 0; i < 50 && renameFileCalls.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
        resolveRename!();
        await done;
        flush();
        for (let i = 0; i < 50 && writes.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
        expect(writes).toEqual([`${inner}/b.excalidraw`]);
      } finally {
        canvas.close();
      }
    });

    it("a folder with the same start of name keeps its own", async () => {
      const app = await opened(["/w/notas", "/w/notas-2"]);
      app.show("/w/notas-2", "a.md");
      await app.rename("/w/notas", "a.md", "b.md");
      expect([app.tabs, app.history()]).toEqual([[], ["/w/notas-2: a.md"]]);
    });
  });

  it.each<[string, string, string | null]>([
    ["/w", "/w/a.md", "a.md"], ["/w", "/w", ""], ["/w", "/w2/a.md", null], ["/w/sub", "/w", null],
    ["/", "//a.md", "a.md"], ["D:/", "D://sub/a.md", "sub/a.md"], ["D:/", "d:/A.md", "A.md"], ["D:/", "D2/a.md", null],
    ["//server/a", "//SERVER/A/İ.md", "İ.md"], ["/W", "/w/a.md", null],
  ])("from %s, %s is %p", (folder, path, expected) => {
    expect(pathFrom(folder, path)).toBe(expected);
  });
});

describe("createFolder.handleCopy", () => {
  it("copies an entry into the target dir, keeping its name when free", async () => {
    const paneManager = createPaneManager();
    const state = makeState(paneManager); // findEntryByPath → null (no collisions)
    const folder = createFolder({
      rootPaths: () => new Map([["root1", "/work/root1"]]),
      setRootPaths: () => {},
      state,
      watcher,
    });

    const p = folder.handleCopy({ name: "a.md", path: "a.md", kind: "file" }, "sub", "root1");
    await Promise.resolve();
    await Promise.resolve();
    resolveReadTree!([]);
    const rel = await p;

    expect(copyCalls).toEqual([{ srcRoot: "/work/root1", from: "a.md", dstRoot: "/work/root1", to: "sub/a.md" }]);
    expect(rel).toBe("sub/a.md");
  });

  it("auto-numbers ' (1)' when copying into the entry's own parent (collision)", async () => {
    const paneManager = createPaneManager();
    const state = makeState(paneManager);
    // a.md already exists at the root; the bare name collides, "a (1).md" is free.
    (state as unknown as { findEntryByPath: (p: string) => unknown }).findEntryByPath = (path: string) =>
      path === "a.md" ? { name: "a.md", path: "a.md", kind: "file" } : null;
    const folder = createFolder({
      rootPaths: () => new Map([["root1", "/work/root1"]]),
      setRootPaths: () => {},
      state,
      watcher,
    });

    const p = folder.handleCopy({ name: "a.md", path: "a.md", kind: "file" }, "", "root1");
    await Promise.resolve();
    await Promise.resolve();
    resolveReadTree!([]);
    const rel = await p;

    expect(copyCalls).toEqual([{ srcRoot: "/work/root1", from: "a.md", dstRoot: "/work/root1", to: "a (1).md" }]);
    expect(rel).toBe("a (1).md");
  });

  it("refuses to copy a folder into its own subtree", async () => {
    const paneManager = createPaneManager();
    const state = makeState(paneManager);
    const folder = createFolder({
      rootPaths: () => new Map([["root1", "/work/root1"]]),
      setRootPaths: () => {},
      state,
      watcher,
    });

    await expect(
      folder.handleCopy({ name: "docs", path: "docs", kind: "directory" }, "docs/inner", "root1"),
    ).rejects.toThrow(/into itself/);
    expect(copyCalls).toEqual([]);
  });
});

describe("handleRevealInFileManager", () => {
  beforeEach(() => {
    revealCalls = [];
  });

  it("reveals the entry's absolute path (root joined with relative path)", async () => {
    // Mutation captured: building the path from `entry.path` alone (or
    // forgetting the root join) would reveal the wrong location — the
    // assertion pins the absolute path the OS file manager receives.
    const paneManager = createPaneManager();
    const state = makeState(paneManager);
    const folder = createFolder({
      rootPaths: () => new Map([["root1", "/work/root1"]]),
      setRootPaths: () => {},
      state,
      watcher,
    });

    await folder.handleRevealInFileManager(
      { name: "diagram.png", path: "assets/diagram.png", kind: "file" },
      "root1",
    );
    expect(revealCalls).toEqual(["/work/root1/assets/diagram.png"]);
  });

  it("reveals the root itself when the entry has an empty path", async () => {
    const paneManager = createPaneManager();
    const state = makeState(paneManager);
    const folder = createFolder({
      rootPaths: () => new Map([["root1", "/work/root1"]]),
      setRootPaths: () => {},
      state,
      watcher,
    });
    await folder.handleRevealInFileManager({ name: "root1", path: "", kind: "directory" }, "root1");
    expect(revealCalls).toEqual(["/work/root1"]);
  });

  it("is a no-op for an unknown root (no reveal call)", async () => {
    const paneManager = createPaneManager();
    const state = makeState(paneManager);
    const folder = createFolder({
      rootPaths: () => new Map([["root1", "/work/root1"]]),
      setRootPaths: () => {},
      state,
      watcher,
    });
    await folder.handleRevealInFileManager({ name: "x.md", path: "x.md", kind: "file" }, "ghost");
    expect(revealCalls).toEqual([]);
  });
});

describe("createFolder MCP workspace labels", () => {
  function setup() {
    const invokeSpy = spyOn(tauriIpc, "invoke").mockImplementation(async (command, args) => {
      if (command === "mcp_set_roots") {
        mcpRootsCalls.push((args as { roots: Array<{ path: string; name: string }> }).roots);
      }
      return undefined as never;
    });
    restoreMcpInvoke = () => invokeSpy.mockRestore();
    let roots = new Map<string, string>();
    const state = makeState(createPaneManager());
    const folder = createFolder({
      rootPaths: () => roots,
      setRootPaths: ((value: Map<string, string> | ((previous: Map<string, string>) => Map<string, string>)) => {
        roots = typeof value === "function" ? value(roots) : value;
        return roots;
      }),
      state,
      watcher,
    });
    return folder;
  }

  for (const path of ["/", "", "///", "\\\\", "/notes/\0"]) {
    it(`sends Root instead of an empty or separator-only label for ${JSON.stringify(path)}`, async () => {
      const folder = setup();
      const opening = folder.openFolderPath(path);
      resolveReadTree?.([]);
      expect(await opening).toBe(true);
      expect(mcpRootsCalls.at(-1)).toEqual([{ path: path.replace(/\\/g, "/"), name: "Root" }]);
    });
  }

  it("keeps duplicate Root labels as separate paths when opening / and a real Root folder", async () => {
    const folder = setup();
    const first = folder.openFolderPath("/");
    resolveReadTree?.([]);
    expect(await first).toBe(true);
    const second = folder.openFolderPath("/notes/Root");
    resolveReadTree?.([]);
    expect(await second).toBe(true);
    expect(mcpRootsCalls.at(-1)).toEqual([
      { path: "/", name: "Root" },
      { path: "/notes/Root", name: "Root" },
    ]);
  });

  it("preserves a normal folder label", async () => {
    const folder = setup();
    const opening = folder.openFolderPath("/notes/Plans");
    resolveReadTree?.([]);
    expect(await opening).toBe(true);
    expect(mcpRootsCalls.at(-1)).toEqual([{ path: "/notes/Plans", name: "Plans" }]);
  });

  it("sends the expansion store's open paths on every read: one truth", async () => {
    // The tree sets the expansion first, then calls the host: the read
    // below must already see the folder. A reload keeps it read.
    let openPaths: string[] = [];
    const state = makeState(createPaneManager());
    const folder = createFolder({
      rootPaths: () => new Map([["/notes", "/notes"]]),
      setRootPaths: () => {},
      state,
      watcher,
      openedFolders: () => openPaths,
    });
    readTreeFor = async () => [];
    await folder.refreshRoot("/notes");
    expect(readTreeCalls.at(-1)).toEqual({ path: "/notes", opened: [] });
    openPaths = ["huge"];
    await folder.openUnreadFolder("/notes", "huge");
    expect(readTreeCalls.at(-1)).toEqual({ path: "/notes", opened: ["huge"] });
    // A reload keeps the folder read: the same list goes out again.
    await folder.refreshRoot("/notes");
    expect(readTreeCalls.at(-1)).toEqual({ path: "/notes", opened: ["huge"] });
  });

  it("closing an onDemand folder is page-only: unread again, no disk read", async () => {
    let published: unknown[] = [];
    const state = makeState(createPaneManager());
    state.rootsList = () => [{
      id: "/notes",
      name: "notes",
      collapsed: false,
      entries: [
        {
          name: "huge",
          path: "huge",
          kind: "directory",
          children: [{ name: "inner.md", path: "huge/inner.md", kind: "file" }],
          unread: false,
          onDemand: true,
        },
        { name: "plain.md", path: "plain.md", kind: "file" },
      ],
    }];
    state.updateRootEntries = (_rootId, entries) => { published = entries as unknown[]; };
    const folder = createFolder({
      rootPaths: () => new Map([["/notes", "/notes"]]),
      setRootPaths: () => {},
      state,
      watcher,
    });
    readTreeFor = async () => [];
    const callsBefore = readTreeCalls.length;
    folder.collapseOnDemand("/notes", "huge");
    expect(readTreeCalls).toHaveLength(callsBefore);
    const huge = (published as Array<{ name: string; unread?: boolean; onDemand?: boolean; children?: unknown[] }>)[0]!;
    expect(huge).toMatchObject({ name: "huge", unread: true });
    expect(huge.onDemand).toBeUndefined();
    expect(huge.children).toBeUndefined();
  });

  it("closing a common folder changes nothing, and the read on its way still counts", async () => {
    const seen: unknown[][] = [];
    const state = makeState(createPaneManager());
    state.rootsList = () => [{
      id: "/notes", name: "notes", collapsed: false,
      entries: [{ name: "sub", path: "sub", kind: "directory", children: [
        { name: "huge", path: "sub/huge", kind: "directory", children: [], onDemand: true },
      ] }],
    }];
    state.updateRootEntries = (_rootId, entries) => { seen.push(entries as unknown[]); };
    const folder = createFolder({ rootPaths: () => new Map([["/notes", "/notes"]]), setRootPaths: () => {}, state, watcher });
    const disk = Promise.withResolvers<unknown[]>();
    readTreeFor = () => disk.promise;
    const reading = folder.refreshRoot("/notes");
    folder.collapseOnDemand("/notes", "sub");
    expect(seen).toEqual([]);
    disk.resolve([{ name: "new.md", path: "new.md", kind: "file" }]);
    expect(await reading).toBe(true);
    expect(seen.at(-1)).toEqual([{ name: "new.md", path: "new.md", kind: "file" }]);
    // "Collapse all" closes them all, at every level.
    folder.collapseOnDemand("/notes", "");
    expect(seen.at(-1)).toMatchObject([{ path: "sub", children: [{ path: "sub/huge", unread: true }] }]);
  });

  it("a folder that closes while it is read stays closed, and the ones that are open keep what came", async () => {
    let open = ["huge", "other"];
    const seen: unknown[][] = [];
    const state = makeState(createPaneManager());
    state.updateRootEntries = (_rootId, entries) => { seen.push(entries as unknown[]); };
    const folder = createFolder({
      rootPaths: () => new Map([["/notes", "/notes"]]), setRootPaths: () => {}, state, watcher, openedFolders: () => open,
    });
    const disk = Promise.withResolvers<unknown[]>();
    readTreeFor = () => disk.promise;
    const reading = folder.openUnreadFolder("/notes", "huge");
    open = ["other"];
    const inside = (path: string) => [{ name: "a.md", path: `${path}/a.md`, kind: "file" }];
    disk.resolve(["huge", "other"].map((name) => ({ name, path: name, kind: "directory", onDemand: true, children: inside(name) })));
    await reading;
    expect(seen.at(-1)).toEqual([
      { name: "huge", path: "huge", kind: "directory", unread: true, onDemand: undefined, children: undefined },
      { name: "other", path: "other", kind: "directory", onDemand: true, children: inside("other") },
    ]);
  });

  it("the last read wins: an older answer never publishes over a newer one", async () => {
    const deferreds: Array<ReturnType<typeof Promise.withResolvers<unknown[]>>> = [];
    readTreeFor = () => {
      const held = Promise.withResolvers<unknown[]>();
      deferreds.push(held);
      return held.promise;
    };
    const updates: string[] = [];
    const state = makeState(createPaneManager());
    state.updateRootEntries = (rootId, entries) => { updates.push(`${rootId}:${entries.map((e) => e.name).join(",")}`); };
    const folder = createFolder({
      rootPaths: () => new Map([["/notes", "/notes"]]),
      setRootPaths: () => {},
      state,
      watcher,
    });
    const first = folder.refreshRoot("/notes");
    const second = folder.refreshRoot("/notes");
    // The newer answer lands first.
    deferreds[1]!.resolve([{ name: "new.md", path: "new.md", kind: "file" }]);
    expect(await second).toBe(true);
    // The older answer lands last: discarded, and the overtaken call
    // answers as the winner does.
    deferreds[0]!.resolve([{ name: "old.md", path: "old.md", kind: "file" }]);
    expect(await first).toBe(true);
    expect(updates).toEqual(["/notes:new.md"]);
  });
});

describe("createFolder.refreshChangedRoots — the partial re-read (MRK-441)", () => {
  const file = (name: string, path = name): FSEntry => ({ kind: "file", name, path });
  const dir = (name: string, path: string, children: FSEntry[]): FSEntry => ({ kind: "directory", name, path, children });

  /** A folder with static roots and a current tree per root. */
  function setup(roots: Array<[string, string]>, entries: Record<string, FSEntry[]>, open: string[] = []) {
    const current = new Map(Object.entries(entries));
    const published: Array<{ rootId: string; entries: FSEntry[] }> = [];
    const state = makeState(createPaneManager());
    state.rootsList = () => [...current].map(([id, list]) => ({ id, name: id, collapsed: false, entries: list }));
    state.updateRootEntries = (rootId, list) => { current.set(rootId, list); published.push({ rootId, entries: list }); };
    const folder = createFolder({
      rootPaths: () => new Map(roots),
      setRootPaths: () => {},
      state,
      watcher,
      openedFolders: () => open,
    });
    return { folder, current, published };
  }

  it("P1: each root gets its relative paths and its opened folders", async () => {
    const { folder, published } = setup(
      [["/notes", "/notes"], ["/notes/sub", "/notes/sub"]],
      {
        "/notes": [dir("sub", "sub", [file("a.md", "sub/a.md")]), file("root.md")],
        "/notes/sub": [file("a.md", "a.md")],
      },
      ["sub"],
    );
    readChangesFor = async (path) => path === "/notes"
      ? { whole: false, folders: [{ path: "sub", entries: [file("a.md", "sub/a.md"), file("new.md", "sub/new.md")] }] }
      : { whole: false, folders: [{ path: "", entries: [file("a.md", "a.md"), file("new.md", "new.md")] }] };
    await folder.refreshChangedRoots(["/notes/sub/new.md"]);
    expect(readChangesCalls.toSorted((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: "/notes", opened: ["sub"], changed: ["sub/new.md"] },
      { path: "/notes/sub", opened: ["sub"], changed: ["new.md"] },
    ]);
    expect(readTreeCalls).toEqual([]);
    expect(published).toHaveLength(2);
  });

  it("P1: a root opened by a link is asked by its real place", async () => {
    const spy = spyOn(tauriIpc, "invoke").mockImplementation(async (command, args) => {
      if (command !== "reply_link_destination") return undefined as never;
      const path = (args as { links: string[] }).links[0]!;
      return { path: path === "/link" ? "/real" : path, exists: true, folder: true, looked: true } as never;
    });
    restoreMcpInvoke = () => spy.mockRestore();
    readTreeFor = async () => [];
    let roots = new Map<string, string>();
    const current = new Map<string, FSEntry[]>([["/w", []], ["/link", [file("a.md", "a.md")]]]);
    const published: Array<{ rootId: string; entries: FSEntry[] }> = [];
    const state = makeState(createPaneManager());
    state.rootsList = () => [...current].map(([id, list]) => ({ id, name: id, collapsed: false, entries: list }));
    state.updateRootEntries = (rootId, list) => { current.set(rootId, list); published.push({ rootId, entries: list }); };
    const folder = createFolder({
      rootPaths: () => roots,
      setRootPaths: ((next: Map<string, string>) => { roots = next; }) as never,
      state,
      watcher,
    });
    await folder.openFolderPath("/w");
    await folder.openFolderPath("/link");
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    readChangesFor = async () => ({ whole: false, folders: [{ path: "", entries: [file("a.md", "a.md"), file("new.md", "new.md")] }] });
    await folder.refreshChangedRoots(["/real/new.md"]);
    expect(readChangesCalls).toEqual([{ path: "/link", opened: [], changed: ["new.md"] }]);
    expect(published.map(({ rootId }) => rootId)).toEqual(["/link"]);
  });

  it("P2: a kept folder keeps its children, and an unchanged answer publishes the same tree", async () => {
    const initial = [dir("a", "a", [file("x.md", "a/x.md"), dir("deep", "a/deep", [file("d.md", "a/deep/d.md")])])];
    const { folder, published } = setup([["/notes", "/notes"]], { "/notes": initial });
    const answer = { whole: false, folders: [{ path: "a", entries: [file("x.md", "a/x.md"), file("new.md", "a/new.md"), { kind: "directory", name: "deep", path: "a/deep", kept: true }] }] };
    readChangesFor = async () => answer;
    await folder.refreshChangedRoots(["/notes/a/new.md"]);
    expect(published.at(-1)!.entries[0]!.children![2]).toBe(initial[0]!.children![1]);
    expect(published.at(-1)!.entries[0]!.children![0]).toBe(initial[0]!.children![0]);
    const firstPublished = published.at(-1)!.entries;
    // The same answer again: nothing is made again.
    await folder.refreshChangedRoots(["/notes/a/new.md"]);
    expect(published.at(-1)!.entries).toBe(firstPublished);
  });

  it.each([
    ["a whole answer", async () => ({ whole: true, folders: [] })],
    ["a failing command", async () => { throw new Error("disk gone"); }],
    ["an answered folder that is unread", async () => ({ whole: false, folders: [{ path: "huge", entries: [] }] })],
    ["a kept folder the page does not have", async () => ({ whole: false, folders: [{ path: "", entries: [{ kind: "directory", name: "missing", path: "missing", kept: true }] }] })],
  ])("P3: %s reads the whole root", async (_name, answerFor) => {
    const { folder, published } = setup(
      [["/notes", "/notes"]],
      { "/notes": [dir("a", "a", [file("x.md", "a/x.md")]), { kind: "directory", name: "huge", path: "huge", unread: true }] },
    );
    readChangesFor = answerFor;
    readTreeFor = async () => [file("whole.md")];
    const errSpy = spyOn(console, "error").mockImplementation(() => {});
    await folder.refreshChangedRoots(["/notes/a/new.md"]);
    errSpy.mockRestore();
    expect(readChangesCalls).toHaveLength(1);
    expect(readTreeCalls).toHaveLength(1);
    expect(published.at(-1)!.entries).toEqual([file("whole.md")]);
  });

  it("P4: an overtaken request's paths go again with the next request", async () => {
    const { folder, published } = setup(
      [["/notes", "/notes"]],
      { "/notes": [dir("a", "a", [file("x.md", "a/x.md")])] },
    );
    const held: Array<ReturnType<typeof Promise.withResolvers<unknown>>> = [];
    readChangesFor = () => {
      const gate = Promise.withResolvers<unknown>();
      held.push(gate);
      return gate.promise;
    };
    const first = folder.refreshChangedRoots(["/notes/a/first.md"]);
    const second = folder.refreshChangedRoots(["/notes/a/second.md"]);
    // The newer request answers first, with both paths.
    held[1]!.resolve({ whole: false, folders: [{ path: "a", entries: [file("x.md", "a/x.md"), file("first.md", "a/first.md"), file("second.md", "a/second.md")] }] });
    await second;
    expect(readChangesCalls[1]!.changed).toEqual(["a/first.md", "a/second.md"]);
    held[0]!.resolve({ whole: false, folders: [{ path: "a", entries: [file("x.md", "a/x.md"), file("first.md", "a/first.md")] }] });
    await first;
    expect(published).toHaveLength(1);
    expect(published[0]!.entries[0]!.children!.map((e) => e.name)).toEqual(["x.md", "first.md", "second.md"]);
  });

  it("P4: a whole read that began after the paths covers them", async () => {
    const { folder, published } = setup(
      [["/notes", "/notes"]],
      { "/notes": [dir("a", "a", [file("x.md", "a/x.md")])] },
    );
    const held = Promise.withResolvers<unknown>();
    readChangesFor = () => held.promise;
    const partial = folder.refreshChangedRoots(["/notes/a/new.md"]);
    readTreeFor = async () => [dir("a", "a", [file("x.md", "a/x.md"), file("new.md", "a/new.md")])];
    await folder.refreshRoot("/notes");
    held.resolve({ whole: false, folders: [{ path: "a", entries: [file("x.md", "a/x.md")] }] });
    await partial;
    expect(published).toHaveLength(1);
    // Covered: the next partial asks only for its own path.
    readChangesFor = async () => ({ whole: false, folders: [{ path: "a", entries: [file("x.md", "a/x.md"), file("new.md", "a/new.md"), file("later.md", "a/later.md")] }] });
    await folder.refreshChangedRoots(["/notes/a/later.md"]);
    expect(readChangesCalls.at(-1)!.changed).toEqual(["a/later.md"]);
  });

  it("P4: after a whole read that failed the next change reads the whole root", async () => {
    const { folder, published } = setup(
      [["/notes", "/notes"]],
      { "/notes": [dir("a", "a", [file("x.md", "a/x.md")])] },
    );
    const held = Promise.withResolvers<unknown>();
    readChangesFor = () => held.promise;
    const partial = folder.refreshChangedRoots(["/notes/a/new.md"]);
    const errSpy = spyOn(console, "error").mockImplementation(() => {});
    readTreeFor = async () => { throw new Error("gone"); };
    await folder.refreshRoot("/notes");
    held.resolve({ whole: false, folders: [] });
    await partial;
    errSpy.mockRestore();
    expect(published).toEqual([]);
    readTreeFor = async () => [file("whole.md")];
    await folder.refreshChangedRoots(["/notes/a/other.md"]);
    expect([readChangesCalls.length, readTreeCalls.length]).toEqual([1, 2]);
    expect(published.at(-1)!.entries).toEqual([file("whole.md")]);
    // It was covered: the next one reads only what changed.
    readChangesFor = async () => ({ whole: false, folders: [] });
    await folder.refreshChangedRoots(["/notes/last.md"]);
    expect(readChangesCalls.at(-1)!.changed).toEqual(["last.md"]);
  });

  it("P5: a folder closed while the request was on its way stays closed", async () => {
    const open = ["sub", "sub/huge"];
    const { folder, published } = setup(
      [["/notes", "/notes"]],
      { "/notes": [dir("sub", "sub", [file("a.md", "sub/a.md")])] },
      open,
    );
    const held = Promise.withResolvers<unknown>();
    readChangesFor = () => held.promise;
    const reading = folder.refreshChangedRoots(["/notes/sub/huge/new.md"]);
    open.length = 0;
    held.resolve({
      whole: false,
      folders: [{ path: "sub", entries: [file("a.md", "sub/a.md"), { kind: "directory", name: "huge", path: "sub/huge", onDemand: true, children: [file("h.md", "sub/huge/h.md")] }] }],
    });
    await reading;
    const huge = published.at(-1)!.entries[0]!.children!.find((e) => e.name === "huge")!;
    expect(huge).toMatchObject({ name: "huge", unread: true });
    expect(huge.children).toBeUndefined();
    expect(huge.onDemand).toBeUndefined();
  });

  it("P3: a change during a whole read that the person asked for reads the whole root again, and no failure is told", async () => {
    const current = new Map<string, FSEntry[]>([["/notes", [file("a.md")]]]);
    const told: Array<{ rootId: string; error: unknown; again: boolean }> = [];
    const published: Array<{ rootId: string; entries: FSEntry[] }> = [];
    const state = makeState(createPaneManager());
    state.rootsList = () => [...current].map(([id, list]) => ({ id, name: id, collapsed: false, entries: list }));
    state.updateRootEntries = (rootId, list) => { current.set(rootId, list); published.push({ rootId, entries: list }); };
    const asking = createFolder({
      rootPaths: () => new Map([["/notes", "/notes"]]),
      setRootPaths: () => {},
      state,
      watcher,
      onRootOpenFailed: (error, rootId, again) => told.push({ rootId, error, again }),
    });
    const held = Promise.withResolvers<unknown[]>();
    readTreeFor = () => held.promise;
    const asked = asking.refreshAllRoots({ told: true });
    await Promise.resolve();
    // The first one is for another value of an option: a part of the tree does not do.
    readTreeFor = async () => [file(".hidden.md"), file("a.md"), file("b.md")];
    await asking.refreshChangedRoots(["/notes/b.md"]);
    expect(readChangesCalls).toEqual([]);
    const errSpy = spyOn(console, "error").mockImplementation(() => {});
    held.reject(new Error("gone"));
    await asked;
    errSpy.mockRestore();
    expect(told).toEqual([]);
    expect(published.map(({ entries }) => entries.map((e) => e.name))).toEqual([[".hidden.md", "a.md", "b.md"]]);
  });

  it("P5: the document that is gone leaves the screen after a partial read", async () => {
    const paneManager = createPaneManager();
    const pane = paneManager.activePane();
    pane.setSelectedRootId("/notes");
    pane.setSelectedFile({ name: "gone.md", path: "gone.md", kind: "file" });
    const current = new Map<string, FSEntry[]>([["/notes", [file("a.md"), file("gone.md", "gone.md")]]]);
    const state = makeState(paneManager);
    state.rootsList = () => [...current].map(([id, list]) => ({ id, name: id, collapsed: false, entries: list }));
    state.updateRootEntries = (rootId, list) => { current.set(rootId, list); };
    const folder = createFolder({
      rootPaths: () => new Map([["/notes", "/notes"]]),
      setRootPaths: () => {},
      state,
      watcher,
    });
    readChangesFor = async () => ({ whole: false, folders: [{ path: "", entries: [file("a.md")] }] });
    const spy = spyOn(tauriIpc, "invoke").mockImplementation((async () => ({ exists: false, folder: false, looked: true })) as never);
    await folder.refreshChangedRoots(["/notes/gone.md"]);
    spy.mockRestore();
    flush();
    expect(pane.selectedFile()).toBeNull();
  });

  it("P6: Refresh Workspace reads the whole root, never the partial one", async () => {
    const { folder } = setup([["/notes", "/notes"]], { "/notes": [] });
    readTreeFor = async () => [];
    await folder.refreshAllRoots({ told: true });
    expect(readTreeCalls).toHaveLength(1);
    expect(readChangesCalls).toEqual([]);
  });

  it("P6: opening an unread folder reads the whole root", async () => {
    const { folder } = setup([["/notes", "/notes"]], { "/notes": [] }, ["huge"]);
    readTreeFor = async () => [];
    await folder.openUnreadFolder("/notes", "huge");
    expect(readTreeCalls).toEqual([{ path: "/notes", opened: ["huge"] }]);
    expect(readChangesCalls).toEqual([]);
  });

  it("P6: a path that is the root itself reads the whole root", async () => {
    const { folder } = setup([["/notes", "/notes"]], { "/notes": [] });
    readTreeFor = async () => [];
    await folder.refreshChangedRoots(["/notes"]);
    expect(readTreeCalls).toHaveLength(1);
    expect(readChangesCalls).toEqual([]);
  });
});

describe("open roots persistence and reload restore", () => {
  const OPEN_ROOTS_KEY = "markdraw-open-roots-v1";
  let restoreInvoke: (() => void) | undefined;
  let rejectMcpRoots = false;
  // Reject only the snapshots that contain this path (a registry refusing one root).
  let rejectMcpPath: string | undefined;

  // Pin the IPC the root snapshot goes through: bun module mocks are
  // process-wide, so another suite may have replaced `@tauri-apps/api/core`
  // with a stub that rejects. The root list is about storage, not IPC.
  beforeEach(() => {
    rejectMcpRoots = false;
    rejectMcpPath = undefined;
    const invokeSpy = spyOn(tauriIpc, "invoke").mockImplementation(async (command, args) => {
      if (command === "mcp_set_roots") {
        if (rejectMcpRoots) throw new Error("registry unavailable");
        if ((args as { roots: Array<{ path: string }> }).roots.some(({ path }) => path === rejectMcpPath)) {
          throw new Error("registry refused one root");
        }
        mcpRootsCalls.push((args as { roots: Array<{ path: string; name: string }> }).roots);
      }
      return undefined as never;
    });
    restoreInvoke = () => invokeSpy.mockRestore();
  });

  afterEach(() => {
    restoreInvoke?.();
    restoreInvoke = undefined;
  });

  function setup() {
    let roots = new Map<string, string>();
    const state = makeState(createPaneManager());
    const folder = createFolder({
      rootPaths: () => roots,
      setRootPaths: ((value: Map<string, string> | ((previous: Map<string, string>) => Map<string, string>)) => {
        roots = typeof value === "function" ? value(roots) : value;
        return roots;
      }),
      state,
      watcher,
    });
    return { folder, roots: () => roots };
  }

  async function settle() {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  }

  it("persists every open root as { id, path } under markdraw-open-roots-v1", async () => {
    const { folder } = setup();

    const first = folder.openFolderPath("/notes");
    resolveReadTree!([]);
    expect(await first).toBe(true);
    expect(JSON.parse(localStorage.getItem(OPEN_ROOTS_KEY)!)).toEqual([
      { id: "/notes", path: "/notes" },
    ]);

    const second = folder.openFolderPath("/plans");
    resolveReadTree!([]);
    expect(await second).toBe(true);
    expect(JSON.parse(localStorage.getItem(OPEN_ROOTS_KEY)!)).toEqual([
      { id: "/notes", path: "/notes" },
      { id: "/plans", path: "/plans" },
    ]);
  });

  it("drops a closed root from the persisted list", async () => {
    const { folder } = setup();
    const opening = folder.openFolderPath("/notes");
    resolveReadTree!([]);
    await opening;
    flush();

    await folder.handleCloseRoot("/notes");
    // An empty inventory ("nothing open") is written, not removed: it is not a missing key.
    expect(JSON.parse(localStorage.getItem(OPEN_ROOTS_KEY)!)).toEqual([]);
  });

  it("handleCloseAllRoots closes every root in order and empties the persisted inventory", async () => {
    const { folder, roots } = setup();
    const first = folder.openFolderPath("/notes");
    resolveReadTree!([]);
    await first;
    const second = folder.openFolderPath("/plans");
    resolveReadTree!([]);
    await second;
    expect(roots().size).toBe(2);

    // Awaiting the bulk close means every close has finished when it
    // resolves: the inventory is already empty here, and the two snapshots
    // the closes sent went out in tree order (/notes closed first, so the
    // snapshot after it holds only /plans; the last one is empty).
    await folder.handleCloseAllRoots();

    expect(roots().size).toBe(0);
    expect(JSON.parse(localStorage.getItem(OPEN_ROOTS_KEY)!)).toEqual([]);
    expect(mcpRootsCalls.slice(-2)).toEqual([
      [{ path: "/plans", name: "plans" }],
      [],
    ]);
  });

  it("handleCloseAllRoots stops at the root whose close was refused, leaving the rest open", async () => {
    const { folder, roots } = setup();
    const first = folder.openFolderPath("/notes");
    resolveReadTree!([]);
    await first;
    const second = folder.openFolderPath("/plans");
    resolveReadTree!([]);
    await second;

    // Closing /notes publishes the snapshot of the roots that stay open —
    // [/plans]. Refuse that snapshot and the bulk close must stop at /notes
    // (its close not applied) and never touch /plans.
    rejectMcpPath = "/plans";
    await folder.handleCloseAllRoots();

    expect(roots().size).toBe(2);
    expect(JSON.parse(localStorage.getItem(OPEN_ROOTS_KEY)!)).toEqual([
      { id: "/notes", path: "/notes" },
      { id: "/plans", path: "/plans" },
    ]);
  });

  it("handleCloseAllRoots empties the whole inventory, including a root that never opened (MRK-106 F1)", async () => {
    localStorage.setItem(OPEN_ROOTS_KEY, JSON.stringify([
      { id: "/notes", path: "/notes" },
      { id: "/locked", path: "/locked" },
    ]));
    const { folder, roots } = setup();
    readTreeFor = async (path) => {
      if (path === "/locked") throw "Permission denied (os error 13)";
      return [];
    };
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    expect(await folder.restoreOpenRoots()).toEqual(["/notes"]);
    warnSpy.mockRestore();

    // /locked never showed in the tree: only /notes is open, and the
    // inventory still names both.
    expect(Array.from(roots().keys())).toEqual(["/notes"]);
    expect(JSON.parse(localStorage.getItem(OPEN_ROOTS_KEY)!)).toEqual([
      { id: "/notes", path: "/notes" },
      { id: "/locked", path: "/locked" },
    ]);

    await folder.handleCloseAllRoots();

    expect(roots().size).toBe(0);
    // Close All ends the whole saved inventory, not just the visible roots:
    // a root the user never saw must not reopen on the next start.
    expect(JSON.parse(localStorage.getItem(OPEN_ROOTS_KEY)!)).toEqual([]);
  });

  it("handleCloseAllRoots during a restore keeps a pending root from opening afterwards (MRK-106 F1)", async () => {
    localStorage.setItem(OPEN_ROOTS_KEY, JSON.stringify([
      { id: "/notes", path: "/notes" },
      { id: "/plans", path: "/plans" },
    ]));
    const { folder, roots } = setup();
    const held = Promise.withResolvers<unknown[]>();
    readTreeFor = (path) => (path === "/plans" ? held.promise : Promise.resolve([]));

    const restoring = folder.restoreOpenRoots();
    await settle();
    // /notes is open; /plans is still reading when Close All runs.
    expect(Array.from(roots().keys())).toEqual(["/notes"]);

    await folder.handleCloseAllRoots();
    expect(roots().size).toBe(0);

    // The restore's read finishes after Close All: /plans must not end up
    // open nor back in the inventory. The return lists what the restore
    // opened: /notes (which Close All then closed), not /plans.
    held.resolve([]);
    expect(await restoring).toEqual(["/notes"]);
    expect(Array.from(roots().keys())).toEqual([]);
    expect(JSON.parse(localStorage.getItem(OPEN_ROOTS_KEY)!)).toEqual([]);
  });

  it("handleCloseAllRoots on a refused close leaves the rest of the inventory untouched (MRK-106 F1)", async () => {
    localStorage.setItem(OPEN_ROOTS_KEY, JSON.stringify([
      { id: "/notes", path: "/notes" },
      { id: "/locked", path: "/locked" },
    ]));
    const { folder, roots } = setup();
    readTreeFor = async (path) => {
      if (path === "/locked") throw "Permission denied (os error 13)";
      return [];
    };
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    expect(await folder.restoreOpenRoots()).toEqual(["/notes"]);
    warnSpy.mockRestore();
    expect(Array.from(roots().keys())).toEqual(["/notes"]);

    // The only open root's close is refused by the registry: the bulk close
    // stops and the inventory — including the root that never opened — stays
    // as it is.
    rejectMcpRoots = true;
    const closeWarnSpy = spyOn(console, "warn").mockImplementation(() => {});
    await folder.handleCloseAllRoots();
    closeWarnSpy.mockRestore();

    expect(roots().size).toBe(1);
    expect(JSON.parse(localStorage.getItem(OPEN_ROOTS_KEY)!)).toEqual([
      { id: "/notes", path: "/notes" },
      { id: "/locked", path: "/locked" },
    ]);
  });

  it("handleCloseRoot reports whether the close was applied", async () => {
    const { folder, roots } = setup();
    const opening = folder.openFolderPath("/notes");
    resolveReadTree!([]);
    await opening;
    flush();

    expect(await folder.handleCloseRoot("/notes")).toBe(true);

    const reopened = folder.openFolderPath("/notes");
    resolveReadTree!([]);
    await reopened;
    rejectMcpRoots = true;
    expect(await folder.handleCloseRoot("/notes")).toBe(false);
    // A refused close leaves the root open.
    expect(roots().size).toBe(1);
  });

  it("reopens the persisted roots in order", async () => {
    localStorage.setItem(OPEN_ROOTS_KEY, JSON.stringify([
      { id: "/notes", path: "/notes" },
      { id: "/plans", path: "/plans" },
    ]));
    const { folder, roots } = setup();

    const restoring = folder.restoreOpenRoots();
    resolveReadTree!([{ kind: "file", name: "a.md", path: "a.md" }]);
    await settle();
    resolveReadTree!([{ kind: "file", name: "b.md", path: "b.md" }]);

    expect(await restoring).toEqual(["/notes", "/plans"]);
    expect(Array.from(roots().keys())).toEqual(["/notes", "/plans"]);
    expect(JSON.parse(localStorage.getItem(OPEN_ROOTS_KEY)!)).toEqual([
      { id: "/notes", path: "/notes" },
      { id: "/plans", path: "/plans" },
    ]);
  });

  it("drops a root deleted between sessions and keeps the rest", async () => {
    localStorage.setItem(OPEN_ROOTS_KEY, JSON.stringify([
      { id: "/notes", path: "/notes" },
      { id: "/gone", path: "/gone" },
      { id: "/plans", path: "/plans" },
    ]));
    const { folder, roots } = setup();
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});

    goneRoots.add("/gone");
    const restoring = folder.restoreOpenRoots();
    resolveReadTree!([]); // /notes
    await settle();
    // The root's own path answering not-found is what confirms the absence.
    rejectReadTree!(new Error("ENOENT: no such directory")); // /gone
    await settle();
    resolveReadTree!([]); // /plans

    expect(await restoring).toEqual(["/notes", "/plans"]);
    expect(Array.from(roots().keys())).toEqual(["/notes", "/plans"]);
    expect(JSON.parse(localStorage.getItem(OPEN_ROOTS_KEY)!)).toEqual([
      { id: "/notes", path: "/notes" },
      { id: "/plans", path: "/plans" },
    ]);
    expect(rootQueries).toEqual(["/gone"]);
    // A folder that vanished between sessions is expected, not an error to report.
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("keeps a root the MCP registry refused so the next start retries it", async () => {
    localStorage.setItem(OPEN_ROOTS_KEY, JSON.stringify([{ id: "/notes", path: "/notes" }]));
    rejectMcpRoots = true;
    const { folder, roots } = setup();

    const restoring = folder.restoreOpenRoots();
    resolveReadTree!([]);

    expect(await restoring).toEqual([]);
    expect(roots().size).toBe(0);
    expect(JSON.parse(localStorage.getItem(OPEN_ROOTS_KEY)!)).toEqual([
      { id: "/notes", path: "/notes" },
    ]);
  });

  it("keeps a root after a permission or I/O error, and only a confirmed absence drops it", async () => {
    localStorage.setItem(OPEN_ROOTS_KEY, JSON.stringify([
      { id: "/locked", path: "/locked" },
      { id: "/flaky", path: "/flaky" },
      { id: "/gone", path: "/gone" },
    ]));
    const { folder, roots } = setup();
    const reads: Record<string, number> = {};
    readTreeFor = async (path) => {
      reads[path] = (reads[path] ?? 0) + 1;
      if (path === "/locked") throw "Permission denied (os error 13)";
      // A subfolder vanishing mid-walk reads like the root vanishing once.
      if (path === "/flaky" && reads[path] === 1) throw "No such file or directory (os error 2)";
      if (path === "/gone") throw "No such file or directory (os error 2)";
      return [];
    };
    goneRoots.add("/gone");
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});

    expect(await folder.restoreOpenRoots()).toEqual(["/flaky"]);
    warnSpy.mockRestore();

    // /gone is confirmed by asking the root itself, not by a second walk.
    expect(reads).toEqual({ "/locked": 1, "/flaky": 2, "/gone": 1 });
    expect(rootQueries).toEqual(["/flaky", "/gone"]);
    expect(Array.from(roots().keys())).toEqual(["/flaky"]);
    expect(JSON.parse(localStorage.getItem(OPEN_ROOTS_KEY)!)).toEqual([
      { id: "/locked", path: "/locked" },
      { id: "/flaky", path: "/flaky" },
    ]);
  });

  it("keeps a root that is still opening in storage while another reload would read it", async () => {
    localStorage.setItem(OPEN_ROOTS_KEY, JSON.stringify([
      { id: "/notes", path: "/notes" },
      { id: "/plans", path: "/plans" },
    ]));
    const { folder, roots } = setup();
    const held = Promise.withResolvers<unknown[]>();
    readTreeFor = (path) => (path === "/plans" ? held.promise : Promise.resolve([]));

    const restoring = folder.restoreOpenRoots();
    await settle();

    // /notes is open, /plans is pending: the persisted list still names both.
    expect(Array.from(roots().keys())).toEqual(["/notes"]);
    expect(JSON.parse(localStorage.getItem(OPEN_ROOTS_KEY)!)).toEqual([
      { id: "/notes", path: "/notes" },
      { id: "/plans", path: "/plans" },
    ]);
    held.resolve([]);
    expect(await restoring).toEqual(["/notes", "/plans"]);
  });

  it("keeps a refused root in storage when another root reopens after it", async () => {
    localStorage.setItem(OPEN_ROOTS_KEY, JSON.stringify([
      { id: "/notes", path: "/notes" },
      { id: "/plans", path: "/plans" },
    ]));
    rejectMcpPath = "/notes";
    readTreeFor = async () => [];
    const { folder } = setup();

    expect(await folder.restoreOpenRoots()).toEqual(["/plans"]);
    expect(JSON.parse(localStorage.getItem(OPEN_ROOTS_KEY)!)).toEqual([
      { id: "/notes", path: "/notes" },
      { id: "/plans", path: "/plans" },
    ]);
  });

  it("never writes a root the user closed back while the restore is still pruning", async () => {
    localStorage.setItem(OPEN_ROOTS_KEY, JSON.stringify([
      { id: "/notes", path: "/notes" },
      { id: "/plans", path: "/plans" },
      { id: "/gone", path: "/gone" },
    ]));
    const { folder, roots } = setup();
    const held = Promise.withResolvers<unknown[]>();
    readTreeFor = (path) => {
      if (path === "/gone") return Promise.reject("No such file or directory (os error 2)");
      return path === "/plans" ? held.promise : Promise.resolve([]);
    };
    goneRoots.add("/gone");

    const restoring = folder.restoreOpenRoots();
    await settle();
    expect(Array.from(roots().keys())).toEqual(["/notes"]);
    await folder.handleCloseRoot("/notes");
    // /plans is still reading and /gone is not read yet: both stay wanted.
    expect(JSON.parse(localStorage.getItem(OPEN_ROOTS_KEY)!)).toEqual([
      { id: "/plans", path: "/plans" },
      { id: "/gone", path: "/gone" },
    ]);

    held.resolve([]);
    // /notes did reopen (before the user closed it); only /plans is still open.
    expect(await restoring).toEqual(["/notes", "/plans"]);
    expect(Array.from(roots().keys())).toEqual(["/plans"]);
    // The prune of /gone ran after the close (it is read last) and must not
    // resurrect /notes from the list the restore started with.
    expect(JSON.parse(localStorage.getItem(OPEN_ROOTS_KEY)!)).toEqual([{ id: "/plans", path: "/plans" }]);
  });

  it("does not reopen a root the user closed before the restore reached it", async () => {
    localStorage.setItem(OPEN_ROOTS_KEY, JSON.stringify([
      { id: "/notes", path: "/notes" },
      { id: "/plans", path: "/plans" },
    ]));
    const { folder, roots } = setup();
    const held = Promise.withResolvers<unknown[]>();
    readTreeFor = (path) => (path === "/notes" ? held.promise : Promise.resolve([]));

    // /notes is slow; meanwhile the user opens /plans by hand and closes it
    // again, before the restore's turn for /plans comes.
    const restoring = folder.restoreOpenRoots();
    await settle();
    expect(await folder.openFolderPath("/plans")).toBe(true);
    await folder.handleCloseRoot("/plans");
    held.resolve([]);

    expect(await restoring).toEqual(["/notes"]);
    expect(Array.from(roots().keys())).toEqual(["/notes"]);
    expect(JSON.parse(localStorage.getItem(OPEN_ROOTS_KEY)!)).toEqual([{ id: "/notes", path: "/notes" }]);
  });

  it("restoring in the background does not move the selection of the open document", async () => {
    localStorage.setItem(OPEN_ROOTS_KEY, JSON.stringify([{ id: "/plans", path: "/plans" }]));
    const paneManager = createPaneManager();
    let roots = new Map<string, string>();
    const folder = createFolder({
      rootPaths: () => roots,
      setRootPaths: ((value: Map<string, string>) => { roots = value; return roots; }) as never,
      state: makeState(paneManager),
      watcher,
    });
    readTreeFor = async () => [];
    const pane = paneManager.activePane();
    pane.setSelectedRootId("/notes");

    expect(await folder.restoreOpenRoots()).toEqual(["/plans"]);
    expect(pane.selectedRootId()).toBe("/notes");

    // With nothing selected the restored folder is selected, like any open.
    pane.setSelectedRootId(null);
    localStorage.setItem(OPEN_ROOTS_KEY, JSON.stringify([{ id: "/other", path: "/other" }]));
    const second = createFolder({
      rootPaths: () => roots,
      setRootPaths: ((value: Map<string, string>) => { roots = value; return roots; }) as never,
      state: makeState(paneManager),
      watcher,
    });
    expect(await second.restoreOpenRoots()).toEqual(["/other"]);
    expect(pane.selectedRootId()).toBe("/other");
  });

  it("keeps a root when two walks fail with not-found but the root itself still answers", async () => {
    localStorage.setItem(OPEN_ROOTS_KEY, JSON.stringify([{ id: "/notes", path: "/notes" }]));
    const { folder, roots } = setup();
    let reads = 0;
    // The walk reports the same unqualified error for the root and for any
    // descendant removed while it runs, so it cannot prove the root is gone.
    readTreeFor = async () => {
      reads++;
      throw "No such file or directory (os error 2)";
    };
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});

    expect(await folder.restoreOpenRoots()).toEqual([]);
    warnSpy.mockRestore();

    expect(reads).toBe(2);
    expect(rootQueries).toEqual(["/notes", "/notes"]);
    expect(roots().size).toBe(0);
    expect(JSON.parse(localStorage.getItem(OPEN_ROOTS_KEY)!)).toEqual([{ id: "/notes", path: "/notes" }]);
    expect(folder.savedRootIds()).toEqual(["/notes"]);
  });

  it("does not reopen a root the user opened and closed while its restore read was still pending", async () => {
    localStorage.setItem(OPEN_ROOTS_KEY, JSON.stringify([{ id: "/notes", path: "/notes" }]));
    const { folder, roots } = setup();
    const held = Promise.withResolvers<unknown[]>();
    const reached = Promise.withResolvers<void>();
    let reads = 0;
    readTreeFor = (path) => {
      if (path === "/notes" && ++reads === 1) {
        reached.resolve();
        return held.promise;
      }
      return Promise.resolve([]);
    };

    const restoring = folder.restoreOpenRoots();
    await reached.promise;
    expect(await folder.openFolderPath("/notes")).toBe(true);
    await folder.handleCloseRoot("/notes");
    expect(roots().size).toBe(0);
    const snapshots = mcpRootsCalls.length;

    held.resolve([]);
    expect(await restoring).toEqual([]);

    // The late read neither reopened the root nor told the MCP registry about it.
    expect(roots().size).toBe(0);
    expect(mcpRootsCalls.slice(snapshots)).toEqual([]);
    expect(JSON.parse(localStorage.getItem(OPEN_ROOTS_KEY)!)).toEqual([]);
    expect(folder.savedRootIds()).toEqual([]);
  });

  it("checks the close again inside the root queue, after the read already finished", async () => {
    localStorage.setItem(OPEN_ROOTS_KEY, JSON.stringify([{ id: "/plans", path: "/plans" }]));
    const { folder, roots } = setup();
    const holdSnapshot = Promise.withResolvers<void>();
    const reachedSnapshot = Promise.withResolvers<void>();
    let hold = true;
    const invokeSpy = spyOn(tauriIpc, "invoke").mockImplementation(async (command, args) => {
      if (command === "mcp_set_roots") {
        if (hold) {
          hold = false;
          reachedSnapshot.resolve();
          await holdSnapshot.promise;
        }
        mcpRootsCalls.push((args as { roots: Array<{ path: string; name: string }> }).roots);
      }
      return undefined as never;
    });
    readTreeFor = async () => [];
    try {
      // A manual open parks the queue in its registry call; the restore of
      // /plans finishes its read and waits behind it.
      const manual = folder.openFolderPath("/notes");
      await reachedSnapshot.promise;
      const restoring = folder.restoreOpenRoots();
      await settle();
      // The user closes /plans while its open still waits for its turn.
      flush();
      const closing = folder.handleCloseRoot("/plans");
      holdSnapshot.resolve();
      await manual;
      flush();
      expect(await restoring).toEqual([]);
      await closing;
      flush();

      expect(Array.from(roots().keys())).toEqual(["/notes"]);
      expect(mcpRootsCalls.flat().some(({ path }) => path === "/plans")).toBe(false);
    } finally {
      invokeSpy.mockRestore();
    }
  });

  it("does not publish a root twice when a manual open finished before the restore's turn", async () => {
    localStorage.setItem(OPEN_ROOTS_KEY, JSON.stringify([{ id: "/notes", path: "/notes" }]));
    const { folder, roots } = setup();
    const held = Promise.withResolvers<unknown[]>();
    const reached = Promise.withResolvers<void>();
    let reads = 0;
    readTreeFor = (path) => {
      if (path === "/notes" && ++reads === 1) {
        reached.resolve();
        return held.promise;
      }
      return Promise.resolve([]);
    };
    const restoring = folder.restoreOpenRoots();
    await reached.promise;
    expect(await folder.openFolderPath("/notes")).toBe(true);
    const snapshots = mcpRootsCalls.length;

    held.resolve([]);
    expect(await restoring).toEqual(["/notes"]);

    expect(Array.from(roots().keys())).toEqual(["/notes"]);
    expect(mcpRootsCalls.slice(snapshots)).toEqual([]);
  });

  it("lists the saved roots, and none for a missing, corrupt or foreign list or one that says nothing is open", async () => {
    const absent = setup().folder;
    expect(await absent.restoreOpenRoots()).toEqual([]);
    expect(absent.savedRootIds()).toEqual([]);

    localStorage.setItem(OPEN_ROOTS_KEY, "{not json");
    expect(setup().folder.savedRootIds()).toEqual([]);
    localStorage.setItem(OPEN_ROOTS_KEY, JSON.stringify([{ path: "/notes" }]));
    expect(setup().folder.savedRootIds()).toEqual([]);

    localStorage.setItem(OPEN_ROOTS_KEY, "[]");
    expect(setup().folder.savedRootIds()).toEqual([]);
    localStorage.setItem(OPEN_ROOTS_KEY, JSON.stringify([{ id: "/notes", path: "/notes" }]));
    expect(setup().folder.savedRootIds()).toEqual(["/notes"]);
  });

  describe("tabs saved before the folder list existed", () => {
    const PENDING_KEY = "markdraw-pending-tab-roots-v1";
    const pendingOnDisk = () => JSON.parse(localStorage.getItem(PENDING_KEY) ?? "null") as string[] | null;

    it("parks the roots of the saved tabs when there is no list, and keeps them after the first list is written", async () => {
      const { folder } = setup();
      folder.adoptSessionRoots(["/workspace-two", "/workspace-two", "/workspace-three"]);
      expect(pendingOnDisk()).toEqual(["/workspace-two", "/workspace-three"]);

      expect(await folder.restoreOpenRoots()).toEqual([]);
      readTreeFor = () => Promise.resolve([]);
      expect(await folder.openFolderPath("/notes")).toBe(true);

      // The list now holds only the folder opened since the update.
      expect(JSON.parse(localStorage.getItem(OPEN_ROOTS_KEY)!)).toEqual([{ id: "/notes", path: "/notes" }]);
      expect(folder.savedRootIds()).toEqual(["/notes", "/workspace-two", "/workspace-three"]);
      expect(pendingOnDisk()).toEqual(["/workspace-two", "/workspace-three"]);
    });

    it("keeps them across a second start whose list is the partial one", async () => {
      // First start: the update, one unrelated folder opened.
      const first = setup().folder;
      first.adoptSessionRoots(["/workspace-two"]);
      await first.restoreOpenRoots();
      readTreeFor = () => Promise.resolve([]);
      await first.openFolderPath("/notes");

      // Second start: the list exists (and is partial), the root still answers.
      rootQueries = [];
      const second = setup();
      second.folder.adoptSessionRoots(["/workspace-two"]);
      expect(await second.folder.restoreOpenRoots()).toEqual(["/notes"]);
      expect(rootQueries).toEqual(["/workspace-two"]);
      expect(second.folder.savedRootIds()).toEqual(["/notes", "/workspace-two"]);
      expect(pendingOnDisk()).toEqual(["/workspace-two"]);
    });

    it("releases a pending root only when its directory is confirmed gone", async () => {
      localStorage.setItem(OPEN_ROOTS_KEY, JSON.stringify([{ id: "/notes", path: "/notes" }]));
      localStorage.setItem(PENDING_KEY, JSON.stringify(["/gone", "/other"]));
      goneRoots.add("/gone");
      readTreeFor = () => Promise.resolve([]);
      const { folder } = setup();

      expect(await folder.restoreOpenRoots()).toEqual(["/notes"]);

      expect(rootQueries).toEqual(["/gone", "/other"]);
      expect(folder.savedRootIds()).toEqual(["/notes", "/other"]);
      expect(pendingOnDisk()).toEqual(["/other"]);
    });

    it("keeps a pending root whose absence the answer does not prove", async () => {
      localStorage.setItem(OPEN_ROOTS_KEY, "[]");
      localStorage.setItem(PENDING_KEY, JSON.stringify(["/denied"]));
      const failing = spyOn(await import("./fs.ts"), "readFileContent").mockRejectedValue("Permission denied (os error 13)");
      try {
        const { folder } = setup();
        await folder.restoreOpenRoots();
        expect(folder.savedRootIds()).toEqual(["/denied"]);
        expect(pendingOnDisk()).toEqual(["/denied"]);
      } finally {
        failing.mockRestore();
      }
    });

    it("hands a pending root to the list when its folder is opened", async () => {
      localStorage.setItem(OPEN_ROOTS_KEY, JSON.stringify([{ id: "/notes", path: "/notes" }]));
      localStorage.setItem(PENDING_KEY, JSON.stringify(["/workspace-two", "/workspace-three"]));
      readTreeFor = () => Promise.resolve([]);
      const { folder } = setup();
      await folder.restoreOpenRoots();

      expect(await folder.openFolderPath("/workspace-two")).toBe(true);

      expect(pendingOnDisk()).toEqual(["/workspace-three"]);
      expect(folder.savedRootIds()).toEqual(["/notes", "/workspace-two", "/workspace-three"]);
      expect(JSON.parse(localStorage.getItem(OPEN_ROOTS_KEY)!).map((root: { path: string }) => root.path))
        .toEqual(["/notes", "/workspace-two"]);
    });

    it("parks nothing when the list is known or no tab was saved", async () => {
      localStorage.setItem(OPEN_ROOTS_KEY, "[]");
      setup().folder.adoptSessionRoots(["/workspace-two"]);
      expect(pendingOnDisk()).toBeNull();

      localStorage.clear();
      setup().folder.adoptSessionRoots([]);
      expect(pendingOnDisk()).toBeNull();
    });

    it("decides from the list as the page found it, not as a folder opened earlier left it", async () => {
      const { folder } = setup();
      await folder.restoreOpenRoots();
      readTreeFor = () => Promise.resolve([]);
      await folder.openFolderPath("/notes");

      folder.adoptSessionRoots(["/workspace-two"]);

      expect(pendingOnDisk()).toEqual(["/workspace-two"]);
    });
  });

  it("starts clean when the key is absent", async () => {
    const { folder, roots } = setup();
    expect(await folder.restoreOpenRoots()).toEqual([]);
    expect(roots().size).toBe(0);
    expect(resolveReadTree).toBeUndefined();
  });

  it("starts clean when the key is corrupt", async () => {
    localStorage.setItem(OPEN_ROOTS_KEY, "{not json");
    const { folder, roots } = setup();
    expect(await folder.restoreOpenRoots()).toEqual([]);
    expect(roots().size).toBe(0);
    expect(resolveReadTree).toBeUndefined();
    expect(localStorage.getItem(OPEN_ROOTS_KEY)).toBe("{not json");
  });

  it("does not duplicate a root that is already open", async () => {
    const { folder, roots } = setup();
    const opening = folder.openFolderPath("/notes");
    resolveReadTree!([]);
    await opening;
    flush();

    expect(await folder.restoreOpenRoots()).toEqual(["/notes"]);
    expect(Array.from(roots().keys())).toEqual(["/notes"]);
  });
});

// MRK-108 — closing a workspace (one root, or all) takes its tabs with it.
// When a tab that will close holds edits not written to disk, the close asks
// first: Save and close writes them (a failed write keeps that root open),
// Discard closes without writing, Cancel closes nothing. The tabs a close
// takes are the active pane's — the other split pane keeps its tabs (they
// stay open, so they need no warning). Driven through the real close path
// (createFolder's request functions) with the fake file API above.
describe("MRK-108 — closing a workspace with unsaved tabs", () => {
  const OPEN_ROOTS_KEY = "markdraw-open-roots-v1";
  const alpha: FSEntry = { kind: "file", name: "alpha.md", path: "alpha.md" };
  const beta: FSEntry = { kind: "file", name: "beta.md", path: "beta.md" };
  const roadmap: FSEntry = { kind: "file", name: "roadmap.md", path: "roadmap.md" };

  let restoreInvoke: (() => void) | undefined;
  let promptCalls: Array<readonly UnsavedRootTab[]>;
  let promptChoice: "confirm" | "deny" | "cancel";
  let saveFailures: Array<{ error: unknown; tab: UnsavedRootTab }>;

  beforeEach(() => {
    promptCalls = [];
    promptChoice = "cancel";
    saveFailures = [];
    failWrite = false;
    const invokeSpy = spyOn(tauriIpc, "invoke").mockImplementation(async () => undefined as never);
    restoreInvoke = () => invokeSpy.mockRestore();
  });

  afterEach(() => {
    restoreInvoke?.();
    restoreInvoke = undefined;
  });

  function setup(paneCount = 1) {
    const paneManager = createPaneManager();
    for (let i = 1; i < paneCount; i++) paneManager.splitFromActive();
    paneManager.setActivePane(0);
    flush();
    let roots = new Map<string, string>();
    const state = makeState(paneManager);
    const folder = createFolder({
      rootPaths: () => roots,
      setRootPaths: ((value: Map<string, string> | ((previous: Map<string, string>) => Map<string, string>)) => {
        roots = typeof value === "function" ? value(roots) : value;
        return roots;
      }),
      state,
      watcher,
      // Mirrors the app wiring (app.tsx onRootClosed → tabActions.closeRootTabs):
      // a direct close sweeps the closed root's tabs out of the pane it is
      // handed (or the pane active at publish). The request flow's gesture
      // closes the snapshot roots' tabs in every pane itself.
      onRootClosed: (rootId, pane) => (pane ?? paneManager.activePane()).tabs.closeTabsByRoot(rootId),
      confirmUnsavedRootClose: async (tabs) => {
        promptCalls.push(tabs);
        return promptChoice;
      },
      onRootCloseSaveFailed: (error, tab) => {
        saveFailures.push({ error, tab });
      },
    });
    return { folder, roots: () => roots, paneManager };
  }

  async function settle() {
    for (let i = 0; i < 20; i++) { await Promise.resolve(); flush(); }
  }

  async function openRoot(folder: ReturnType<typeof setup>["folder"], path: string) {
    const opening = folder.openFolderPath(path);
    resolveReadTree!([]);
    await opening;
    flush();
  }

  /** A dirty tab in the pane's active slot: the live buffer differs from the
   *  last content written to it — the notion autosave answers and the Close
   *  Tab prompt checks (app.tsx handleCloseTab). The selection points at the
   *  tab's file, as the production select path leaves it (tab-actions.ts
   *  selectTab) — the saved-mark guard reads it. */
  function dirtyActiveTab(paneManager: ReturnType<typeof setup>["paneManager"], rootId: string, entry: FSEntry) {
    const pane = paneManager.activePane();
    const id = pane.tabs.openTab(entry, rootId);
    pane.setSelectedFile(entry);
    pane.setSelectedRootId(rootId);
    pane.setEditorContent(`edited ${entry.name}`);
    pane.setSavedContent(`on disk ${entry.name}`);
    flush();
    return id;
  }

  it("close-all with one dirty tab asks with exactly that tab; Save and close writes it, then closes", async () => {
    const { folder, roots, paneManager } = setup();
    await openRoot(folder, "/notes");
    const pane = paneManager.activePane();
    dirtyActiveTab(paneManager, "/notes", alpha);
    // A clean sibling tab must not appear in the prompt.
    const betaId = pane.tabs.openTab(beta, "/notes", { background: true });
    pane.tabs.updateTabContent(betaId, { editorContent: "beta", savedContent: "beta" });
    promptChoice = "confirm";

    flush();
    const closing = folder.requestCloseAllRoots();
    await settle();

    // The prompt carries exactly the dirty tab — identity, destination and
    // the buffer content the save must write.
    expect(promptCalls).toHaveLength(1);
    expect(promptCalls[0]).toEqual([{
      rootId: "/notes",
      rootName: "notes",
      filePath: "alpha.md",
      fileName: "alpha.md",
      path: "/notes/alpha.md",
      content: "edited alpha.md",
    }]);

    // The write lands before any close: while it is still pending, nothing
    // has closed yet (order, not just final state).
    expect(writeFileCalls).toEqual([{ path: "/notes/alpha.md", content: "edited alpha.md" }]);
    expect(roots().size).toBe(1);

    resolveWrite!();
    await closing;
    flush();

    expect(roots().size).toBe(0);
    expect(JSON.parse(localStorage.getItem(OPEN_ROOTS_KEY)!)).toEqual([]);
    // The closed root's tabs went with it (onRootClosed → closeTabsByRoot).
    flush();
    expect(pane.tabs.tabs()).toHaveLength(0);
  });

  it("Discard closes every root without writing", async () => {
    const { folder, roots, paneManager } = setup();
    await openRoot(folder, "/notes");
    dirtyActiveTab(paneManager, "/notes", alpha);
    promptChoice = "deny";

    flush();
    await folder.requestCloseAllRoots();

    expect(promptCalls).toHaveLength(1);
    expect(promptCalls[0].map((tab) => tab.fileName)).toEqual(["alpha.md"]);
    expect(writeFileCalls).toEqual([]);
    expect(roots().size).toBe(0);
  });

  it.each(["one folder", "all of them"])("after Discard on closing %s, a tab opened again has the text of the disk (MRK-165)", async (which) => {
    const { folder, paneManager } = setup();
    await openRoot(folder, "/notes");
    dirtyActiveTab(paneManager, "/notes", alpha);
    promptChoice = "deny";

    flush();
    await (which === "one folder" ? folder.requestCloseRoot("/notes") : folder.requestCloseAllRoots());

    expect(paneManager.activePane().tabs.reopenClosedTab()?.editorContent).toBe("on disk alpha.md");
  });

  it("Cancel closes nothing", async () => {
    const { folder, roots, paneManager } = setup();
    await openRoot(folder, "/notes");
    dirtyActiveTab(paneManager, "/notes", alpha);
    promptChoice = "cancel";

    flush();
    await folder.requestCloseAllRoots();

    expect(promptCalls).toHaveLength(1);
    expect(writeFileCalls).toEqual([]);
    expect(roots().size).toBe(1);
    // The persisted inventory still holds the root.
    expect(JSON.parse(localStorage.getItem(OPEN_ROOTS_KEY)!)).toEqual([{ id: "/notes", path: "/notes" }]);
  });

  it("asks nothing when no tab is unsaved: close-all closes directly", async () => {
    const { folder, roots, paneManager } = setup();
    await openRoot(folder, "/notes");
    const pane = paneManager.activePane();
    pane.tabs.openTab(alpha, "/notes");
    pane.setEditorContent("alpha");
    pane.setSavedContent("alpha");

    flush();
    await folder.requestCloseAllRoots();

    expect(promptCalls).toEqual([]);
    expect(writeFileCalls).toEqual([]);
    expect(roots().size).toBe(0);
  });

  it("warns for the dirty tab of the closed root in the other split pane too — the close takes it from every pane", async () => {
    const { folder, roots, paneManager } = setup(2);
    await openRoot(folder, "/notes");
    const other = paneManager.panes()[1];
    // Round 2 (the F2 sweep): the close takes the roots' tabs from EVERY
    // pane, so the scan reads every pane — a dirty tab dormant in the other
    // pane is listed, written and closed with the root; it is no longer left
    // behind unasked.
    other.tabs.openTab(alpha, "/notes");
    const dormantId = other.tabs.openTab(beta, "/notes", { background: true });
    other.tabs.updateTabContent(dormantId, { editorContent: "edited beta.md", savedContent: "on disk beta.md" });
    promptChoice = "confirm";

    flush();
    const closing = folder.requestCloseAllRoots();
    await settle();
    expect(promptCalls).toHaveLength(1);
    expect(promptCalls[0].map((tab) => tab.fileName)).toEqual(["beta.md"]);
    expect(writeFileCalls).toEqual([{ path: "/notes/beta.md", content: "edited beta.md" }]);

    resolveWrite!();
    await closing;
    flush();

    expect(roots().size).toBe(0);
    // The other pane's tabs went with the root: the dormant one was written
    // first, and no tab of the closed root survives anywhere.
    flush();
    expect(other.tabs.getTab(dormantId)).toBeUndefined();
    flush();
    expect(other.tabs.tabs()).toHaveLength(0);
  });

  it("a failed save keeps the root open and reports the error", async () => {
    const { folder, roots, paneManager } = setup();
    await openRoot(folder, "/notes");
    dirtyActiveTab(paneManager, "/notes", alpha);
    promptChoice = "confirm";
    failWrite = true;

    flush();
    expect(await folder.requestCloseRoot("/notes")).toBe(false);
    expect(roots().size).toBe(1);
    expect(saveFailures).toHaveLength(1);
    expect(saveFailures[0].tab.fileName).toBe("alpha.md");
    expect(saveFailures[0].error).toBeInstanceOf(Error);
    // Nothing closed: the tab is still there, still dirty.
    const pane = paneManager.activePane();
    flush();
    expect(pane.tabs.findTabByFile("alpha.md", "/notes")).toBeDefined();
    flush();
    expect(pane.editorContent()).not.toBe(pane.savedContent());
  });

  it("Close Workspace of one root lists only its tabs and leaves the other root open", async () => {
    const { folder, roots, paneManager } = setup();
    await openRoot(folder, "/notes");
    await openRoot(folder, "/plans");
    const pane = paneManager.activePane();
    dirtyActiveTab(paneManager, "/notes", alpha);
    const plansId = pane.tabs.openTab(roadmap, "/plans", { background: true });
    pane.tabs.updateTabContent(plansId, { editorContent: "edited roadmap.md", savedContent: "on disk roadmap.md" });
    promptChoice = "confirm";

    flush();
    const closing = folder.requestCloseRoot("/notes");
    await settle();
    resolveWrite!();
    expect(await closing).toBe(true);

    expect(promptCalls).toHaveLength(1);
    expect(promptCalls[0].map((tab) => tab.rootId)).toEqual(["/notes"]);
    expect(writeFileCalls).toEqual([{ path: "/notes/alpha.md", content: "edited alpha.md" }]);
    expect(Array.from(roots().keys())).toEqual(["/plans"]);
  });

  it("treats a tab still needing its load as clean — no prompt", async () => {
    const { folder, roots, paneManager } = setup();
    await openRoot(folder, "/notes");
    const pane = paneManager.activePane();
    pane.tabs.openTab(alpha, "/notes");
    // A tab still needing its load (a reopened one) carries stale records:
    // its buffer is not loaded, so there are no in-memory edits to lose.
    // Dormant, so a dirty scan consults the record — where the staleness
    // lives — rather than the live pane buffer.
    const staleId = pane.tabs.openTab(beta, "/notes", { background: true });
    pane.tabs.updateTabContent(staleId, { editorContent: "stale", savedContent: "on disk beta.md", needsLoad: true });

    flush();
    await folder.requestCloseAllRoots();

    expect(promptCalls).toEqual([]);
    expect(roots().size).toBe(0);
  });

  it("closes nothing when dirty tabs exist but no prompt is wired", async () => {
    // A host that cannot ask must not close silently — discarding unsaved
    // edits is the defect MRK-108 fixes.
    let roots = new Map<string, string>([["/notes", "/notes"]]);
    const paneManager = createPaneManager();
    const folder = createFolder({
      rootPaths: () => roots,
      setRootPaths: ((value: Map<string, string> | ((previous: Map<string, string>) => Map<string, string>)) => {
        roots = typeof value === "function" ? value(roots) : value;
        return roots;
      }) as never,
      state: makeState(paneManager),
      watcher,
    });
    dirtyActiveTab(paneManager, "/notes", alpha);

    flush();
    expect(await folder.requestCloseRoot("/notes")).toBe(false);
    expect(roots.size).toBe(1);
    expect(writeFileCalls).toEqual([]);
  });

  // ── MRK-108 fix round 1 (review F1–F4, F6): save everything first, then
  // close; no races. Each test drives the real close path with the fake file
  // API above, controlling every write.

  it("close-all writes every listed tab before closing any root — a later write failure closes nothing and names the file", async () => {
    const { folder, roots, paneManager } = setup();
    await openRoot(folder, "/notes");
    await openRoot(folder, "/plans");
    const pane = paneManager.activePane();
    const alphaId = dirtyActiveTab(paneManager, "/notes", alpha);
    const plansId = pane.tabs.openTab(roadmap, "/plans", { background: true });
    pane.tabs.updateTabContent(plansId, { editorContent: "edited roadmap.md", savedContent: "on disk roadmap.md" });
    promptChoice = "confirm";

    // Every write parks in a deferred the test settles one at a time.
    const writes: Array<{ path: string; settle: (ok: boolean) => void }> = [];
    writeHook = (path) => new Promise<void>((resolve, reject) => {
      writes.push({ path, settle: (ok) => (ok ? resolve() : reject(new Error("disk full"))) });
    });

    flush();
    const closing = folder.requestCloseAllRoots();
    await settle();
    expect(promptCalls).toHaveLength(1);
    expect(promptCalls[0].map((tab) => tab.path)).toEqual(["/notes/alpha.md", "/plans/roadmap.md"]);
    // The first write is pending: NOTHING closed yet (order, not final state).
    expect(writeFileCalls).toEqual([{ path: "/notes/alpha.md", content: "edited alpha.md" }]);
    expect(Array.from(roots().keys())).toEqual(["/notes", "/plans"]);

    // The first write lands; the second is issued — every listed tab is
    // written before any close — and then fails. Still nothing closes.
    writes[0].settle(true);
    await settle();
    expect(writeFileCalls.map((call) => call.path)).toEqual(["/notes/alpha.md", "/plans/roadmap.md"]);
    expect(Array.from(roots().keys())).toEqual(["/notes", "/plans"]);

    writes[1].settle(false);
    await closing;
    flush();

    // No root closed, inventory untouched, and the failure names the file.
    expect(Array.from(roots().keys())).toEqual(["/notes", "/plans"]);
    expect(JSON.parse(localStorage.getItem(OPEN_ROOTS_KEY)!)).toEqual([
      { id: "/notes", path: "/notes" },
      { id: "/plans", path: "/plans" },
    ]);
    expect(saveFailures).toHaveLength(1);
    expect(saveFailures[0].tab.fileName).toBe("roadmap.md");
    expect(saveFailures[0].tab.path).toBe("/plans/roadmap.md");
    expect(saveFailures[0].error).toBeInstanceOf(Error);
    // No tab was closed anywhere; the written tab keeps its (now clean)
    // record, the failed one its dirty buffer.
    flush();
    expect(pane.tabs.getTab(alphaId)).toBeDefined();
    flush();
    expect(pane.tabs.getTab(plansId)).toBeDefined();
    flush();
    expect(pane.savedContent()).toBe("edited alpha.md");
    flush();
    expect(pane.tabs.getTab(plansId)!.editorContent).not.toBe(pane.tabs.getTab(plansId)!.savedContent);
  });

  it("switching split panes while a save is pending closes the roots' tabs in every pane — by root, live, never a stored pane", async () => {
    const { folder, roots, paneManager } = setup(2);
    await openRoot(folder, "/notes");
    const first = paneManager.panes()[0];
    const second = paneManager.panes()[1];
    const alphaId = dirtyActiveTab(paneManager, "/notes", alpha);
    // A clean tab of the same root in the other pane: the round-2 close takes
    // the roots' tabs from every current pane (step 4), so it goes with the
    // root too — the close reads the LIVE pane list, so no pane switch can
    // redirect it (round-1 F2: the stored-pane close closed the wrong pane).
    const secondId = second.tabs.openTab(beta, "/notes", { background: true });
    promptChoice = "confirm";

    flush();
    const closing = folder.requestCloseAllRoots();
    await settle();
    expect(writeFileCalls).toEqual([{ path: "/notes/alpha.md", content: "edited alpha.md" }]);
    // The user flips the split focus WHILE the write is pending.
    paneManager.setActivePane(1);
    resolveWrite!();
    await closing;
    flush();

    expect(roots().size).toBe(0);
    // Every pane's tabs of the closed root went with it: the scanned pane's
    // listed tab and the pane the user switched to alike.
    flush();
    expect(first.tabs.getTab(alphaId)).toBeUndefined();
    flush();
    expect(second.tabs.getTab(secondId)).toBeUndefined();
  });

  it("typing during a pending save re-prompts with the new content instead of closing the newer buffer", async () => {
    const { folder, roots, paneManager } = setup();
    await openRoot(folder, "/notes");
    const pane = paneManager.activePane();
    const alphaId = dirtyActiveTab(paneManager, "/notes", alpha);
    promptChoice = "confirm";

    flush();
    const closing = folder.requestCloseAllRoots();
    await settle();
    expect(writeFileCalls).toEqual([{ path: "/notes/alpha.md", content: "edited alpha.md" }]);

    // Typing during the pending write: the live buffer moves past what was
    // written. The re-prompt must not close anything either.
    pane.setEditorContent("edited alpha.md v2");
    promptChoice = "cancel";
    resolveWrite!();
    await closing;
    flush();

    // Nothing closed, and the prompt came back listing the NEW content.
    expect(promptCalls).toHaveLength(2);
    expect(promptCalls[1]).toEqual([{ ...promptCalls[0][0], content: "edited alpha.md v2" }]);
    expect(roots().size).toBe(1);
    flush();
    expect(pane.tabs.getTab(alphaId)).toBeDefined();
    flush();
    expect(pane.editorContent()).toBe("edited alpha.md v2");
  });

  it("an autosave completing after a tab switch updates the saved tab's record — the close scan lists nothing", async () => {
    const { folder, roots, paneManager } = setup();
    await openRoot(folder, "/notes");
    const pane = paneManager.activePane();
    const alphaId = pane.tabs.openTab(alpha, "/notes");
    pane.setSelectedFile(alpha);
    pane.setSelectedRootId("/notes");
    pane.setEditorContent("alpha edit");
    pane.setSavedContent("on disk alpha.md");
    const betaId = pane.tabs.openTab(beta, "/notes", { background: true });

    // Autosave fires 1s after the last edit and calls this same save
    // (file-autosave.ts: `void save().then(reindex)`); the write parks.
    flush();
    const saving = folder.handleEditorSave();
    await settle();
    expect(writeFileCalls).toEqual([{ path: "/notes/alpha.md", content: "alpha edit" }]);

    // The user switches tabs while the write is pending: the switch flushes
    // the live buffer into alpha's record (create-tab-store.ts activateTab →
    // snapshotActiveTab) and beta becomes the live document.
    pane.tabs.activateTab(betaId);

    resolveWrite!();
    await saving;
    flush();

    // The record of the tab the save wrote — active or not — now says the
    // content is on disk.
    flush();
    expect(pane.tabs.getTab(alphaId)).toMatchObject({
      editorContent: "alpha edit",
      savedContent: "alpha edit",
    });

    // The workspace-close scan reads that record: no unsaved tab, no prompt,
    // the close proceeds directly.
    flush();
    await folder.requestCloseAllRoots();
    expect(promptCalls).toEqual([]);
    expect(roots().size).toBe(0);
  });

  it("groups the prompt by root identity: two roots both named notes are two groups labelled by path", () => {
    const tabs: UnsavedRootTab[] = [
      { rootId: "/a/notes", rootName: "notes", filePath: "alpha.md", fileName: "alpha.md", path: "/a/notes/alpha.md", content: "x" },
      { rootId: "/b/notes", rootName: "notes", filePath: "beta.md", fileName: "beta.md", path: "/b/notes/beta.md", content: "y" },
    ];
    const rootPathsOf = new Map([["/a/notes", "/a/notes"], ["/b/notes", "/b/notes"]]);
    // Keyed by identity: the two roots stay two groups, and the colliding
    // name gives way to the distinguishing path.
    expect(groupUnsavedRootTabs(tabs, (rootId) => rootPathsOf.get(rootId))).toEqual([
      { label: "/a/notes", files: "alpha.md" },
      { label: "/b/notes", files: "beta.md" },
    ]);
  });

  it("keeps distinct root names as the group labels", () => {
    const tabs: UnsavedRootTab[] = [
      { rootId: "/a/notes", rootName: "notes", filePath: "alpha.md", fileName: "alpha.md", path: "/a/notes/alpha.md", content: "x" },
      { rootId: "/b/plans", rootName: "plans", filePath: "roadmap.md", fileName: "roadmap.md", path: "/b/plans/roadmap.md", content: "y" },
    ];
    expect(groupUnsavedRootTabs(tabs, () => undefined)).toEqual([
      { label: "notes", files: "alpha.md" },
      { label: "plans", files: "roadmap.md" },
    ]);
    // One group lists its files without a label prefix (the dialog's shape).
    expect(groupUnsavedRootTabs(tabs.slice(0, 1))).toEqual([
      { label: "notes", files: "alpha.md" },
    ]);
  });

  // ── MRK-135: inside a group, the list is formatUnsavedTabList's — one
  // entry per file identity, same-named files told apart by their parent
  // folder — so Discard never drops two `notes.md` the user cannot name.

  it("MRK-135: two same-named files of one workspace get two different entries, each naming its folder", () => {
    const tabs: UnsavedRootTab[] = [
      { rootId: "/ws", rootName: "ws", filePath: "a/notes.md", fileName: "notes.md", path: "/ws/a/notes.md", content: "x" },
      { rootId: "/ws", rootName: "ws", filePath: "b/notes.md", fileName: "notes.md", path: "/ws/b/notes.md", content: "y" },
    ];
    const groups = groupUnsavedRootTabs(tabs);
    expect(groups).toHaveLength(1);
    // The oracle is what the dialog shows: two DIFFERENT entries, each with
    // its parent folder — never the bare "notes.md, notes.md" of 616d82d.
    expect(groups[0]!.files).toBe("notes.md — a, notes.md — b");
    const entries = groups[0]!.files.split(", ");
    expect(entries).toHaveLength(2);
    expect(entries[0]).not.toBe(entries[1]);
  });

  it("MRK-135: the same file open in two panes (twins) is one entry, not two", () => {
    const twin = { rootId: "/ws", rootName: "ws", filePath: "notes.md", fileName: "notes.md", path: "/ws/notes.md", content: "x" };
    const groups = groupUnsavedRootTabs([twin, { ...twin }]);
    expect(groups).toHaveLength(1);
    // One file identity — the two panes' tabs are the same write, so the
    // list holds one entry, not "notes.md, notes.md".
    expect(groups[0]!.files).toBe("notes.md");
    expect(groups[0]!.files.split(", ")).toHaveLength(1);
  });

  // ── MRK-108 fix round 2 (review F1–F3, second pass): the close is decided
  // on the state AFTER the saves. One test per review probe; every one drives
  // the real close path (requestCloseAllRoots / requestCloseRoot) with the
  // fake file API above controlling each write.

  it("round 2 F1a: a tab clean at scan time, edited during the write — nothing closes and the dialog lists it", async () => {
    const { folder, roots, paneManager } = setup();
    await openRoot(folder, "/notes");
    const pane = paneManager.activePane();
    dirtyActiveTab(paneManager, "/notes", alpha);
    // A CLEAN sibling: absent from the first scan's list — but an edit of its
    // buffer during the pending write must still stop the close (F1).
    const betaId = pane.tabs.openTab(beta, "/notes", { background: true });
    pane.tabs.updateTabContent(betaId, { editorContent: "beta", savedContent: "beta" });
    promptChoice = "confirm";

    flush();
    const closing = folder.requestCloseAllRoots();
    await settle();
    expect(promptCalls).toHaveLength(1);
    expect(promptCalls[0].map((tab) => tab.fileName)).toEqual(["alpha.md"]);

    // Typing on the clean sibling while the write is pending: the editor's
    // live buffer belongs to the active tab, so activate it and edit.
    pane.tabs.activateTab(betaId);
    pane.setEditorContent("beta edited during the write");
    promptChoice = "cancel";
    resolveWrite!();
    await closing;
    flush();

    // Nothing closed, and the FINAL scan listed the sibling with its new
    // buffer — the close is decided on the state after the save.
    expect(promptCalls).toHaveLength(2);
    expect(promptCalls[1]).toEqual([{
      rootId: "/notes",
      rootName: "notes",
      filePath: "beta.md",
      fileName: "beta.md",
      path: "/notes/beta.md",
      content: "beta edited during the write",
    }]);
    expect(roots().size).toBe(1);
    // The sibling was never written: its buffer is intact, still open.
    expect(writeFileCalls).toHaveLength(1);
    flush();
    expect(pane.tabs.getTab(betaId)).toBeDefined();
    flush();
    expect(pane.editorContent()).toBe("beta edited during the write");
  });

  it("round 2 F1b: a tab edited during the second write pass is caught too — the later checks are never narrowed to the last list", async () => {
    const { folder, roots, paneManager } = setup();
    await openRoot(folder, "/notes");
    const pane = paneManager.activePane();
    dirtyActiveTab(paneManager, "/notes", alpha);
    // A clean third tab: in NO write list, but editable during a pass — the
    // round-1 recheck narrowed to `changed`/the written tabs and missed it.
    const gammaId = pane.tabs.openTab(roadmap, "/notes", { background: true });
    pane.tabs.updateTabContent(gammaId, { editorContent: "roadmap", savedContent: "roadmap" });
    promptChoice = "confirm";

    // Every write parks in a deferred the test settles one at a time.
    const writes: Array<{ path: string; settle: () => void }> = [];
    writeHook = (path) => new Promise<void>((resolve) => {
      writes.push({ path, settle: resolve });
    });

    flush();
    const closing = folder.requestCloseAllRoots();
    await settle();
    expect(promptCalls).toHaveLength(1);
    expect(promptCalls[0].map((tab) => tab.fileName)).toEqual(["alpha.md"]);

    // Typing during pass 1: alpha's buffer moves past what was written, so
    // the final scan re-prompts and the re-prompt confirms pass 2.
    pane.setEditorContent("edited alpha.md v2");
    writes[0].settle();
    await settle();
    expect(writeFileCalls).toEqual([
      { path: "/notes/alpha.md", content: "edited alpha.md" },
      { path: "/notes/alpha.md", content: "edited alpha.md v2" },
    ]);
    expect(promptCalls).toHaveLength(2);
    expect(promptCalls[1][0].content).toBe("edited alpha.md v2");

    // During pass 2 (which lists only alpha), the clean sibling is edited.
    pane.tabs.activateTab(gammaId);
    pane.setEditorContent("roadmap edited during pass two");
    promptChoice = "cancel";
    writes[1].settle();
    await closing;
    flush();

    // The final scan after pass 2 reads EVERY root tab, not just pass 2's:
    // the sibling comes back to the prompt with its new content.
    expect(promptCalls).toHaveLength(3);
    expect(promptCalls[2].map((tab) => tab.fileName)).toEqual(["roadmap.md"]);
    expect(promptCalls[2][0].content).toBe("roadmap edited during pass two");
    expect(roots().size).toBe(1);
    expect(writeFileCalls).toHaveLength(2);
    flush();
    expect(pane.tabs.getTab(gammaId)).toBeDefined();
    flush();
    expect(pane.editorContent()).toBe("roadmap edited during pass two");
  });

  it("round 2 F2a: the scanned pane collapses during the write — after a clean final scan the root's tabs are gone from the survivor", async () => {
    const { folder, roots, paneManager } = setup(2);
    // Scan the RIGHT pane — the one a collapse discards — by making it active.
    paneManager.setActivePane(1);
    await openRoot(folder, "/notes");
    const scanned = paneManager.panes()[1];
    dirtyActiveTab(paneManager, "/notes", alpha);
    promptChoice = "confirm";

    flush();
    const closing = folder.requestCloseAllRoots();
    await settle();
    expect(promptCalls).toHaveLength(1);
    expect(promptCalls[0].map((tab) => tab.fileName)).toEqual(["alpha.md"]);
    expect(writeFileCalls).toEqual([{ path: "/notes/alpha.md", content: "edited alpha.md" }]);

    // The scanned pane collapses WHILE the write is pending: its tabs merge
    // into the survivor (pane 0) and its store is detached. The user then
    // re-splits before the close publishes — the survivor is no longer the
    // active pane, so the publish-time direct-close fallback (onRootClosed
    // sweeps the pane active at publish) cannot rescue a stored-pane close:
    // the assertion below pins the gesture's own all-pane close.
    paneManager.collapseRightPane();
    flush();
    paneManager.splitFromActive();
    flush();
    expect(paneManager.panes()).toHaveLength(2);
    const survivor = paneManager.panes()[0];
    flush();
    expect(survivor.tabs.findTabByFile("alpha.md", "/notes")).toBeDefined();

    resolveWrite!();
    await closing;
    flush();

    // Clean final scan → the snapshot root's tabs closed in EVERY current
    // pane: the survivor no longer holds them (round-1 F2: a close pinned to
    // the detached store left them behind).
    expect(roots().size).toBe(0);
    flush();
    expect(survivor.tabs.findTabByFile("alpha.md", "/notes")).toBeUndefined();
    expect(scanned.tabs.isSessionDiscarded()).toBe(true);
  });

  it("round 2 F2b: the other pane collapses and merges a dirty tab — nothing closes and the dialog lists it", async () => {
    const { folder, roots, paneManager } = setup(2);
    await openRoot(folder, "/notes");
    const first = paneManager.panes()[0];
    const second = paneManager.panes()[1];
    dirtyActiveTab(paneManager, "/notes", alpha);
    // A CLEAN tab of the root dormant in the OTHER pane: the first scan's
    // list does not carry it — until the collapse merges a dirty buffer in.
    const betaId = second.tabs.openTab(beta, "/notes", { background: true });
    promptChoice = "confirm";

    flush();
    const closing = folder.requestCloseAllRoots();
    await settle();
    expect(promptCalls).toHaveLength(1);
    expect(promptCalls[0].map((tab) => tab.fileName)).toEqual(["alpha.md"]);

    // The other pane's tab is edited while the write is pending, then that
    // pane collapses and merges the dirty buffer into the scanned pane.
    second.tabs.activateTab(betaId);
    second.setEditorContent("beta edited in the other pane");
    flush();
    paneManager.collapseRightPane();
    promptChoice = "cancel";
    resolveWrite!();
    await closing;
    flush();

    // The final scan reads the survivor's live state: the merged tab is
    // dirty, so nothing closes and the dialog comes back listing it.
    expect(promptCalls).toHaveLength(2);
    expect(promptCalls[1].map((tab) => tab.fileName)).toEqual(["beta.md"]);
    expect(promptCalls[1][0].content).toBe("beta edited in the other pane");
    expect(roots().size).toBe(1);
    // The merged tab was never written: it survives, buffer intact.
    expect(writeFileCalls).toHaveLength(1);
    const merged = first.tabs.findTabByFile("beta.md", "/notes");
    expect(merged).toBeDefined();
    expect(merged!.editorContent).toBe("beta edited in the other pane");
  });

  it("round 2 F3: a workspace opened during the write stays open with its dirty tab untouched", async () => {
    const { folder, roots, paneManager } = setup();
    await openRoot(folder, "/notes");
    dirtyActiveTab(paneManager, "/notes", alpha);
    promptChoice = "confirm";

    flush();
    const closing = folder.requestCloseAllRoots();
    await settle();
    expect(writeFileCalls).toEqual([{ path: "/notes/alpha.md", content: "edited alpha.md" }]);

    // A NEW workspace opens while the first write is pending — it is not in
    // the gesture's snapshot of root ids.
    await openRoot(folder, "/plans");
    const pane = paneManager.activePane();
    const roadmapId = pane.tabs.openTab(roadmap, "/plans");
    pane.setSelectedFile(roadmap);
    pane.setSelectedRootId("/plans");
    // The tab's record carries the dirty pair (the store flushes the live
    // buffer into it on a tab switch; updateTabContent is the same write).
    pane.tabs.updateTabContent(roadmapId, {
      editorContent: "edited roadmap.md",
      savedContent: "on disk roadmap.md",
    });
    pane.setEditorContent("edited roadmap.md");
    pane.setSavedContent("on disk roadmap.md");

    resolveWrite!();
    await closing;
    flush();

    // Only the snapshot root closed. The new root stays open, its dirty tab
    // untouched: never scanned, never written, never closed (F3: the close
    // re-read the live root set and closed the newcomer unsaved).
    expect(Array.from(roots().keys())).toEqual(["/plans"]);
    expect(JSON.parse(localStorage.getItem(OPEN_ROOTS_KEY)!)).toEqual([{ id: "/plans", path: "/plans" }]);
    expect(writeFileCalls).toHaveLength(1);
    const plansTab = pane.tabs.findTabByFile("roadmap.md", "/plans");
    expect(plansTab).toBeDefined();
    expect(plansTab!.editorContent).toBe("edited roadmap.md");
    flush();
    expect(pane.editorContent()).toBe("edited roadmap.md");
  });

  it("round 3 F2: different duplicate buffers report a conflict and keep every buffer", async () => {
    const { folder, roots, paneManager } = setup();
    await openRoot(folder, "/notes");
    const pane = paneManager.activePane();
    const firstId = pane.tabs.openTab(alpha, "/notes");
    pane.setSelectedFile(alpha);
    pane.setSelectedRootId("/notes");
    pane.setEditorContent("first edit");
    pane.setSavedContent("first disk");
    const secondId = pane.tabs.openTab(alpha, "/notes");
    pane.tabs.updateTabContent(firstId, { editorContent: "first edit", savedContent: "first disk" });
    pane.tabs.updateTabContent(secondId, { editorContent: "second edit", savedContent: "second disk" });
    pane.setEditorContent("second edit");
    pane.setSavedContent("second disk");
    flush();
    expect(pane.tabs.tabs().filter((tab) => tab.filePath === "alpha.md")).toHaveLength(2);
    promptChoice = "confirm";
    writeHook = async () => { promptChoice = "cancel"; };

    flush();
    await folder.requestCloseAllRoots();

    expect(promptCalls).toHaveLength(1);
    expect(promptCalls[0]).toHaveLength(2);
    expect(writeFileCalls).toEqual([]);
    expect(saveFailures).toHaveLength(1);
    expect(saveFailures[0].tab.fileName).toBe("alpha.md");
    expect(saveFailures[0].error).toBeInstanceOf(Error);
    expect(roots().size).toBe(1);
    flush();
    expect(pane.tabs.getTab(firstId)!.editorContent).toBe("first edit");
    flush();
    expect(pane.tabs.getTab(secondId)!.editorContent).toBe("second edit");
    flush();
    expect(pane.editorContent()).toBe("second edit");
  });

  for (const entry of ["close all", "close workspace"] as const) {
    it(`review 2 F1 (${entry}): a duplicate still needing its load is not a conflict; the loaded edit is written`, async () => {
      const { folder, roots, paneManager } = setup();
      await openRoot(folder, "/notes");
      const pane = paneManager.activePane();
      // A restored duplicate that has not been read yet: no buffer to lose.
      const restoredId = pane.tabs.openTab(alpha, "/notes");
      pane.tabs.updateTabContent(restoredId, { editorContent: "", savedContent: "", needsLoad: true });
      const loadedId = pane.tabs.openTab(alpha, "/notes");
      pane.setSelectedFile(alpha);
      pane.setSelectedRootId("/notes");
      pane.tabs.updateTabContent(loadedId, { editorContent: "loaded edit", savedContent: "on disk" });
      pane.setEditorContent("loaded edit");
      pane.setSavedContent("on disk");
      flush();
      expect(pane.tabs.activeTabId()).toBe(loadedId);
      promptChoice = "confirm";
      writeHook = async () => {};

      flush();
      if (entry === "close all") await folder.requestCloseAllRoots();
      else expect(await folder.requestCloseRoot("/notes")).toBe(true);

      expect(promptCalls).toHaveLength(1);
      expect(saveFailures).toEqual([]);
      expect(writeFileCalls.map((call) => call.content)).toEqual(["loaded edit"]);
      expect(roots().size).toBe(0);
    });
  }

  it("round 3 F2: duplicate buffers in different panes also conflict without a write", async () => {
    const { folder, roots, paneManager } = setup(2);
    await openRoot(folder, "/notes");
    paneManager.setActivePane(0);
    const first = paneManager.panes()[0];
    const second = paneManager.panes()[1];
    const firstId = first.tabs.openTab(alpha, "/notes");
    first.setSelectedFile(alpha);
    first.setSelectedRootId("/notes");
    first.setEditorContent("first edit");
    first.setSavedContent("first disk");
    const secondId = second.tabs.openTab(alpha, "/notes");
    second.setSelectedFile(alpha);
    second.setSelectedRootId("/notes");
    second.setEditorContent("second edit");
    second.setSavedContent("second disk");
    first.tabs.updateTabContent(firstId, { editorContent: "first edit", savedContent: "first disk" });
    second.tabs.updateTabContent(secondId, { editorContent: "second edit", savedContent: "second disk" });
    flush();
    expect(first.tabs.getTab(firstId)).toBeDefined();
    flush();
    expect(second.tabs.getTab(secondId)).toBeDefined();
    promptChoice = "confirm";
    writeHook = async () => {};

    flush();
    await folder.requestCloseAllRoots();

    expect(promptCalls).toHaveLength(1);
    expect(promptCalls[0]).toHaveLength(2);
    expect(writeFileCalls).toEqual([]);
    expect(saveFailures).toHaveLength(1);
    expect(roots().size).toBe(1);
    flush();
    expect(first.tabs.getTab(firstId)!.editorContent).toBe("first edit");
    flush();
    expect(second.editorContent()).toBe("second edit");
  });

  it("round 3 F1: tabs opened during the pending root update keep their buffers", async () => {
    const { folder, roots, paneManager } = setup(2);
    await openRoot(folder, "/notes");
    paneManager.setActivePane(0);
    const first = paneManager.panes()[0];
    const second = paneManager.panes()[1];
    dirtyActiveTab(paneManager, "/notes", alpha);
    promptChoice = "confirm";
    writeHook = async () => {};
    restoreInvoke!();
    restoreInvoke = undefined;
    const started = Promise.withResolvers<void>();
    const hold = Promise.withResolvers<void>();
    const invokeSpy = spyOn(tauriIpc, "invoke").mockImplementation(async (command, args) => {
      if (command === "mcp_set_roots" && (args as { roots: unknown[] }).roots.length === 0) {
        started.resolve();
        await hold.promise;
      }
      return undefined as never;
    });
    try {
      flush();
      const closing = folder.requestCloseAllRoots();
      await started.promise;
      const activeFreshId = first.tabs.openTab(beta, "/notes");
      first.setSelectedFile(beta);
      first.setSelectedRootId("/notes");
      first.setEditorContent("active fresh edit");
      first.setSavedContent("active fresh disk");
      const otherFreshId = second.tabs.openTab(roadmap, "/notes");
      second.setSelectedFile(roadmap);
      second.setSelectedRootId("/notes");
      second.setEditorContent("other fresh edit");
      second.setSavedContent("other fresh disk");
      const cleanFreshId = second.tabs.openTab(beta, "/notes", { background: true });
      second.tabs.updateTabContent(cleanFreshId, { editorContent: "clean fresh", savedContent: "clean fresh" });
      const freshWrittenId = first.tabs.openTab(alpha, "/notes", { background: true });
      first.tabs.updateTabContent(freshWrittenId, { editorContent: "fresh clean alpha", savedContent: "fresh clean alpha" });
      hold.resolve();
      await closing;
      flush();

      expect(roots().size).toBe(0);
      flush();
      expect(first.tabs.getTab(activeFreshId)).toBeDefined();
      flush();
      expect(first.editorContent()).toBe("active fresh edit");
      flush();
      expect(second.tabs.getTab(otherFreshId)).toBeDefined();
      flush();
      expect(second.editorContent()).toBe("other fresh edit");
      flush();
      expect(second.tabs.getTab(cleanFreshId)).toBeUndefined();
      flush();
      expect(first.tabs.getTab(freshWrittenId)).toBeDefined();
      flush();
      expect(first.tabs.getTab(freshWrittenId)!.editorContent).toBe("fresh clean alpha");
    } finally {
      invokeSpy.mockRestore();
    }
  });

  it("collapse during a duplicate write keeps one close prompt and writes the shared buffer once", async () => {
    const { folder, roots, paneManager } = setup(2);
    await openRoot(folder, "/notes");
    paneManager.setActivePane(1);
    const left = paneManager.panes()[0];
    const right = paneManager.panes()[1];
    const firstId = right.tabs.openTab(alpha, "/notes");
    right.setSelectedFile(alpha);
    right.setSelectedRootId("/notes");
    right.setEditorContent("same edit");
    right.setSavedContent("first disk");
    const secondId = right.tabs.openTab(alpha, "/notes");
    right.tabs.updateTabContent(firstId, { editorContent: "same edit", savedContent: "first disk" });
    right.tabs.updateTabContent(secondId, { editorContent: "same edit", savedContent: "second disk" });
    right.setEditorContent("same edit");
    right.setSavedContent("second disk");
    flush();
    const closedBuffers = [
      right.tabs.getTab(firstId)!.editorContent,
      right.tabs.getTab(secondId)!.editorContent,
    ];
    promptChoice = "confirm";
    const writes: Array<{ path: string; content: string; resolve: () => void }> = [];
    let disk = "original";
    writeHook = (path, content) => new Promise<void>((resolve) => {
      writes.push({ path, content, resolve: () => { disk = content; resolve(); } });
    });

    flush();
    const closing = folder.requestCloseAllRoots();
    await settle();
    const firstWrite = writes[0];
    // The right pane is collapsed while the shared write is pending. Both
    // equal buffers merge into the survivor before that write completes.
    paneManager.collapseRightPane();
    firstWrite?.resolve();
    await settle();
    writes[1]?.resolve();
    await closing;
    flush();

    expect(writes).toHaveLength(1);
    expect(firstWrite).toMatchObject({ path: "/notes/alpha.md", content: "same edit" });
    expect(promptCalls).toHaveLength(1);
    expect(promptCalls[0]).toHaveLength(2);
    expect(roots().size).toBe(0);
    expect(closedBuffers).toEqual(["same edit", "same edit"]);
    expect(disk).toBe(closedBuffers[0]);
    expect(writeFileCalls).toEqual([{ path: "/notes/alpha.md", content: "same edit" }]);
    flush();
    expect(left.tabs.tabs()).toHaveLength(0);
  });

  it("symmetric collapse with the survivor written first keeps one close prompt", async () => {
    const { folder, roots, paneManager } = setup(2);
    await openRoot(folder, "/notes");
    const left = paneManager.panes()[0];
    const right = paneManager.panes()[1];
    const leftId = left.tabs.openTab(alpha, "/notes");
    left.setSelectedFile(alpha);
    left.setSelectedRootId("/notes");
    left.setEditorContent("same edit");
    left.setSavedContent("left disk");
    left.tabs.updateTabContent(leftId, { editorContent: "same edit", savedContent: "left disk" });
    paneManager.setActivePane(1);
    const rightId = right.tabs.openTab(alpha, "/notes");
    right.setSelectedFile(alpha);
    right.setSelectedRootId("/notes");
    right.setEditorContent("same edit");
    right.setSavedContent("right disk");
    right.tabs.updateTabContent(rightId, { editorContent: "same edit", savedContent: "right disk" });
    flush();
    const closedBuffers = [
      left.tabs.getTab(leftId)!.editorContent,
      right.tabs.getTab(rightId)!.editorContent,
    ];
    promptChoice = "confirm";
    const writes: Array<{ path: string; content: string; resolve: () => void }> = [];
    let disk = "original";
    writeHook = (path, content) => new Promise<void>((resolve) => {
      writes.push({ path, content, resolve: () => { disk = content; resolve(); } });
    });

    flush();
    const closing = folder.requestCloseAllRoots();
    await settle();
    const firstWrite = writes[0];
    paneManager.collapseRightPane();
    firstWrite?.resolve();
    await settle();
    writes[1]?.resolve();
    await closing;
    flush();

    expect(writes).toHaveLength(1);
    expect(firstWrite).toMatchObject({ path: "/notes/alpha.md", content: "same edit" });
    expect(promptCalls).toHaveLength(1);
    expect(promptCalls[0]).toHaveLength(2);
    expect(roots().size).toBe(0);
    expect(closedBuffers).toEqual(["same edit", "same edit"]);
    expect(disk).toBe(closedBuffers[0]);
    expect(writeFileCalls).toEqual([{ path: "/notes/alpha.md", content: "same edit" }]);
    flush();
    expect(left.tabs.tabs()).toHaveLength(0);
  });

  it("REVIEW PROBE: a conflict does not block a different dirty file's write", async () => {
    const { folder, roots, paneManager } = setup();
    await openRoot(folder, "/notes");
    const pane = paneManager.activePane();
    const firstId = pane.tabs.openTab(alpha, "/notes");
    pane.setSelectedFile(alpha);
    pane.setSelectedRootId("/notes");
    pane.setEditorContent("first edit");
    pane.setSavedContent("first disk");
    const secondId = pane.tabs.openTab(alpha, "/notes");
    pane.tabs.updateTabContent(firstId, { editorContent: "first edit", savedContent: "first disk" });
    pane.tabs.updateTabContent(secondId, { editorContent: "second edit", savedContent: "second disk" });
    pane.setEditorContent("second edit");
    pane.setSavedContent("second disk");
    const betaId = pane.tabs.openTab(beta, "/notes", { background: true });
    pane.tabs.updateTabContent(betaId, { editorContent: "edited beta.md", savedContent: "on disk beta.md" });
    promptChoice = "confirm";
    writeHook = async () => {};

    flush();
    await folder.requestCloseAllRoots();

    expect(writeFileCalls).toEqual([{ path: "/notes/beta.md", content: "edited beta.md" }]);
    expect(saveFailures).toHaveLength(1);
    expect(saveFailures[0].tab.fileName).toBe("alpha.md");
    expect(roots().size).toBe(1);
    flush();
    expect(pane.tabs.getTab(firstId)!.editorContent).toBe("first edit");
    flush();
    expect(pane.tabs.getTab(secondId)!.editorContent).toBe("second edit");
    flush();
    expect(pane.tabs.getTab(betaId)!.savedContent).toBe("edited beta.md");
  });

  it("REVIEW PROBE: equal dirty duplicate buffers are written once and close", async () => {
    const { folder, roots, paneManager } = setup();
    await openRoot(folder, "/notes");
    const pane = paneManager.activePane();
    const firstId = pane.tabs.openTab(alpha, "/notes");
    pane.setSelectedFile(alpha);
    pane.setSelectedRootId("/notes");
    pane.setEditorContent("same edit");
    pane.setSavedContent("first disk");
    const secondId = pane.tabs.openTab(alpha, "/notes");
    pane.tabs.updateTabContent(firstId, { editorContent: "same edit", savedContent: "first disk" });
    pane.tabs.updateTabContent(secondId, { editorContent: "same edit", savedContent: "second disk" });
    pane.setEditorContent("same edit");
    pane.setSavedContent("second disk");
    promptChoice = "confirm";
    let disk = "original";
    writeHook = async (_path, content) => { disk = content; };

    flush();
    await folder.requestCloseAllRoots();

    expect(writeFileCalls).toEqual([{ path: "/notes/alpha.md", content: "same edit" }]);
    expect(disk).toBe("same edit");
    expect(promptCalls).toHaveLength(1);
    expect(promptCalls[0]).toHaveLength(2);
    expect(roots().size).toBe(0);
  });

  it("REVIEW PROBE: a clean twin cannot be overwritten by the other buffer", async () => {
    const { folder, roots, paneManager } = setup();
    await openRoot(folder, "/notes");
    const pane = paneManager.activePane();
    const firstId = pane.tabs.openTab(alpha, "/notes");
    pane.setSelectedFile(alpha);
    pane.setSelectedRootId("/notes");
    pane.setEditorContent("clean buffer");
    pane.setSavedContent("clean buffer");
    const secondId = pane.tabs.openTab(alpha, "/notes");
    pane.tabs.updateTabContent(firstId, { editorContent: "clean buffer", savedContent: "clean buffer" });
    pane.tabs.updateTabContent(secondId, { editorContent: "dirty buffer", savedContent: "old disk" });
    pane.setEditorContent("dirty buffer");
    pane.setSavedContent("old disk");
    promptChoice = "confirm";
    writeHook = async () => {};

    flush();
    await folder.requestCloseAllRoots();

    expect(writeFileCalls).toEqual([]);
    expect(saveFailures).toHaveLength(1);
    expect(saveFailures[0].tab.fileName).toBe("alpha.md");
    expect(roots().size).toBe(1);
    flush();
    expect(pane.tabs.getTab(firstId)!.editorContent).toBe("clean buffer");
    flush();
    expect(pane.tabs.getTab(secondId)!.editorContent).toBe("dirty buffer");
  });

  it("REVIEW PROBE: an edit back to the old saved text during the write returns to the prompt", async () => {
    const { folder, roots, paneManager } = setup();
    await openRoot(folder, "/notes");
    const pane = paneManager.activePane();
    const firstId = pane.tabs.openTab(alpha, "/notes");
    pane.setSelectedFile(alpha);
    pane.setSelectedRootId("/notes");
    pane.setEditorContent("same edit");
    pane.setSavedContent("first disk");
    const secondId = pane.tabs.openTab(alpha, "/notes");
    pane.tabs.updateTabContent(firstId, { editorContent: "same edit", savedContent: "first disk" });
    pane.tabs.updateTabContent(secondId, { editorContent: "same edit", savedContent: "second disk" });
    pane.setEditorContent("same edit");
    pane.setSavedContent("second disk");
    promptChoice = "confirm";
    const writes: Array<{ content: string; resolve: () => void }> = [];
    let disk = "original";
    writeHook = (_path, content) => new Promise<void>((resolve) => {
      writes.push({ content, resolve: () => { disk = content; resolve(); } });
    });

    flush();
    const closing = folder.requestCloseAllRoots();
    await settle();
    const firstWrite = writes[0];
    // The active twin is edited to the content its own old saved record says
    // is on disk while the shared write is still pending.
    pane.setEditorContent("second disk");
    promptChoice = "cancel";
    firstWrite?.resolve();
    await settle();
    writes[1]?.resolve();
    await closing;
    flush();

    expect(writes).toHaveLength(1);
    expect(disk).toBe("same edit");
    expect(writeFileCalls).toEqual([{ path: "/notes/alpha.md", content: "same edit" }]);
    expect(promptCalls).toHaveLength(2);
    expect(promptCalls[1]?.[0]?.content).toBe("second disk");
    expect(roots().size).toBe(1);
    flush();
    expect(pane.editorContent()).toBe("second disk");
  });
});

// MRK-170. The app runs the browser build of Solid, where a signal written in
// this turn still reads its old value until the flush; `bun test` loads the
// server build, where a write is visible at once and the defect cannot happen.
// So the last test of the file runs this block again with the browser build.
describe("MRK-170 — closing every folder never empties a file", () => {
  const file = (path: string): FSEntry => ({ kind: "file", name: path, path });
  const notes = file("notes.md");
  let holdRegistry: () => void;
  let releaseRegistry: () => void;
  let restoreInvoke: () => void;

  beforeEach(() => {
    failWrite = false;
    writeHook = async () => {};
    readTreeFor = async () => [];
    let held: Promise<void> | undefined;
    releaseRegistry = () => {};
    const invokeSpy = spyOn(tauriIpc, "invoke").mockImplementation((async () => { await held; }) as never);
    restoreInvoke = () => invokeSpy.mockRestore();
    holdRegistry = () => {
      const gate = Promise.withResolvers<void>();
      held = gate.promise;
      releaseRegistry = gate.resolve;
    };
  });

  afterEach(() => {
    releaseRegistry();
    restoreInvoke();
  });

  /** Folders open, one pane or two, each tab selection starting its pending
   *  read the way the host does. */
  async function setup({ folders = ["/a", "/b"], split = false, choice = "cancel" as "confirm" | "deny" | "cancel" } = {}) {
    const prompts: string[][] = [];
    const paneManager = createPaneManager({
      onTabSelected: (pane, tab) => { pane.setLoading(tab?.needsLoad ?? false); },
    });
    if (split) paneManager.splitFromActive();
    flush();
    paneManager.setActivePane(0);
    let roots = new Map<string, string>();
    const folder = createFolder({
      rootPaths: () => roots,
      setRootPaths: ((value: Map<string, string>) => { roots = value; }) as never,
      state: makeState(paneManager),
      watcher,
      confirmUnsavedRootClose: async (tabs) => {
        prompts.push(tabs.map((tab) => tab.path));
        return choice;
      },
    });
    for (const path of folders) await folder.openFolderPath(path);
    flush();
    return { folder, paneManager, prompts, roots: () => [...roots.keys()] };
  }
  type Pane = ReturnType<ReturnType<typeof createPaneManager>["activePane"]>;

  /** A clean tab with its text loaded, active and on screen. */
  function openLoaded(pane: Pane, rootId: string, entry: FSEntry, text: string) {
    const id = pane.tabs.openTab(entry, rootId);
    pane.tabs.updateTabContent(id, { editorContent: text, savedContent: text });
    pane.setSelectedFile(entry);
    pane.setSelectedRootId(rootId);
    pane.setEditorContent(text);
    pane.setSavedContent(text);
    flush();
    return id;
  }

  /** A tab of the last session: clean, its file not read yet. */
  function openUnread(pane: Pane, rootId: string, entry: FSEntry) {
    const id = pane.tabs.openTab(entry, rootId, { background: true });
    pane.tabs.markTabNeedsLoad(id);
    flush();
    return id;
  }

  /** What a pane shows: its tabs, its active tab, its file and its text. */
  const shown = (pane: Pane) => ({
    tabs: pane.tabs.tabs().map((tab) => tab.id),
    active: pane.tabs.activeTabId(),
    file: pane.selectedFile()?.path ?? null,
    text: pane.editorContent(),
    loading: pane.loading(),
  });
  const EMPTY = { tabs: [], active: null, file: null, text: "", loading: false };

  async function turns() {
    for (let i = 0; i < 20; i++) await Promise.resolve();
    flush();
  }

  it("saving while Close All Workspaces runs writes nothing over a file still being read", async () => {
    const { folder, paneManager, roots } = await setup();
    const pane = paneManager.activePane();
    openLoaded(pane, "/a", notes, "text of A");
    openUnread(pane, "/b", notes);
    holdRegistry();

    flush();
    const closing = folder.requestCloseAllRoots();
    await turns();
    // The folders are still open: the registry has not answered yet.
    expect(roots()).toEqual(["/a", "/b"]);
    flush();
    await folder.handleEditorSave();
    releaseRegistry();
    await closing;
    flush();

    expect(writeFileCalls).toEqual([]);
    expect(roots()).toEqual([]);
  });

  it("closing three folders leaves every pane empty or on a real tab with its own text", async () => {
    const { folder, paneManager, prompts } = await setup({ folders: ["/a", "/b", "/c"], split: true });
    const [left, right] = paneManager.panes() as [Pane, Pane];
    openLoaded(left, "/a", notes, "text of A");
    openLoaded(left, "/b", notes, "text of B");
    openUnread(left, "/c", notes);
    left.tabs.activateTab("/a::notes.md");
    left.setSelectedRootId("/a");
    openLoaded(right, "__scratch__", file("scratch://draft.md"), "my draft");
    openLoaded(right, "/a", notes, "text of A");
    openUnread(right, "/b", notes);
    holdRegistry();

    flush();
    const closing = folder.requestCloseAllRoots();
    await turns();

    const draft = { tabs: ["__scratch__::scratch://draft.md"], active: "__scratch__::scratch://draft.md", file: "scratch://draft.md", text: "my draft", loading: false };
    expect(shown(left)).toEqual(EMPTY);
    expect(shown(right)).toEqual(draft);
    releaseRegistry();
    await closing;
    flush();
    flush();
    expect(shown(left)).toEqual(EMPTY);
    expect(shown(right)).toEqual(draft);
    expect(prompts).toEqual([]);
  });

  it("asks once for the edits of two folders, and Cancel closes nothing", async () => {
    const { folder, paneManager, prompts, roots } = await setup();
    const pane = paneManager.activePane();
    openLoaded(pane, "/a", notes, "text of A");
    pane.setEditorContent("edited A");
    flush();
    openLoaded(pane, "/b", notes, "text of B");
    pane.setEditorContent("edited B");
    flush();
    const before = shown(pane);

    flush();
    await folder.requestCloseAllRoots();
    flush();

    expect(prompts).toEqual([["/a/notes.md", "/b/notes.md"]]);
    expect(shown(pane)).toEqual(before);
    expect(before.tabs).toEqual(["/a::notes.md", "/b::notes.md"]);
    expect(roots()).toEqual(["/a", "/b"]);
    expect(writeFileCalls).toEqual([]);
  });

  it("a save writes nothing for a file on screen that has no tab", async () => {
    const { folder, paneManager } = await setup();
    const pane = paneManager.activePane();
    pane.setSelectedFile(notes);
    pane.setSelectedRootId("/b");
    pane.setEditorContent("edit of another file");
    flush();
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});

    flush();
    await folder.handleEditorSave();
    warnSpy.mockRestore();

    expect(writeFileCalls).toEqual([]);
  });

  it("a save writes nothing for a tab whose file was not read yet", async () => {
    const { folder, paneManager } = await setup();
    const pane = paneManager.activePane();
    pane.tabs.activateTab(openUnread(pane, "/b", notes));
    pane.setSelectedFile(notes);
    pane.setSelectedRootId("/b");
    pane.setEditorContent("edit of another file");
    flush();

    flush();
    await folder.handleEditorSave();

    expect(writeFileCalls).toEqual([]);
  });

  it("while the file is read again, a save keeps the newer text on disk but still writes an edit", async () => {
    const { folder, paneManager } = await setup();
    const pane = paneManager.activePane();
    openLoaded(pane, "/a", notes, "text before the outside change");
    pane.setLoading(true);
    flush();

    flush();
    await folder.handleEditorSave();
    expect(writeFileCalls).toEqual([]);

    pane.setEditorContent("my edit");
    flush();
    await folder.handleEditorSave();
    expect(writeFileCalls).toEqual([{ path: "/a/notes.md", content: "my edit" }]);
  });

  it("a save still writes an open tab, before and after its file is renamed", async () => {
    const { folder, paneManager } = await setup();
    const pane = paneManager.activePane();
    const id = openLoaded(pane, "/a", notes, "text of A");
    pane.setEditorContent("edited");
    flush();
    await folder.handleEditorSave();
    flush();

    pane.tabs.updateTabFile(id, "renamed.md", "renamed.md");
    pane.setSelectedFile(file("renamed.md"));
    pane.setEditorContent("edited again");
    flush();
    await folder.handleEditorSave();
    flush();

    expect(writeFileCalls).toEqual([
      { path: "/a/notes.md", content: "edited" },
      { path: "/a/renamed.md", content: "edited again" },
    ]);
    flush();
    expect(pane.savedContent()).toBe("edited again");
  });

  it("a save never writes a draft into an open folder", async () => {
    const { folder, paneManager } = await setup();
    openLoaded(paneManager.activePane(), "__scratch__", file("scratch://draft.md"), "my draft");

    flush();
    await folder.handleEditorSave();

    expect(writeFileCalls).toEqual([]);
  });
});

// The real loader and tab actions over a disk in memory: what a person has on
// screen after opening each file, then Save.
describe("MRK-170 — Save only writes text the person edited", () => {
  const file = (path: string): FSEntry => ({ kind: "file", name: path, path });
  const SCENE = JSON.stringify({ type: "excalidraw", elements: [{ id: "drawn" }] });
  let disk: Map<string, string>;
  let unreadable: Map<string, string>;
  let holdRead: Promise<void> | undefined;
  let restoreInvoke: () => void;
  let disposeApp: (() => void) | undefined;

  beforeEach(() => {
    disk = new Map([
      ["/a/notes.md", "text of the notes"], ["/a/data.txt", "plain text"],
      ["/a/photo.png", "PNG bytes"], ["/a/logo.svg", "<svg/>"], ["/a/doc.pdf", "PDF bytes"],
      ["/a/sketch.excalidraw", SCENE], ["/a/broken.md", "bytes that are not text"],
    ]);
    unreadable = new Map([["/a/photo.png", "stream did not contain valid UTF-8"]]);
    holdRead = undefined;
    readFileFor = async (path) => {
      await holdRead;
      const error = unreadable.get(path);
      if (error) throw error;
      return disk.get(path)!;
    };
    readTreeFor = async (root) => [...disk.keys()].map((path) => file(path.slice(root.length + 1)));
    writeHook = async (path, content) => { disk.set(path, content); };
    const invokeSpy = spyOn(tauriIpc, "invoke").mockImplementation(async () => undefined as never);
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    restoreInvoke = () => { invokeSpy.mockRestore(); errorSpy.mockRestore(); };
  });

  afterEach(() => {
    disposeApp?.();
    disposeApp = undefined;
    restoreInvoke();
  });

  async function settle() {
    for (let i = 0; i < 4; i++) { await new Promise((resolve) => setTimeout(resolve, 0)); flush(); }
  }

  async function openApp() {
    const prompts: string[][] = [];
    let roots = new Map<string, string>();
    const app = createRoot((dispose) => {
      disposeApp = dispose;
      const paneManager: ReturnType<typeof createPaneManager> = createPaneManager({
        onTabSelected: (pane, tab) => { void actions.selectTab(pane, tab); },
      });
      const nothing = () => {};
      const state = Object.assign(makeState(paneManager), {
        autoRefresh: () => false,
        carryEdit: nothing, flushEditorHistory: nothing, notePreviewFailed: nothing, notePreviewed: nothing,
        pushNavHistory: nothing, rebindReader: nothing, registerReader: nothing, rekeyEditorHistory: nothing,
        rekeyReader: nothing, transferEditorHistory: nothing, transferReader: nothing,
        withoutNavHistory: (run: () => unknown) => run(),
        convert: async (_path: string, text: string) => ({ html: `<p>${text}</p>`, frontmatter: null, toc: null, meta: {} }),
        findEntryByPath: (path: string, rootId: string) => (disk.has(`${rootId}/${path}`) ? file(path) : null),
        roots: () => new Map(),
      }) as unknown as AppState;
      const loader = createFileLoader({ state, rootPaths: () => roots, watcher });
      const actions: ReturnType<typeof createTabActions> = createTabActions({ state, rootPaths: () => roots, ...loader });
      const folder = createFolder({
        rootPaths: () => roots,
        setRootPaths: ((value: Map<string, string>) => { roots = value; }) as never,
        state,
        watcher,
        onFileRenamed: actions.renameOpenTab,
        confirmUnsavedRootClose: async (tabs) => {
          prompts.push(tabs.map((tab) => tab.path));
          return "confirm";
        },
      });
      return { actions, folder, loader, pane: paneManager.activePane(), state };
    });
    await app.folder.openFolderPath("/a");
    await settle();
    return { ...app, prompts };
  }
  type App = Awaited<ReturnType<typeof openApp>>;

  async function open(app: App, path: string) {
    void app.actions.openFile(file(path), "/a", true);
    await settle();
    expect(app.pane.selectedFile()?.path).toBe(path);
  }
  function type(app: App, text: string) {
    app.pane.setEditorContent(text);
    flush();
  }
  async function save(app: App) {
    flush();
    await app.folder.handleEditorSave();
    await settle();
  }
  async function rename(app: App, from: string, to: string) {
    const asked = renameFileCalls.length;
    const renaming = app.folder.handleRename(file(from), "/a", to);
    // A drawing on the screen has a moment to report its last stroke first.
    for (let i = 0; i < 100 && renameFileCalls.length === asked; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(renameFileCalls).toHaveLength(asked + 1);
    disk.set(`/a/${to}`, disk.get(`/a/${from}`)!);
    disk.delete(`/a/${from}`);
    const error = unreadable.get(`/a/${from}`);
    if (error) unreadable.set(`/a/${to}`, error);
    resolveRename!();
    await renaming;
    flush();
    await settle();
  }

  for (const path of ["photo.png", "logo.svg", "doc.pdf", "sketch.excalidraw"]) {
    it(`Save with ${path} open leaves its bytes as they are, and a note still saves after it`, async () => {
      const app = await openApp();
      const original = disk.get(`/a/${path}`);
      await open(app, "notes.md");
      await open(app, path);

      await save(app);
      expect(writeFileCalls).toEqual([]);
      expect(disk.get(`/a/${path}`)).toBe(original!);

      app.actions.activateTab(app.pane, "/a::notes.md");
      await settle();
      type(app, "text of the notes, edited");
      await save(app);
      expect(writeFileCalls).toEqual([{ path: "/a/notes.md", content: "text of the notes, edited" }]);
    });
  }

  it("Save while a file is still opening writes nothing", async () => {
    const app = await openApp();
    await open(app, "notes.md");
    type(app, "unsaved edit of the notes");
    const read = Promise.withResolvers<void>();
    holdRead = read.promise;
    await open(app, "data.txt");
    expect(app.pane.loading()).toBe(true);

    await save(app);
    expect(writeFileCalls).toEqual([]);

    read.resolve();
    await settle();
    expect(app.pane.editorContent()).toBe("plain text");
  });

  it("MRK-245 — a name that only changes its capitals keeps the dirty tab and one line in the tree", async () => {
    const app = await openApp();
    const rows: string[][] = [];
    (app.state as unknown as {
      updateRootEntries: (rootId: string, entries: FSEntry[]) => void;
    }).updateRootEntries = (_rootId, entries) => {
      rows.push(entries.map((entry) => entry.name));
    };
    await open(app, "notes.md");
    type(app, "text of the notes, still being written");
    expect(app.pane.savedContent()).toBe("text of the notes");

    await rename(app, "notes.md", "Notes.md");

    // The tab follows the new name and keeps what was typed: the rename does
    // not reload the file over the words of the person, and the tab stays dirty.
    expect(app.pane.selectedFile()?.path).toBe("Notes.md");
    expect(app.pane.editorContent()).toBe("text of the notes, still being written");
    expect(app.pane.savedContent()).toBe("text of the notes");
    // One note on the disk, one line for it in the tree: the old name left.
    expect(disk.has("/a/notes.md")).toBe(false);
    expect(disk.get("/a/Notes.md")).toBe("text of the notes");
    expect(fileMoves).toEqual([["/a/notes.md", "/a/Notes.md"]]);
    const last = rows.at(-1);
    expect(last).toContain("Notes.md");
    expect(last).not.toContain("notes.md");
  });

  for (const error of ["stream did not contain valid UTF-8", "Permission denied (os error 13)"]) {
    it(`Save on a document that could not be read writes nothing (${error})`, async () => {
      const app = await openApp();
      unreadable.set("/a/broken.md", error);
      await open(app, "notes.md");
      type(app, "unsaved edit of the notes");
      await open(app, "broken.md");
      expect(app.pane.html()).toContain(error);

      await save(app);

      expect(writeFileCalls).toEqual([]);
    });
  }

  for (const path of ["notes.md", "data.txt"]) {
    it(`Save writes nothing when ${path} was open and reading it again failed`, async () => {
      const app = await openApp();
      await open(app, path);
      disk.set(`/a/${path}`, "newer bytes that are not text");
      unreadable.set(`/a/${path}`, "stream did not contain valid UTF-8");
      await app.loader.markDiskChanges([`/a/${path}`]);
      flush();
      void app.actions.selectTab(app.pane, app.pane.tabs.getActiveTab()!);
      await settle();
      expect(app.pane.html()).not.toContain("<p>");

      await save(app);

      expect(writeFileCalls).toEqual([]);
    });
  }

  for (const background of [false, true]) {
    const where = background ? "in the background" : "on screen";
    it(`a drawing ${where} renamed to a text name opens its text, and Save writes the whole of it`, async () => {
      const app = await openApp();
      await open(app, "sketch.excalidraw");
      if (background) await open(app, "notes.md");
      await rename(app, "sketch.excalidraw", "sketch.json");
      if (background) await app.actions.activateTab(app.pane, "/a::sketch.json");
      await settle();

      expect(app.pane.editorContent()).toBe(SCENE);
      type(app, `${SCENE}\n`);
      await save(app);
      expect(writeFileCalls).toEqual([{ path: "/a/sketch.json", content: `${SCENE}\n` }]);
    });
  }

  it("an image renamed to a document name is never written", async () => {
    const app = await openApp();
    await open(app, "photo.png");
    await rename(app, "photo.png", "photo.md");
    type(app, "x");

    await save(app);

    expect(writeFileCalls).toEqual([]);
    expect(disk.get("/a/photo.md")).toBe("PNG bytes");
  });

  it("an unsaved edit survives renames to a viewer's name and back", async () => {
    const app = await openApp();
    await open(app, "data.txt");
    type(app, "edited text");
    await rename(app, "data.txt", "data.svg");
    await rename(app, "data.svg", "data.txt");

    expect(app.pane.editorContent()).toBe("edited text");
    await save(app);
    expect(writeFileCalls).toEqual([{ path: "/a/data.txt", content: "edited text" }]);
  });

  // The rename asks each tab for its own text: the pane shows another one.
  it("a drawing in the background renamed to a text name opens its text while the note on screen has an edit", async () => {
    const app = await openApp();
    await open(app, "sketch.excalidraw");
    await open(app, "notes.md");
    type(app, "edited notes");
    await rename(app, "sketch.excalidraw", "sketch.json");
    app.actions.activateTab(app.pane, "/a::sketch.json");
    await settle();

    expect(app.pane.editorContent()).toBe(SCENE);
  });

  it("an unsaved edit in the background survives renames to a viewer's name and back", async () => {
    const app = await openApp();
    await open(app, "data.txt");
    type(app, "edited text");
    await open(app, "notes.md");
    await rename(app, "data.txt", "data.svg");
    await rename(app, "data.svg", "data.txt");
    app.actions.activateTab(app.pane, "/a::data.txt");
    await settle();

    expect(app.pane.editorContent()).toBe("edited text");
  });

  it("Save and close writes the edited note only, never the image, PDF or drawing beside it", async () => {
    const app = await openApp();
    await open(app, "notes.md");
    type(app, "edited notes");
    for (const path of ["photo.png", "doc.pdf", "sketch.excalidraw"]) await open(app, path);

    flush();
    await app.folder.requestCloseAllRoots();
    await settle();

    expect(app.prompts).toEqual([["/a/notes.md"]]);
    expect(writeFileCalls).toEqual([{ path: "/a/notes.md", content: "edited notes" }]);
    expect(app.pane.tabs.tabs()).toEqual([]);
  });
});

it("the MRK-170 rules hold with the build of Solid the app runs", () => {
  const result = Bun.spawnSync({
    cmd: [process.execPath, "test", "--conditions", "browser", "./src/lib/folder.test.ts", "-t", "MRK-170 —"],
    cwd: `${import.meta.dir}/../..`,
    stdout: "pipe",
    stderr: "pipe",
  });
  const output = new TextDecoder().decode(result.stdout) + new TextDecoder().decode(result.stderr);
  if (result.exitCode !== 0) console.log(output);
  expect(result.exitCode).toBe(0);
  expect(output).toContain(" 25 pass");
  expect(output).toContain(" 0 fail");
}, 60_000);

// MRK-219: the notice always tells about the last text. Every order of the
// answers of two saves of one document, through the real save.
describe("createFolder.handleEditorSave — the notice after two saves, in every order of the answers (MRK-219)", () => {
  type Answer = "saved" | "failed" | "refused";
  const ENTRY = { name: "a.md", path: "a.md", kind: "file" } as const;
  const FULL = "No space left on device (os error 28)";
  const DENIED = "Permission denied (os error 13)";
  const REFUSED = "The file was renamed, moved or deleted before it was saved";

  function setup() {
    const paneManager = createPaneManager();
    const pane = paneManager.activePane();
    pane.tabs.openTab(ENTRY, "root1");
    pane.setSelectedFile(ENTRY);
    pane.setSelectedRootId("root1");
    pane.setSavedContent("v0");
    const writes: { resolve: () => void; reject: (error: unknown) => void }[] = [];
    writeHook = () => new Promise<void>((resolve, reject) => { writes.push({ resolve, reject }); });
    const app = createRoot((dispose) => {
      const failures: SaveFailures = createSaveFailures({
        panes: () => paneManager.panes(),
        rootPathOf: () => "/work/root1",
        saveTab: async () => null,
        keepText: async () => null,
        useDiskText: async () => null,
        isInTrash: () => false,
        editOrder: () => 0,
        saveAs: { pick: async () => null, write: async () => {}, tell: () => {}, platform: "Linux" },
      });
      const folder = createFolder({
        rootPaths: () => new Map([["root1", "/work/root1"]]),
        setRootPaths: () => {},
        state: makeState(paneManager),
        watcher,
        saveFailures: failures,
      });
      return { failures, folder, dispose };
    });
    const shown = () => app.failures.noticeOf(pane)?.text() ?? null;
    const settle = async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve(); flush(); await Promise.resolve(); flush(); };
    const save = async (text: string) => {
      pane.setEditorContent(text);
      flush();
      const saving = app.folder.handleEditorSave();
      await writeStarts(writes.length + 1);
      const write = writes.at(-1)!;
      return async (answer: Answer, error: string) => {
        if (answer === "saved") write.resolve();
        else write.reject(answer === "refused" ? new Error(REFUSED) : error);
        await saving;
        flush();
        await settle();
      };
    };
    return { ...app, shown, save };
  }

  let errors: ReturnType<typeof spyOn>;
  beforeEach(() => { errors = spyOn(console, "error").mockImplementation(() => {}); });
  afterEach(() => { errors.mockRestore(); });

  // What the person must read at the end. A refused save says nothing of the
  // disk, so the other one speaks.
  const expected: [first: Answer, second: Answer, reason: RegExp | null][] = [
    ["saved", "saved", null],
    ["saved", "failed", /permission|permissão|permiso/],
    ["saved", "refused", null],
    ["failed", "saved", null],
    ["failed", "failed", /permission|permissão|permiso/],
    ["failed", "refused", /space|espaço|espacio/],
    ["refused", "saved", null],
    ["refused", "failed", /permission|permissão|permiso/],
    ["refused", "refused", null],
  ];
  for (const [first, second, reason] of expected) {
    for (const order of ["in order", "reversed"] as const) {
      it(`first ${first}, second ${second}, answers ${order}: ${reason ? "a notice" : "none"}`, async () => {
        const app = setup();
        const one = await app.save("v1");
        const two = await app.save("v2");
        const answers = [() => one(first, FULL), () => two(second, DENIED)];
        for (const answer of order === "in order" ? answers : answers.reverse()) await answer();
        if (reason) expect(app.shown()).toMatch(reason);
        else expect(app.shown()).toBeNull();
        app.dispose();
      });
    }
  }

  it("Try again writes the unsaved text of the document, and never the text of a pane that shows another file", async () => {
    const paneManager = createPaneManager();
    const pane = paneManager.activePane();
    pane.tabs.openTab(ENTRY, "root1");
    pane.setSelectedFile(ENTRY);
    pane.setEditorContent("typed");
    flush();
    const folder = createFolder({
      rootPaths: () => new Map([["root1", "/work/root1"]]), setRootPaths: () => {}, state: makeState(paneManager), watcher,
    });
    writeHook = async () => {};
    pane.setSelectedFile({ name: "b.md", path: "b.md", kind: "file" });
    flush();
    await folder.saveTab({ pane, tabId: pane.tabs.activeTabId()!, rootId: "root1", path: "a.md" });
    expect(writeFileCalls).toEqual([]);
    pane.setSelectedFile(ENTRY);
    flush();
    await folder.saveTab({ pane, tabId: pane.tabs.activeTabId()!, rootId: "root1", path: "a.md" });
    expect(writeFileCalls).toEqual([{ path: "/work/root1/a.md", content: "typed" }]);
    await folder.saveTab({ pane, tabId: pane.tabs.activeTabId()!, rootId: "root1", path: "a.md" });
    expect(writeFileCalls).toHaveLength(1);
  });

  it("a failure shows at once although a newer save is on its way, and a success does not hide it before that one answers", async () => {
    const app = setup();
    const one = await app.save("v1");
    const two = await app.save("v2");
    await one("failed", FULL);
    expect(app.shown()).toMatch(/space|espaço|espacio/);
    const three = await app.save("v3");
    await two("saved", "");
    expect(app.shown()).toMatch(/space|espaço|espacio/);
    await three("saved", "");
    expect(app.shown()).toBeNull();
    app.dispose();
  });
});

// MRK-109/129/128 — the last step of Close All must not take out a folder
// that is open again by then, and a refused close must be told.
describe("Close All keeps what is open again, and a refused close is told (MRK-109, MRK-129, MRK-128)", () => {
  const OPEN_ROOTS_KEY = "markdraw-open-roots-v1";
  const alpha: FSEntry = { kind: "file", name: "alpha.md", path: "alpha.md" };
  let restoreInvoke: (() => void) | undefined;
  let rejectNextMcp = false;
  let rejectAtMcpCall = -1;
  let mcpCalls = 0;

  beforeEach(() => {
    holdMcp = false;
    rejectNextMcp = false;
    rejectAtMcpCall = -1;
    mcpCalls = 0;
    failWrite = false;
    const invokeSpy = spyOn(tauriIpc, "invoke").mockImplementation(async (command, args) => {
      if (command === "mcp_set_roots") {
        const call = mcpCalls++;
        if (holdMcp) {
          holdMcp = false;
          await new Promise<void>((resolve) => { releaseMcp = resolve; });
        }
        if (rejectNextMcp) {
          rejectNextMcp = false;
          throw new Error("registry unavailable");
        }
        if (call === rejectAtMcpCall) throw new Error("registry refused");
        mcpRootsCalls.push((args as { roots: Array<{ path: string; name: string }> }).roots);
      }
      return undefined as never;
    });
    restoreInvoke = () => invokeSpy.mockRestore();
  });
  // Set by the test to hold the next mcp_set_roots call; the mock assigns
  // the resolver to releaseMcp, which the test then calls.
  let holdMcp: boolean;
  let releaseMcp: (() => void) | undefined;

  afterEach(() => {
    restoreInvoke?.();
    restoreInvoke = undefined;
    releaseMcp = undefined;
  });

  function setup(opts: {
    confirm?: () => Promise<"confirm" | "deny" | "cancel">;
    onRefused?: (error: unknown, rootId: string) => void;
    onSaveFailed?: (error: unknown, tab: UnsavedRootTab) => void;
  } = {}) {
    let roots = new Map<string, string>();
    const paneManager = createPaneManager();
    const state = makeState(paneManager);
    const folder = createFolder({
      rootPaths: () => roots,
      setRootPaths: ((value: Map<string, string> | ((previous: Map<string, string>) => Map<string, string>)) => {
        roots = typeof value === "function" ? value(roots) : value;
        return roots;
      }),
      state,
      watcher,
      confirmUnsavedRootClose: opts.confirm,
      onRootCloseSaveFailed: opts.onSaveFailed,
      onRootClosed: (rootId, pane) => (pane ?? paneManager.activePane()).tabs.closeTabsByRoot(rootId),
      ...(opts.onRefused ? { onRootCloseRefused: opts.onRefused } : {}),
    });
    return { folder, roots: () => roots, paneManager };
  }

  async function settle() {
    for (let i = 0; i < 20; i++) { await Promise.resolve(); flush(); }
  }

  async function openRoot(folder: ReturnType<typeof setup>["folder"], path: string) {
    const opening = folder.openFolderPath(path);
    resolveReadTree!([]);
    await opening;
    flush();
  }

  const persisted = () => JSON.parse(localStorage.getItem(OPEN_ROOTS_KEY) ?? "null") as { id: string; path: string }[];

  it("keeps a folder that was still opening at the start and ended between the loop and the last step", async () => {
    localStorage.setItem(OPEN_ROOTS_KEY, JSON.stringify([
      { id: "/notes", path: "/notes" }, { id: "/plans", path: "/plans" },
    ]));
    const { folder, roots } = setup();
    const held = Promise.withResolvers<unknown[]>();
    readTreeFor = (path) => (path === "/plans" ? held.promise : Promise.resolve([]));
    const restoring = folder.restoreOpenRoots();
    await settle();
    expect(Array.from(roots().keys())).toEqual(["/notes"]);

    // Hold the registry answer of the close of /notes, then let /plans finish
    // reading: its publish queues behind the close in the serial queue, so it
    // lands between the loop and the last step of Close All.
    holdMcp = true;
    flush();
    const closing = folder.handleCloseAllRoots();
    await settle();
    held.resolve([]);
    await settle();
    releaseMcp?.();
    await closing;
    flush();
    await restoring;

    expect(Array.from(roots().keys())).toEqual(["/plans"]);
    expect(persisted()).toEqual([{ id: "/plans", path: "/plans" }]);
  });

  it("keeps a saved folder that was closed and was opened while Close All ran", async () => {
    localStorage.setItem(OPEN_ROOTS_KEY, JSON.stringify([
      { id: "/notes", path: "/notes" }, { id: "/saved", path: "/saved" },
    ]));
    const { folder, roots } = setup();
    await openRoot(folder, "/notes");
    // /saved is in the saved list but closed. Open it while the close of
    // /notes waits for the registry.
    const held = Promise.withResolvers<unknown[]>();
    readTreeFor = (path) => (path === "/saved" ? held.promise : Promise.resolve([]));
    const opening = folder.openFolderPath("/saved");
    holdMcp = true;
    flush();
    const closing = folder.handleCloseAllRoots(["/notes"], false, new Set(["/notes", "/saved"]));
    await settle();
    held.resolve([]);
    await settle();
    releaseMcp?.();
    await closing;
    flush();
    await opening;
    flush();

    expect(Array.from(roots().keys())).toEqual(["/saved"]);
    expect(persisted()).toEqual([{ id: "/saved", path: "/saved" }]);
  });

  it("does not tell a folder that is open again as closed by the user", async () => {
    localStorage.setItem(OPEN_ROOTS_KEY, JSON.stringify([
      { id: "/notes", path: "/notes" }, { id: "/saved", path: "/saved" },
    ]));
    const { folder, roots } = setup();
    await openRoot(folder, "/notes");
    const held = Promise.withResolvers<unknown[]>();
    readTreeFor = (path) => (path === "/saved" ? held.promise : Promise.resolve([]));
    const opening = folder.openFolderPath("/saved");
    holdMcp = true;
    flush();
    const closing = folder.handleCloseAllRoots(["/notes"], false, new Set(["/notes", "/saved"]));
    await settle();
    held.resolve([]);
    await settle();
    releaseMcp?.();
    await closing;
    flush();
    await opening;
    flush();
    expect(Array.from(roots().keys())).toEqual(["/saved"]);
    // A restore after Close All still sees /saved as wanted: the final
    // step did not mark it closed by the user.
    expect(await folder.restoreOpenRoots()).toEqual(["/saved"]);
  });

  it("still takes out a saved folder that was not opened (control)", async () => {
    localStorage.setItem(OPEN_ROOTS_KEY, JSON.stringify([
      { id: "/notes", path: "/notes" }, { id: "/saved", path: "/saved" },
    ]));
    const { folder, roots } = setup();
    await openRoot(folder, "/notes");
    await folder.handleCloseAllRoots(["/notes"], false, new Set(["/notes", "/saved"]));
    expect(Array.from(roots().keys())).toEqual([]);
    expect(persisted()).toEqual([]);
  });

  it("tells once when a single close is refused", async () => {
    const refused: Array<{ error: unknown; rootId: string }> = [];
    const { folder, roots } = setup({ onRefused: (error, rootId) => { refused.push({ error, rootId }); } });
    await openRoot(folder, "/notes");
    rejectNextMcp = true;
    expect(await folder.handleCloseRoot("/notes")).toBe(false);
    expect(roots().size).toBe(1);
    expect(refused).toHaveLength(1);
    expect(refused[0]!.rootId).toBe("/notes");
  });

  it("logs when a refused close has no callback wired", async () => {
    const { folder } = setup();
    await openRoot(folder, "/notes");
    const errors = spyOn(console, "error").mockImplementation(() => {});
    rejectNextMcp = true;
    expect(await folder.handleCloseRoot("/notes")).toBe(false);
    expect(errors.mock.calls.length).toBe(1);
    expect(String(errors.mock.calls[0]![0])).toContain("Could not close workspace");
    errors.mockRestore();
  });

  it("tells once for Close All, refused at the first folder", async () => {
    const refused: string[] = [];
    const { folder, roots } = setup({ onRefused: (_error, rootId) => { refused.push(rootId); } });
    await openRoot(folder, "/a");
    await openRoot(folder, "/b");
    await openRoot(folder, "/c");
    mcpCalls = 0;
    rejectAtMcpCall = 0;
    await folder.handleCloseAllRoots();
    expect(refused).toEqual(["/a"]);
    expect(Array.from(roots().keys())).toEqual(["/a", "/b", "/c"]);
  });

  it("tells once for Close All, refused in the middle, and stops there", async () => {
    const refused: string[] = [];
    const { folder, roots } = setup({ onRefused: (_error, rootId) => { refused.push(rootId); } });
    await openRoot(folder, "/a");
    await openRoot(folder, "/b");
    await openRoot(folder, "/c");
    mcpCalls = 0;
    rejectAtMcpCall = 1;
    await folder.handleCloseAllRoots();
    expect(refused).toEqual(["/b"]);
    expect(Array.from(roots().keys())).toEqual(["/b", "/c"]);
    expect(persisted()).toEqual([{ id: "/b", path: "/b" }, { id: "/c", path: "/c" }]);
  });

  it("tells once for Close All, refused at the last folder", async () => {
    const refused: string[] = [];
    const { folder, roots } = setup({ onRefused: (_error, rootId) => { refused.push(rootId); } });
    await openRoot(folder, "/a");
    await openRoot(folder, "/b");
    await openRoot(folder, "/c");
    mcpCalls = 0;
    rejectAtMcpCall = 2;
    await folder.handleCloseAllRoots();
    expect(refused).toEqual(["/c"]);
    expect(Array.from(roots().keys())).toEqual(["/c"]);
  });

  it("says nothing when the person cancels", async () => {
    const refused: string[] = [];
    const { folder, paneManager } = setup({
      confirm: async () => "cancel",
      onRefused: (_error, rootId) => { refused.push(rootId); },
    });
    await openRoot(folder, "/notes");
    const pane = paneManager.activePane();
    const id = pane.tabs.openTab(alpha, "/notes");
    pane.setSelectedFile(alpha);
    pane.setSelectedRootId("/notes");
    pane.setEditorContent("edited alpha.md");
    pane.setSavedContent("on disk alpha.md");
    flush();
    expect(await folder.requestCloseRoot("/notes")).toBe(false);
    expect(refused).toEqual([]);
    flush();
    expect(pane.tabs.getTab(id)).toBeDefined();
  });

  it("Ctrl+S writes the text of a tab typed while its folder closed (MRK-172)", async () => {
    const { folder, roots, paneManager } = setup();
    await openRoot(folder, "/notes");
    // The close waits for the registry; a tab opened and typed in at that
    // moment is kept by closeCleanRootTabs, with its text.
    holdMcp = true;
    flush();
    const closing = folder.requestCloseRoot("/notes");
    for (let i = 0; i < 50 && releaseMcp === undefined; i++) await Promise.resolve();
    expect(releaseMcp).toBeDefined();
    const pane = paneManager.activePane();
    pane.tabs.openTab(alpha, "/notes");
    pane.setSelectedFile(alpha);
    pane.setSelectedRootId("/notes");
    pane.setEditorContent("edited alpha.md");
    pane.setSavedContent("on disk alpha.md");
    releaseMcp?.();
    await closing;
    flush();
    expect(roots().size).toBe(0);
    expect(folder.rootPathOf("/notes")).toBe("/notes");
    flush();
    expect(pane.tabs.getTab(pane.tabs.activeTabId()!)).toBeDefined();
    flush();
    const saving = folder.handleEditorSave();
    await writeStarts();
    resolveWrite!();
    await saving;
    flush();
    expect(writeFileCalls).toEqual([{ path: "/notes/alpha.md", content: "edited alpha.md" }]);
    flush();
    expect(pane.savedContent()).toBe("edited alpha.md");
  });

  it("the kept tab shows its text again after another tab, never an empty pane (MRK-268)", async () => {
    const { folder, paneManager } = setup();
    await openRoot(folder, "/notes");
    await openRoot(folder, "/other");
    holdMcp = true;
    flush();
    const closing = folder.requestCloseRoot("/notes");
    for (let i = 0; i < 50 && releaseMcp === undefined; i++) await Promise.resolve();
    expect(releaseMcp).toBeDefined();
    const pane = paneManager.activePane();
    const keptId = pane.tabs.openTab(alpha, "/notes");
    pane.setSelectedFile(alpha);
    pane.setSelectedRootId("/notes");
    pane.setEditorContent("edited alpha.md");
    pane.setSavedContent("on disk alpha.md");
    const otherId = pane.tabs.openTab({ name: "other.md", path: "other.md", kind: "file" }, "/other", { background: true });
    pane.tabs.updateTabContent(otherId, { editorContent: "other", savedContent: "other" });
    releaseMcp?.();
    await closing;
    flush();
    // Away to the other tab, and back to the one whose folder closed.
    pane.tabs.activateTab(otherId);
    flush();
    expect(pane.editorContent()).toBe("other");
    pane.tabs.activateTab(keptId);
    flush();
    expect(pane.editorContent()).toBe("edited alpha.md");
    flush();
    expect(pane.savedContent()).toBe("on disk alpha.md");
    flush();
    expect(pane.tabs.getTab(keptId)).toBeDefined();
  });

  it("Ctrl+S on a tab whose folder closed tells why when somebody else wrote meanwhile (MRK-172)", async () => {
    const { folder, paneManager } = setup();
    await openRoot(folder, "/notes");
    holdMcp = true;
    flush();
    const closing = folder.requestCloseRoot("/notes");
    for (let i = 0; i < 50 && releaseMcp === undefined; i++) await Promise.resolve();
    expect(releaseMcp).toBeDefined();
    const pane = paneManager.activePane();
    pane.tabs.openTab(alpha, "/notes");
    pane.setSelectedFile(alpha);
    pane.setSelectedRootId("/notes");
    pane.setEditorContent("edited alpha.md");
    pane.setSavedContent("on disk alpha.md");
    releaseMcp?.();
    await closing;
    flush();
    // The disk now has somebody else's text over what the tab was typed over.
    readFileFor = async () => "of somebody else";
    const result = await folder.saveTab({ pane, tabId: pane.tabs.activeTabId()!, rootId: "/notes", path: "alpha.md" }, "command");
    expect(result).not.toBeNull();
    expect(result).not.toBe("saved");
    expect(writeFileCalls).toEqual([]);
    flush();
    expect(pane.editorContent()).toBe("edited alpha.md");
  });

  it("says nothing when a Save and close write fails", async () => {
    const refused: string[] = [];
    const failures: Array<{ error: unknown; tab: UnsavedRootTab }> = [];
    const { folder, paneManager } = setup({
      confirm: async () => "confirm",
      onRefused: (_error, rootId) => { refused.push(rootId); },
      onSaveFailed: (error, tab) => { failures.push({ error, tab }); },
    });
    await openRoot(folder, "/notes");
    const pane = paneManager.activePane();
    pane.tabs.openTab(alpha, "/notes");
    pane.setSelectedFile(alpha);
    pane.setSelectedRootId("/notes");
    pane.setEditorContent("edited alpha.md");
    pane.setSavedContent("on disk alpha.md");
    failWrite = true;
    flush();
    expect(await folder.requestCloseRoot("/notes")).toBe(false);
    expect(refused).toEqual([]);
    expect(failures).toHaveLength(1);
    expect(failures[0]!.tab.fileName).toBe("alpha.md");
  });
});

// MRK-397 — a folder the person chose that does not open says why, once, and
// the screen stays as it was. The notices of the last session's gone folders
// and of the readings the app does by itself stay quiet.
describe("a folder that does not open says why (MRK-397)", () => {
  const OPEN_ROOTS_KEY = "markdraw-open-roots-v1";

  function setup() {
    let roots = new Map<string, string>();
    const paneManager = createPaneManager();
    const pane = paneManager.panes()[0]!;
    const state = makeState(paneManager);
    const told: Array<{ rootId: string; error: unknown; again: boolean }> = [];
    const folder = createFolder({
      rootPaths: () => roots,
      setRootPaths: ((value: Map<string, string> | ((previous: Map<string, string>) => Map<string, string>)) => {
        roots = typeof value === "function" ? value(roots) : value;
        return roots;
      }),
      state,
      watcher,
      onRootOpenFailed: (error, rootId, again) => {
        told.push({ rootId, error, again });
      },
    });
    return { folder, pane, roots: () => roots, told };
  }

  /** Opens /notes for real, then points every later read at this refusal. */
  async function openNotesThen({ folder }: { folder: ReturnType<typeof createFolder> }, refusal: unknown) {
    readTreeFor = async () => [];
    expect(await folder.openFolderPath("/notes")).toBe(true);
    readTreeFor = async () => {
      throw refusal;
    };
  }

  const noPermission = new Error("Permission denied (os error 13)");
  const gone = new Error("No such file or directory (os error 2)");

  it("names the folder and tells the reason, once, when the chosen folder cannot be read", async () => {
    const { folder, told } = setup();
    const errSpy = spyOn(console, "error").mockImplementation(() => {});
    await openNotesThen({ folder }, noPermission);
    expect(await folder.openFolderPath("/work/locked")).toBe(false);
    errSpy.mockRestore();

    expect(told).toHaveLength(1);
    expect(told[0]!.rootId).toBe("/work/locked");
    // The reason is read from the kind of the error: the host maps it with
    // folderOpenFailureText, and the error itself carries no person path.
    expect(told[0]!.error).toBe(noPermission);
  });

  it("the reason comes from the kind of the error, in words that are true for a reading", () => {
    // The code, never an English text: POSIX 13 and Windows 5 both speak of
    // permission — and in the new words, since the save ones say "write".
    expect(isRefusedFolder("locked", noPermission, "Linux")).toBe(true);
    expect(isRefusedFolder(".notes", noPermission, "Linux")).toBe(true);
    expect(isRefusedFolder("locked", "Access is denied. (os error 5)", "Windows")).toBe(true);
    expect(isRefusedFolder("locked", gone, "Linux")).toBe(false);
    // A file in a folder that cannot be entered is refused the same way.
    for (const name of ["notes.md", "photo.png", "data.bin"]) expect(isRefusedFolder(name, noPermission, "Linux")).toBe(false);
    expect(folderOpenFailureText(noPermission, "Linux")).toBe(m.folder_open_no_permission());
    expect(folderOpenFailureText(noPermission, "Linux")).not.toBe(m.save_failed_no_permission());
    // A disk or a network that is off answers as a folder that is gone.
    for (const [message, platform] of [[gone, "Linux"], ["Stale file handle (os error 116)", "Linux"], ["The device is not ready. (os error 21)", "Windows"]] as const) {
      expect(folderOpenFailureText(message, platform)).toBe(m.folder_open_missing());
    }
    // A reading takes no space: no word about a full disk.
    expect(folderOpenFailureText("No space left on device (os error 28)", "Linux"))
      .toBe(m.save_failed_other({ message: "No space left on device (os error 28)" }));
    expect(folderOpenFailureText("Input/output error (os error 5)", "Linux"))
      .toBe(m.save_failed_other({ message: "Input/output error (os error 5)" }));
    expect(folderOpenFailureText(NO_ANSWER, "Linux")).toBe(m.save_failed_no_answer());
  });

  it("leaves the screen as it was: the folders that were open, the selection", async () => {
    const { folder, pane, roots, told } = setup();
    const errSpy = spyOn(console, "error").mockImplementation(() => {});
    await openNotesThen({ folder }, noPermission);
    const selection = pane.selectedRootId();
    expect(selection).toBe("/notes");

    expect(await folder.openFolderPath("/work/locked")).toBe(false);
    errSpy.mockRestore();

    expect([...roots().keys()]).toEqual(["/notes"]);
    expect(pane.selectedRootId()).toBe(selection);
    expect(told).toHaveLength(1);
  });

  it("a Refresh Workspace whose root does not answer is told once, and the list of before stays", async () => {
    const { folder, roots, told } = setup();
    const errSpy = spyOn(console, "error").mockImplementation(() => {});
    await openNotesThen({ folder }, noPermission);

    await folder.refreshAllRoots({ told: true });
    errSpy.mockRestore();

    // One notice for the whole refresh, and the tree of the root that did not
    // answer was not rewritten: the root list is as it was. It says "could
    // not read again", not "could not open": the folder was open.
    expect(told).toHaveLength(1);
    expect(told[0]!.rootId).toBe("/notes");
    expect(told[0]!.again).toBe(true);
    expect([...roots().keys()]).toEqual(["/notes"]);
  });

  it("the reading the app does by itself, after a change on the disk, tells nothing", async () => {
    const { folder, told } = setup();
    const errSpy = spyOn(console, "error").mockImplementation(() => {});
    await openNotesThen({ folder }, noPermission);

    // The watcher's refreshRoot is that reading (app.tsx fs-tree-change).
    expect(await folder.refreshRoot("/notes")).toBe(false);
    expect(await folder.refreshRoot("/notes")).toBe(false);
    errSpy.mockRestore();
    expect(told).toHaveLength(0);
  });

  it("the folders of the last session that are gone give no notice", async () => {
    localStorage.setItem(OPEN_ROOTS_KEY, JSON.stringify([
      { id: "/gone", path: "/gone" },
      { id: "/locked", path: "/locked" },
    ]));
    const { folder, told } = setup();
    goneRoots = new Set(["/gone"]);
    readTreeFor = async (path) => {
      if (path === "/gone") throw gone;
      throw noPermission;
    };
    const logSpy = spyOn(console, "warn").mockImplementation(() => {});
    const errSpy = spyOn(console, "error").mockImplementation(() => {});
    expect(await folder.restoreOpenRoots()).toEqual([]);
    errSpy.mockRestore();
    logSpy.mockRestore();

    // The folder that is gone and the one that is only locked: the restore of
    // either tells the person nothing (the choice was made another day).
    expect(told).toHaveLength(0);
  });

  it("of two folders dropped together, the good one opens and the other gets one notice", async () => {
    const { folder, roots, told } = setup();
    const errSpy = spyOn(console, "error").mockImplementation(() => {});
    // The drop queue opens one path after the other (dnd.ts).
    readTreeFor = async (path) => {
      if (path === "/locked") throw noPermission;
      return [];
    };
    expect(await folder.openFolderPath("/good")).toBe(true);
    expect(await folder.openFolderPath("/locked")).toBe(false);
    errSpy.mockRestore();

    expect([...roots().keys()]).toEqual(["/good"]);
    expect(told).toHaveLength(1);
    expect(told[0]!.rootId).toBe("/locked");
    // The folder did not open: the notice is in the words of an opening.
    expect(told[0]!.again).toBe(false);
  });

  it("the caller that answers for the file gets no notice of the folder", async () => {
    const { folder, roots, told } = setup();
    const errSpy = spyOn(console, "error").mockImplementation(() => {});
    await openNotesThen({ folder }, noPermission);

    // An outside file whose folder cannot be opened: the caller tells about
    // the file (the batch, the drop) — the folder adds
    // nothing. Two notices for one action is what this option exists to stop.
    // (A folder whose name the tree lists as a file is not a folder at all:
    // see the probe test in the callers describe below.)
    expect(await folder.openFolderPath("/work/locked", { tell: false })).toBe(false);
    errSpy.mockRestore();
    expect(told).toHaveLength(0);
    expect([...roots().keys()]).toEqual(["/notes"]);
  });

  it("a reading that fails after a newer one began tells nothing when the newest one worked", async () => {
    const { folder, told } = setup();
    readTreeFor = async () => [];
    await folder.openFolderPath("/notes");
    const first = Promise.withResolvers<unknown[]>();
    let calls = 0;
    readTreeFor = () => (++calls === 1 ? first.promise : Promise.resolve([]));
    const errSpy = spyOn(console, "error").mockImplementation(() => {});

    const asked = folder.refreshAllRoots({ told: true }); // the person's read parks
    await new Promise((resolve) => setTimeout(resolve, 0));
    const newest = folder.refreshRoot("/notes"); // the app's own read overtakes
    first.reject(gone); // the overtaken reading fails after the newer one began
    await Promise.all([asked, newest]);
    errSpy.mockRestore();

    // The newest reading worked: what the person asked is answered — silently.
    expect(told).toHaveLength(0);
  });

  it("a reading the person asked, overtaken by the app's failing one, tells once, in the reading's words", async () => {
    const { folder, told } = setup();
    readTreeFor = async () => [];
    await folder.openFolderPath("/notes");
    const first = Promise.withResolvers<unknown[]>();
    let calls = 0;
    readTreeFor = () => (++calls === 1 ? first.promise : Promise.reject(gone));
    const errSpy = spyOn(console, "error").mockImplementation(() => {});

    const asked = folder.refreshAllRoots({ told: true }); // the person's read parks
    await new Promise((resolve) => setTimeout(resolve, 0));
    const newest = folder.refreshRoot("/notes"); // the app's own read overtakes
    first.resolve([]); // and the person's own read even succeeds — overtaken
    await Promise.all([asked, newest]);
    errSpy.mockRestore();

    // The newest reading — the app's — failed, and an ask was waiting: one
    // notice, in the words of a reading that did not come again.
    expect(told).toHaveLength(1);
    expect(told[0]!.rootId).toBe("/notes");
    expect(told[0]!.error).toBe(gone);
    expect(told[0]!.again).toBe(true);
  });

  it("a reading the person asked fails first, then the app's newer one: one notice, of the newer", async () => {
    const { folder, told } = setup();
    readTreeFor = async () => [];
    await folder.openFolderPath("/notes");
    const first = Promise.withResolvers<FSEntry[]>();
    const second = Promise.withResolvers<FSEntry[]>();
    let calls = 0;
    readTreeFor = () => (++calls === 1 ? first.promise : second.promise);
    const errSpy = spyOn(console, "error").mockImplementation(() => {});

    const asked = folder.refreshAllRoots({ told: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const newest = folder.refreshRoot("/notes");
    first.reject(noPermission);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(told).toHaveLength(0);
    second.reject(gone);
    await Promise.all([asked, newest]);
    errSpy.mockRestore();

    expect(told).toEqual([{ rootId: "/notes", error: gone, again: true }]);
  });
});

// MRK-397 — the wiring of the notices in the app. app.tsx is not
// mounted in Bun (same pattern as ai-tools.test.ts's source check): these read
// the source as text, because what must hold is which CALLER asks for no notice
// of the folder — a fact of the wiring line, not of a behavior a fake could
// observe without mounting the app.
describe("the callers of openFolderPath answer for themselves", () => {
  const appSource = () => Bun.file(new URL("../app.tsx", import.meta.url)).text();

  it("the callers that tell about the file or the link ask for no folder notice", async () => {
    const source = await appSource();
    // A link that cannot be followed: navigation.ts tells "File not found".
    expect(source).toContain("onOpenFolder: (path) => folder.openFolderPath(path, { tell: false })");
    // An outside file: the batch of outside files tells its refusals, once.
    expect(source).toContain("folder.openFolderPath(dirPath, { tell: false })");
    expect((source.match(/openFolderPath\([^)]*\{ tell: false \}/g) ?? []).length).toBe(2);
  });

  it("the callers that say nothing today keep the notice of the folder", async () => {
    const source = await appSource();
    // The outside probe: the refusal path with no batch answer for it — the
    // notice of the workspace code is the one notice; the probe answers "told".
    expect(source).toContain('(await folder.openFolderPath(normalized)) || "told"');
    // A recent FOLDER: nothing else says it did not open.
    expect(source).toContain("const opened = await folder.openFolderPath(path);");
    // Nor that a recent FILE did not open because of its folder.
    expect(source).toContain("const opened = await folder.openFolderPath(recentFile.rootPath);");
    // The e2e and command-line seam opens a folder the person asked for.
    expect(source).toContain("openFolder: folder.openFolderPath,");
  });

  it("the drop of a file asks the parent folder for no notice", async () => {
    // dnd.ts is behaviorally covered in dnd.test.ts; this pins the call site
    // where the file branch answers for the file with its own toast.
    const dndSource = await Bun.file(new URL("./dnd.ts", import.meta.url)).text();
    expect(dndSource).toContain("addRoot(parentDir, { tell: false })");
  });

  it("a probe refused for permission asks the name before it is a folder", async () => {
    expect(await appSource()).toContain('probe === null || isRefusedFolder(normalized.slice(normalized.lastIndexOf("/") + 1), probe, navigator.platform)');
  });

  it("each way that the person has to read the folders again asks for the notice, and the notice says the reason", async () => {
    const source = await appSource();
    // The command, the option of the command, and the two options of the tree.
    expect(source).toContain("void folder.refreshAllRoots({ told: true });");
    expect(source.match(/refreshAllRoots\(\{ (?:includeHiddenEntries|respectGitignore), told: true \}\)/g)).toHaveLength(3);
    expect(source.match(/refreshAllRoots\(/g)).toHaveLength(4);
    expect(source).toContain("description: folderOpenFailureText(error, navigator.platform),");
  });

  it("an open folder that cannot be read again says it in the words of a reading", async () => {
    // app.tsx chooses the words by the `again` the folder code passes.
    expect(await appSource()).toMatch(/title:\s*again\s*\n?\s*\?\s*m\.folder_read_again_failed\(\{ name: folder\.getPathName\(rootId\) \}\)\s*\n?\s*:\s*m\.folder_open_failed\(/);
    // The three languages own the text; the opening one stays for openings.
    expect(m.folder_read_again_failed({ name: "notes" })).toContain("notes");
    for (const locale of ["en", "es", "pt-BR"]) {
      const messages = JSON.parse(
        await Bun.file(new URL(`../../../../packages/i18n/messages/${locale}.json`, import.meta.url)).text(),
      ) as Record<string, string>;
      expect(messages.folder_read_again_failed).toContain("{name}");
      expect(messages.folder_read_again_failed).not.toBe(messages.folder_open_failed);
    }
  });
});
