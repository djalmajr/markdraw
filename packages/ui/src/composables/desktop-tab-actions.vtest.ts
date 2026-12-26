import "../lib/happy-dom-nodes.ts";
import { createComponent, createRoot, createSignal, flush } from "solid-js";
import { onTestFinished, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@solidjs/testing-library";
import { toast } from "@ui-sdk/solid/toast";
import { undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import type { AIProvider } from "@markdraw/ai/types.ts";
import type { FSEntry } from "@markdraw/core/types.ts";
import type { TabState } from "@markdraw/core/tabs.ts";
import { UNSUPPORTED_CONTENT } from "@markdraw/core/utils.ts";
import { createFileAutosave } from "../../../../apps/desktop/src/lib/file-autosave.ts";
import { createFolder } from "../../../../apps/desktop/src/lib/folder.ts";
import { createFileLoader } from "../../../../apps/desktop/src/lib/file-loader.ts";
import { createOwnWrites, type OwnWrites } from "../../../../apps/desktop/src/lib/external-reload.ts";
import { createTabActions } from "../../../../apps/desktop/src/lib/tab-actions.ts";
import { SCRATCH_ROOT_ID, isScratchPath } from "../../../../apps/desktop/src/lib/scratch.ts";
import { setLocale } from "@markdraw/i18n/runtime";
import { switchLocale } from "@markdraw/i18n/solid";
import { _devSetDownloadProgress, _devSetPendingUpdate } from "../../../../apps/desktop/src/lib/updater.ts";
import { drawingFiles } from "../../../../apps/desktop/src/components/drawing-files.ts";
import { createQuit, type Losses } from "../../../../apps/desktop/src/lib/quit.ts";
import { FileWatcher } from "../../../../apps/desktop/src/lib/watcher.ts";
import { createAppState, type AppState } from "./create-app-state.ts";
import { createPaneManager } from "./create-pane-manager.ts";
import { createPaneStore, createSessionRestore, type PaneStore } from "./create-pane-store.ts";
import { getOpenRoots, setOpenRoots, setPendingTabRoots, setTabSession } from "@markdraw/core/tabs.ts";
import { PaneView } from "../components/pane-view.tsx";
import { TabBar } from "../components/tab-bar.tsx";
import { DragDropProvider } from "../lib/dnd/index.ts";
import { tabDisplayName } from "./create-tab-store.ts";
import { createNavigation } from "../../../../apps/desktop/src/lib/navigation.ts";
import { confirm } from "../components/confirm-dialog.tsx";

// Partial mock: the pane tests render without a drag provider, but the mounted
// app needs the real `DragDropProvider` and the rest of the module.
vi.mock("../lib/dnd/index.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/dnd/index.ts")>(),
  useDroppable: () => ({ ref: () => {}, isDropTarget: () => false }),
}));

// The configuration the mounted app gives to its state: the tools the assistant
// gets are only reachable from there.
const mounted: { config?: Parameters<typeof createAppState>[0]; provider?: AIProvider; state?: AppState } = {};
vi.mock("./create-app-state.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("./create-app-state.ts")>();
  return {
    ...original,
    createAppState: (config: Parameters<typeof createAppState>[0]) => {
      mounted.config = config;
      const { provider } = mounted;
      return (mounted.state = original.createAppState(
        provider ? { ...config, createAIProvider: () => provider } : config,
      ));
    },
  };
});

const workspace = "/workspace";
const alpha: FSEntry = { kind: "file", name: "alpha.md", path: "alpha.md" };
const beta: FSEntry = { kind: "file", name: "beta.md", path: "beta.md" };
const layoutKey = "markdraw-pane-layout";
const invoke = vi.fn<(command: string, args: Record<string, unknown>) => Promise<unknown>>();
const disposeFixtures: (() => Promise<void>)[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  invoke.mockImplementation(async (command) => {
    if (command === "read_dir") return [alpha, beta];
    if (command === "plugin:event|listen") return 1;
  });
  // The backend never answers a read with nothing: a file no test wrote is not there.
  const backend = async (command: string, args: Record<string, unknown>) => {
    const answer = await invoke(command, args);
    if (command === "read_file" && answer === undefined && /\.\w+$/.test(String(args.path))) throw "No such file or directory (os error 2)";
    return answer;
  };
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke: backend, transformCallback: () => 1 });
  vi.stubGlobal("__TAURI_EVENT_PLUGIN_INTERNALS__", { unregisterListener: vi.fn() });
});

afterEach(async () => {
  try {
    cleanup();
    for (const dispose of disposeFixtures.splice(0)) await dispose();
    vi.clearAllTimers();
  } finally {
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    invoke.mockReset();
    vi.restoreAllMocks();
  }
});

function fixture(readIncludes = false, ownWrites?: OwnWrites) {
  const watcher = new FileWatcher(() => {});
  return createRoot((dispose) => {
    disposeFixtures.push(async () => {
      dispose();
      await watcher.destroy();
    });
    const paneManager: ReturnType<typeof createPaneManager> = createPaneManager({
      onTabSelected: (pane, tab) => { void actions.selectTab(pane, tab); },
    });
    const state: AppState = createAppState({
      paneManager,
      getStoredTheme: () => "system",
      applyTheme: () => {},
      convertAdoc: async () => { throw new Error("Unexpected conversion"); },
      convertMarkdown: async ({ fileContent, readFile }) => {
        const include = readIncludes ? fileContent.match(/<!-- include: (.+?) -->/)?.[1] : undefined;
        const text = include ? await readFile?.(include) : fileContent;
        return { html: `<p>${text}</p>`, frontmatter: null, toc: null, meta: {} };
      },
    });
    const [rootPaths, setRootPaths] = createSignal(new Map<string, string>());
    const loader = createFileLoader({ state, rootPaths, watcher, ownWrites });
    const actions: ReturnType<typeof createTabActions> = createTabActions({
      state, rootPaths, syncWatcher: loader.syncWatcher, loadTabContent: loader.loadTabContent,
      loadFileContent: loader.loadFileContent,
    });
    const folder: ReturnType<typeof createFolder> = createFolder({
      state, rootPaths, setRootPaths, watcher,
      onRootClosed: actions.closeRootTabs,
      onFileRenamed: actions.renameOpenTab,
    });
    createFileAutosave(state, folder.handleEditorSave, () => {});
    return { state, paneManager, rootPaths, actions, folder, watcher, loader };
  });
}

function openDocument(pane: PaneStore, entry: FSEntry, buffer: string) {
  const id = pane.tabs.openTab(entry, workspace);
  pane.setEditorContent(buffer);
  pane.setSavedContent(buffer);
  pane.setEditorMode("split");
  pane.setSelectedFile(entry);
  pane.setSelectedRootId(workspace);
  flush();
  return id;
}

function calls(command: string) {
  return invoke.mock.calls.filter(([called]) => called === command).map(([, args]) => args);
}

function mockWatcherHolder(holdFirst: "watch_paths" | "stop_watching") {
  const defaultImplementation = invoke.getMockImplementation()!;
  const response = Promise.withResolvers<void>();
  const applied: (string[] | null)[] = [];
  let blocked = false;
  invoke.mockImplementation(async (command, args) => {
    if (command !== "watch_paths" && command !== "stop_watching") {
      return defaultImplementation(command, args);
    }
    if (command === holdFirst && !blocked) {
      blocked = true;
      await response.promise;
    }
    applied.push(command === "watch_paths" ? args.paths as string[] : null);
  });
  return { response, applied };
}

function holdMcpClose() {
  const response = Promise.withResolvers<void>();
  const received = Promise.withResolvers<void>();
  const defaultImplementation = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (command, args) => {
    if (command === "mcp_set_roots") {
      received.resolve();
      return response.promise;
    }
    return defaultImplementation(command, args);
  });
  return { response, received };
}

describe("watcher recovery and rename regressions", () => {
  it("recovers an initially failed conversion on the next watcher event", async () => {
    const { state, folder, paneManager } = fixture();
    const doc: FSEntry = { kind: "file", name: "broken.adoc", path: "broken.adoc" };
    let disk = "broken";
    const convert = vi.spyOn(state, "convert").mockImplementation(async (_path, source) => {
      if (source === "broken") throw new Error("conversion failed");
      return { html: "<p>corrected</p>", frontmatter: null, toc: null, meta: {} };
    });
    const callbacks: (() => void)[] = [];
    let live: ((event: { payload: unknown }) => void) | undefined;
    vi.stubGlobal("__TAURI_INTERNALS__", { invoke, transformCallback: (callback: () => void) => {
      callbacks.push(callback);
      return callbacks.length;
    } });
    let observed: Promise<boolean> | undefined;
    let loader: ReturnType<typeof createFileLoader>;
    const refresh = new FileWatcher(() => {
      const pane = paneManager.activePane();
      const file = pane.selectedFile();
      if (!file || pane.tabs.getActiveTab()?.needsLoad) return;
      observed = loader.refreshFromDisk(file);
    });
    disposeFixtures.push(() => refresh.destroy());
    const setup = createRoot((dispose) => {
      const [rootPaths] = createSignal(new Map([[workspace, workspace]]));
      loader = createFileLoader({ state, rootPaths, watcher: refresh });
      const actions = createTabActions({ state, rootPaths, syncWatcher: loader.syncWatcher,
        loadTabContent: loader.loadTabContent, loadFileContent: loader.loadFileContent });
      return { actions, dispose };
    });
    disposeFixtures.push(async () => setup.dispose());
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_dir") return [doc];
      if (command === "read_file") return disk;
      if (command === "plugin:event|listen") {
        if (args.event === "fs-change") live = callbacks[Number(args.handler) - 1];
        return 1;
      }
      if (command === "stop_watching") live = undefined;
    });
    await folder.openFolderPath(workspace);
    const pane = paneManager.activePane();
    const opened = setup.actions.openFile(doc, workspace, true);
    await vi.advanceTimersByTimeAsync(10);
    await opened;
    expect(pane.html()).toContain("conversion failed");
    const tabId = pane.tabs.activeTabId();
    expect(pane.editorContent()).toBe("broken");
    expect(pane.tabs.getActiveTab()?.needsLoad).toBe(false);
    expect(live).toBeDefined();
    disk = "corrected";
    live?.({ payload: { paths: [`${workspace}/broken.adoc`] } });
    await vi.advanceTimersByTimeAsync(10);
    await observed;
    expect(pane.html()).toBe("<p>corrected</p>");
    expect(pane.editorContent()).toBe("corrected");
    expect(pane.tabs.activeTabId()).toBe(tabId);
    expect(convert).toHaveBeenCalledTimes(2);
    expect(calls("plugin:event|listen").filter((args) => args.event === "fs-change")).toHaveLength(1);
  });

  it("keeps the moved buffer and watcher when a deleted destination still has an open tab", async () => {
    const { folder, paneManager, watcher } = fixture();
    const other = "/other";
    const moved = { ...alpha, path: "sub/alpha.md" };
    const sub: FSEntry = { kind: "directory", path: "sub", name: "sub", children: [] };
    let didMove = false;
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_dir") return args.path === other ? [{ ...sub, children: didMove ? [moved] : [] }] : didMove ? [beta] : [alpha, beta];
      if (command === "move_path") { didMove = true; return; }
      if (command === "plugin:event|listen") return 1;
    });
    await folder.openFolderPath(other);
    await folder.openFolderPath(workspace);
    const pane = paneManager.activePane();
    const stale = pane.tabs.openTab(moved, other, { background: true });
    pane.tabs.updateTabContent(stale, { editorContent: "Stale unsaved", savedContent: "Stale saved" });
    flush();
    openDocument(pane, alpha, "Source saved");
    pane.setEditorContent("Source unsaved");
    watcher.setTarget({ filePath: `${workspace}/alpha.md`, includePaths: [], rootPath: workspace });
    await watcher.start();
    flush();
    await folder.handleMove(alpha, "sub", workspace, other);
    await vi.advanceTimersByTimeAsync(10);
    expect(calls("move_path")).toHaveLength(1);
    expect(pane.tabs.getActiveTab()).toMatchObject({ rootId: other, filePath: moved.path, editorContent: "Source unsaved" });
    expect(pane.tabs.activeTabId()).not.toBe(`${workspace}::alpha.md`);
    expect(pane.selectedFile()).toEqual(moved);
    expect(pane.editorContent()).toBe("Source unsaved");
    expect(calls("watch_paths").at(-1)).toEqual({ paths: [`${other}/sub/alpha.md`] });
    expect(new Set(pane.tabs.tabs().map((tab) => tab.id)).size).toBe(pane.tabs.tabs().length);
    expect(pane.tabs.tabs()).toHaveLength(1);
    expect(stale).toBe(`${other}::sub/alpha.md`);
    // The displaced edits survive only as a draft with no file behind it.
    const restored = pane.tabs.reopenClosedTab();
    flush();
    expect(restored).toMatchObject({
      rootId: SCRATCH_ROOT_ID, editorContent: "Stale unsaved", savedContent: "", needsLoad: false,
    });
    expect(isScratchPath(restored?.filePath)).toBe(true);
    expect(restored?.id).not.toBe(stale);
    expect(new Set(pane.tabs.tabs().map((tab) => tab.id)).size).toBe(pane.tabs.tabs().length);
    expect(pane.editorContent()).toBe("Stale unsaved");
    expect(pane.selectedRootId()).toBe(SCRATCH_ROOT_ID);
    // Neither the draft's activation nor its autosave may touch the moved file.
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls("write_file").map((args) => args.content)).not.toContain("Stale unsaved");
    expect(calls("write_file").every((args) => args.path === `${other}/sub/alpha.md`)).toBe(true);
    // The tab of the moved file saved its own text, although the draft is shown (MRK-250).
    expect(calls("write_file").map((args) => args.content)).toEqual(["Source unsaved"]);
    const file = pane.tabs.findTabByFile(moved.path, other)!;
    expect(file).toMatchObject({ savedContent: "Source unsaved", needsLoad: false });
  });

  it("drops a clean displaced destination tab instead of keeping an obsolete buffer", async () => {
    const { folder, paneManager } = fixture();
    const other = "/other";
    const moved = { ...alpha, path: "sub/alpha.md" };
    const sub: FSEntry = { kind: "directory", path: "sub", name: "sub", children: [] };
    let didMove = false;
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_dir") return args.path === other ? [{ ...sub, children: didMove ? [moved] : [] }] : didMove ? [beta] : [alpha, beta];
      if (command === "move_path") { didMove = true; return; }
      if (command === "plugin:event|listen") return 1;
    });
    await folder.openFolderPath(other);
    await folder.openFolderPath(workspace);
    const pane = paneManager.activePane();
    const stale = pane.tabs.openTab(moved, other, { background: true });
    pane.tabs.updateTabContent(stale, { editorContent: "Old disk", savedContent: "Old disk" });
    flush();
    openDocument(pane, alpha, "Source saved");
    await folder.handleMove(alpha, "sub", workspace, other);
    await vi.advanceTimersByTimeAsync(10);
    expect(pane.tabs.getActiveTab()).toMatchObject({ rootId: other, filePath: moved.path, editorContent: "Source saved" });
    expect(pane.tabs.tabs()).toHaveLength(1);
    expect(pane.tabs.reopenClosedTab()).toBeUndefined();
  });

  it.each([
    ["rename", "directory"], ["move", "directory"], ["rename", "file"], ["move", "file"],
  ] as const)("retains the moved identity after switching tabs while %s of a %s refreshes", async (operation, kind) => {
    const { folder, paneManager, actions } = fixture();
    const guide = kind === "directory" ? { ...alpha, path: "docs/alpha.md" } : alpha;
    const path = kind === "directory"
      ? operation === "rename" ? "manual/alpha.md" : "manual/docs/alpha.md"
      : operation === "rename" ? "manual.md" : "manual/alpha.md";
    const renamed = { ...alpha, path, name: path.slice(path.lastIndexOf("/") + 1) };
    const dir: FSEntry = { kind: "directory", name: "docs", path: "docs", children: [guide] };
    const entry = kind === "directory" ? dir : guide;
    const refresh = Promise.withResolvers<FSEntry[]>();
    let moved = false;
    invoke.mockImplementation(async (command) => {
      if (command === "read_dir") return moved ? refresh.promise : [entry, beta];
      if (command === "rename_file") { moved = true; return; }
      if (command === "plugin:event|listen") return 1;
    });
    await folder.openFolderPath(workspace);
    openDocument(paneManager.activePane(), beta, "Left");
    const right = paneManager.splitFromActive()!;
    flush();
    const betaId = openDocument(right, beta, "Beta");
    openDocument(right, guide, "Saved");
    right.setEditorContent("Unsaved");
    paneManager.setActivePane(0);
    flush();
    const pending = operation === "rename"
      ? folder.handleRename(entry, workspace, kind === "directory" ? "manual" : "manual.md")
      : folder.handleMove(entry, "manual", workspace);
    try {
      await vi.advanceTimersByTimeAsync(1);
      expect(moved).toBe(true);
      expect(right.tabs.getActiveTab()?.filePath).toBe(path);
      paneManager.setActivePane(1);
      flush();
      const movedId = right.tabs.activeTabId()!;
      await actions.activateTab(right, betaId);
      flush();
      await actions.activateTab(right, movedId);
      flush();
      expect(right.selectedFile()?.path).toBe(path);
      expect(right.editorContent()).toBe("Unsaved");
      await vi.advanceTimersByTimeAsync(1000);
      expect(calls("write_file")).toEqual([{ path: `${workspace}/${path}`, content: "Unsaved" }]);
    } finally {
      refresh.resolve(operation === "rename" && kind === "file"
        ? [renamed, beta]
        : [{ kind: "directory", name: "manual", path: "manual", children: [renamed] }, beta]);
      await pending;
    }
  });

  it("keeps the pending identity when a read started before the rename resolves first with another change", async () => {
    const { folder, paneManager, actions } = fixture();
    const guide = { ...alpha, path: "docs/alpha.md" };
    const renamed = { ...alpha, path: "manual/alpha.md" };
    const dir: FSEntry = { kind: "directory", name: "docs", path: "docs", children: [guide] };
    const sibling: FSEntry = { kind: "file", name: "created.md", path: "created.md" };
    const reads: PromiseWithResolvers<FSEntry[]>[] = [];
    let held = false;
    let moved = false;
    invoke.mockImplementation(async (command) => {
      if (command === "read_dir") {
        if (!held) return [dir, beta];
        const read = Promise.withResolvers<FSEntry[]>();
        reads.push(read);
        return read.promise;
      }
      if (command === "rename_file") { moved = true; return; }
      if (command === "plugin:event|listen") return 1;
    });
    await folder.openFolderPath(workspace);
    const pane = paneManager.activePane();
    const betaId = openDocument(pane, beta, "Beta");
    const docId = openDocument(pane, guide, "Saved");
    pane.setEditorContent("Unsaved");
    flush();
    held = true;
    const older = folder.refreshRoot(workspace);
    await vi.advanceTimersByTimeAsync(1);
    const pending = folder.handleRename(dir, workspace, "manual");
    try {
      await vi.advanceTimersByTimeAsync(1);
      expect(moved).toBe(true);
      expect(reads).toHaveLength(2);
      // The older read answers after the rename with a sibling created beside the folder.
      reads[0]!.resolve([dir, beta, sibling]);
      await older;
      await vi.advanceTimersByTimeAsync(1);
      const movedId = pane.tabs.activeTabId()!;
      expect(movedId).not.toBe(docId);
      await actions.activateTab(pane, betaId);
      flush();
      await actions.activateTab(pane, movedId);
      flush();
      expect(pane.selectedFile()?.path).toBe(renamed.path);
      expect(pane.selectedRootId()).toBe(workspace);
      expect(pane.editorContent()).toBe("Unsaved");
      await vi.advanceTimersByTimeAsync(1000);
      expect(calls("write_file")).toEqual([{ path: `${workspace}/${renamed.path}`, content: "Unsaved" }]);
    } finally {
      reads[1]?.resolve([{ kind: "directory", name: "manual", path: "manual", children: [renamed] }, beta, sibling]);
      await pending;
    }
    // Once the tree has read the new name, the lookup no longer needs the fallback.
    await actions.activateTab(pane, betaId);
    flush();
    await actions.activateTab(pane, pane.tabs.findTabByFile(renamed.path, workspace)!.id);
    flush();
    expect(pane.selectedFile()?.path).toBe(renamed.path);
    expect(pane.selectedRootId()).toBe(workspace);
    // The fallback is gone: a file removed from disk afterwards is not resurrected by it.
    held = false;
    invoke.mockImplementation(async (command) => {
      if (command === "read_dir") return [beta, sibling];
      if (command === "plugin:event|listen") return 1;
    });
    await folder.refreshRoot(workspace);
    await actions.activateTab(pane, betaId);
    flush();
    await actions.activateTab(pane, pane.tabs.findTabByFile(renamed.path, workspace)!.id);
    flush();
    expect(pane.selectedFile()).toBeNull();
  });

  // MRK-278: `docs` was open on its own too, and closed with unsaved text.
  describe("a file of a closed folder, through the parent folder", () => {
    const docs = `${workspace}/docs`;
    async function closeDocs() {
      const parts = fixture();
      const { folder, paneManager } = parts;
      const guide: FSEntry = { ...alpha, path: "docs/alpha.md" };
      invoke.mockImplementation(async (command, args) => {
        if (command === "read_dir") return args.path === docs ? [alpha] : [{ kind: "directory", name: "docs", path: "docs", children: [guide] }];
        if (command === "read_file") {
          if (calls("trash_path").length > 0) throw "No such file or directory (os error 2)";
          return "Saved";
        }
        if (command === "plugin:event|listen") return 1;
      });
      await folder.openFolderPath(workspace);
      await folder.openFolderPath(docs);
      const pane = paneManager.activePane();
      pane.tabs.openTab(alpha, docs);
      pane.setSavedContent("Saved");
      pane.setEditorContent("Unsaved");
      pane.setEditorMode("edit");
      pane.setSelectedFile(alpha);
      pane.setSelectedRootId(docs);
      flush();
      expect(await folder.handleCloseRoot(docs, undefined, true)).toBe(true);
      flush();
      expect([...parts.rootPaths().keys()]).toEqual([workspace]);
      return { ...parts, pane, guide };
    }

    it.each([
      { name: "the file", entry: "docs/alpha.md", to: "beta.md", path: `${docs}/beta.md` },
      { name: "that folder itself", entry: "docs", to: "manual", path: `${workspace}/manual/alpha.md` },
    ])("$name renamed there: Ctrl+S writes to the new name", async ({ entry, to, path }) => {
      const { folder, pane, guide } = await closeDocs();
      await folder.handleRename(entry === guide.path ? guide : { kind: "directory", name: "docs", path: "docs" }, workspace, to);
      flush();
      expect(pane.editorContent()).toBe("Unsaved");
      await folder.handleEditorSave();
      expect(calls("write_file")).toEqual([{ path, content: "Unsaved" }]);
    });

    it("moved to the Trash there: it is not made again by itself when its folder opens", async () => {
      const { folder, pane, guide } = await closeDocs();
      await folder.handleDelete(guide, workspace);
      const ref = { rootId: docs, path: "alpha.md" };
      expect(folder.isInTrash(ref)).toBe(true);
      expect(pane.editorContent()).toBe("Unsaved");
      await folder.openFolderPath(docs);
      await folder.handleEditorSave({ pane, tabId: pane.tabs.activeTabId()! });
      expect(calls("write_file")).toEqual([]);
    });
  });

  it("retargets duplicate background tabs without replacing the active stale destination buffer", async () => {
    const { folder, paneManager, actions } = fixture();
    const guide = { ...alpha, path: "docs/alpha.md" };
    const renamed = { ...alpha, path: "manual/alpha.md" };
    const dir: FSEntry = { kind: "directory", name: "docs", path: "docs", children: [guide] };
    const refresh = Promise.withResolvers<FSEntry[]>();
    let moved = false;
    invoke.mockImplementation(async (command) => {
      if (command === "read_dir") return moved ? refresh.promise : [dir, beta];
      if (command === "rename_file") { moved = true; return; }
      if (command === "plugin:event|listen") return 1;
    });
    await folder.openFolderPath(workspace);
    openDocument(paneManager.activePane(), beta, "Left");
    const right = paneManager.splitFromActive()!;
    flush();
    const first = right.tabs.openTab(guide, workspace, { background: true });
    const second = right.tabs.openTab(guide, workspace, { background: true });
    right.tabs.updateTabContent(first, { editorContent: "First", savedContent: "First" });
    right.tabs.updateTabContent(second, { editorContent: "Second", savedContent: "Second" });
    flush();
    const stale = openDocument(right, renamed, "Stale buffer");
    paneManager.setActivePane(0);
    flush();
    const pending = folder.handleRename(dir, workspace, "manual");
    try {
      await vi.advanceTimersByTimeAsync(1);
      const tabs = right.tabs.tabs();
      expect(tabs.filter((tab) => tab.filePath === guide.path)).toEqual([]);
      expect(tabs.filter((tab) => tab.filePath === renamed.path)).toHaveLength(3);
      expect(new Set(tabs.map((tab) => tab.id)).size).toBe(tabs.length);
      expect(right.tabs.activeTabId()).toBe(stale);
      expect(right.editorContent()).toBe("Stale buffer");
      const movedTab = tabs.find((tab) => tab.editorContent === "Second")!;
      paneManager.setActivePane(1);
      flush();
      await actions.activateTab(right, movedTab.id);
      flush();
      expect(right.selectedFile()).toEqual(renamed);
      expect(right.editorContent()).toBe("Second");
    } finally {
      refresh.resolve([{ ...dir, name: "manual", path: "manual", children: [renamed] }, beta]);
      await pending;
    }
  });

  it("preserves duplicate source buffers when the active copy is moved first", async () => {
    const { folder, paneManager } = fixture();
    const guide = { ...alpha, path: "docs/alpha.md" };
    const renamed = { ...alpha, path: "manual/alpha.md" };
    const dir: FSEntry = { kind: "directory", name: "docs", path: "docs", children: [guide] };
    let moved = false;
    invoke.mockImplementation(async (command) => {
      if (command === "read_dir") return moved ? [{ ...dir, name: "manual", path: "manual", children: [renamed] }] : [dir];
      if (command === "rename_file") { moved = true; return; }
      if (command === "plugin:event|listen") return 1;
    });
    await folder.openFolderPath(workspace);
    const pane = paneManager.activePane();
    const background = pane.tabs.openTab(guide, workspace, { background: true });
    pane.tabs.updateTabContent(background, { editorContent: "Background unsaved", savedContent: "Background saved" });
    flush();
    openDocument(pane, guide, "Active saved");
    pane.setEditorContent("Active unsaved");
    flush();
    await folder.handleRename(dir, workspace, "manual");
    await vi.advanceTimersByTimeAsync(1);
    const tabs = pane.tabs.tabs();
    expect(tabs).toHaveLength(2);
    expect(tabs.map((tab) => tab.filePath)).toEqual([renamed.path, renamed.path]);
    expect(new Set(tabs.map((tab) => tab.id)).size).toBe(2);
    expect(tabs.find((tab) => tab.editorContent === "Background unsaved")?.savedContent).toBe("Background saved");
    expect(pane.tabs.getActiveTab()?.filePath).toBe(renamed.path);
    expect(pane.editorContent()).toBe("Active unsaved");
  });

  it("keeps a cross-root move in another pane when switching tabs during the source refresh", async () => {
    const { folder, paneManager, actions } = fixture();
    const other = "/other";
    const moved = { ...alpha, path: "sub/alpha.md" };
    const sub: FSEntry = { kind: "directory", name: "sub", path: "sub", children: [] };
    const refresh = Promise.withResolvers<FSEntry[]>();
    let didMove = false;
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_dir") return args.path === other ? [{ ...sub, children: didMove ? [moved] : [] }] : didMove ? refresh.promise : [alpha, beta];
      if (command === "move_path") { didMove = true; return; }
      if (command === "plugin:event|listen") return 1;
    });
    await folder.openFolderPath(other);
    await folder.openFolderPath(workspace);
    openDocument(paneManager.activePane(), beta, "Left");
    const right = paneManager.splitFromActive()!;
    flush();
    const betaId = openDocument(right, beta, "Beta");
    openDocument(right, alpha, "Saved");
    right.setEditorContent("Unsaved");
    paneManager.setActivePane(0);
    flush();
    const moving = folder.handleMove(alpha, "sub", workspace, other);
    try {
      await vi.advanceTimersByTimeAsync(1);
      expect(didMove).toBe(true);
      expect(right.tabs.getActiveTab()).toMatchObject({ rootId: other, filePath: moved.path });
      paneManager.setActivePane(1);
      flush();
      const movedId = right.tabs.activeTabId()!;
      await actions.activateTab(right, betaId);
      flush();
      await actions.activateTab(right, movedId);
      flush();
      expect(right.selectedRootId()).toBe(other);
      expect(right.selectedFile()).toEqual(moved);
      expect(right.editorContent()).toBe("Unsaved");
      await vi.advanceTimersByTimeAsync(1000);
      expect(calls("write_file")).toEqual([{ path: `${other}/${moved.path}`, content: "Unsaved" }]);
    } finally {
      refresh.resolve([beta]);
      await moving;
    }
  });

  it("opens a file in the pane it is given, not in the active one (MRK-151)", async () => {
    const { folder, paneManager, actions } = fixture();
    const notes: FSEntry = { kind: "file", name: "notes.txt", path: "notes.txt" };
    invoke.mockImplementation(async (command) => {
      if (command === "read_dir") return [alpha, notes];
      if (command === "read_file") return "on the disk";
      if (command === "plugin:event|listen") return 1;
    });
    await folder.openFolderPath(workspace);
    paneManager.splitFromActive();
    flush();
    paneManager.setActivePane(0);
    flush();
    const [left, right] = paneManager.panes() as [PaneStore, PaneStore];
    const open = async (entry: FSEntry) => {
      const opening = actions.openFile(entry, workspace, false, true, right);
      await vi.advanceTimersByTimeAsync(10);
      await opening;
      flush();
    };
    // The second time a text file has no preview to reuse: it is read again.
    for (const entry of [alpha, notes, notes]) {
      await open(entry);
      expect(right.tabs.getActiveTab()?.filePath).toBe(entry.path);
      expect(right.editorContent()).toBe("on the disk");
      expect(right.selectedFile()?.path).toBe(entry.path);
      expect(left.tabs.tabs()).toEqual([]);
      expect(left.selectedFile()).toBeNull();
    }
    expect(paneManager.activePaneIndex()).toBe(0);
  });

  it("a file opened in the pane that is not active leaves the watcher on the active one (F5)", async () => {
    const { folder, paneManager, actions, watcher } = fixture();
    invoke.mockImplementation(async (command) => {
      if (command === "read_dir") return [alpha, beta];
      if (command === "read_file") return "on the disk";
      if (command === "plugin:event|listen") return 1;
    });
    await folder.openFolderPath(workspace);
    paneManager.splitFromActive();
    flush();
    const [left, right] = paneManager.panes() as [PaneStore, PaneStore];
    const open = async (entry: FSEntry, pane: PaneStore) => {
      const opening = actions.openFile(entry, workspace, true, true, pane);
      await vi.advanceTimersByTimeAsync(10);
      await opening;
      flush();
    };
    paneManager.setActivePane(0);
    flush();
    await open(alpha, left);
    const id = right.tabs.openTab(beta, workspace, { background: true });
    right.tabs.markTabNeedsLoad(id);
    flush();
    const targets = [vi.spyOn(watcher, "setTarget"), vi.spyOn(watcher, "stop")];
    // Not read yet, then read: both ways to show a tab that is already there.
    for (let time = 0; time < 2; time++) {
      const opening = actions.openFile(beta, workspace, false, true, right);
      await vi.advanceTimersByTimeAsync(10);
      await opening;
      flush();
      expect(right.editorContent()).toBe("on the disk");
      for (const target of targets) expect(target).not.toHaveBeenCalled();
    }
  });

  it("moves a dirty active tab across roots without selecting a pending sibling", async () => {
    const { folder, paneManager, watcher } = fixture();
    const other = "/other";
    const moved = { ...alpha, path: "sub/alpha.md" };
    const sub: FSEntry = { kind: "directory", path: "sub", name: "sub", children: [moved] };
    let didMove = false;
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_dir") return args.path === other ? [sub] : didMove ? [beta] : [alpha, beta];
      if (command === "move_path") { didMove = true; return; }
      if (command === "read_file") return "Beta disk";
      if (command === "plugin:event|listen") return 1;
    });
    await folder.openFolderPath(other);
    await folder.openFolderPath(workspace);
    const pane = paneManager.activePane();
    openDocument(pane, alpha, "Alpha saved");
    const sibling = pane.tabs.openTab(beta, workspace, { background: true });
    pane.tabs.markTabNeedsLoad(sibling);
    pane.setEditorContent("Alpha unsaved");
    watcher.setTarget({ filePath: workspace + "/alpha.md", includePaths: [], rootPath: workspace });
    await watcher.start();
    flush();
    await vi.advanceTimersByTimeAsync(0);
    await folder.handleMove(alpha, "sub", workspace, other);
    await vi.advanceTimersByTimeAsync(10);
    expect(pane.tabs.getActiveTab()).toMatchObject({ rootId: other, filePath: moved.path,
      editorContent: "Alpha unsaved", savedContent: "Alpha saved" });
    expect(pane.editorContent()).toBe("Alpha unsaved");
    expect(pane.tabs.getTab(sibling)?.needsLoad).toBe(true);
    expect(calls("read_file")).toEqual([]);
    expect(calls("watch_paths").at(-1)).toEqual({ paths: [other + "/sub/alpha.md"] });
    expect(calls("stop_watching")).toHaveLength(0);
  });

  it("renames an active descendant in another pane and autosaves only at the new path", async () => {
    const { folder, paneManager } = fixture();
    const guide: FSEntry = { ...alpha, path: "docs/alpha.md" };
    const next: FSEntry = { ...alpha, path: "manual/alpha.md" };
    const dir: FSEntry = { kind: "directory", name: "docs", path: "docs", children: [guide] };
    let entries = [dir, beta];
    invoke.mockImplementation(async (command) => {
      if (command === "read_dir") return entries;
      if (command === "rename_file") entries = [{ ...dir, name: "manual", path: "manual", children: [next] }, beta];
      if (command === "plugin:event|listen") return 1;
    });
    await folder.openFolderPath(workspace);
    const left = paneManager.activePane();
    openDocument(left, beta, "Beta saved");
    const right = paneManager.splitFromActive()!;
    flush();
    openDocument(right, guide, "Alpha saved");
    right.setEditorContent("Alpha unsaved");
    paneManager.setActivePane(0);
    flush();
    await folder.handleRename(dir, workspace, "manual");
    await vi.advanceTimersByTimeAsync(0);
    expect(right.tabs.getActiveTab()?.filePath).toBe(next.path);
    expect(right.selectedFile()?.path).toBe(next.path);
    expect(right.editorContent()).toBe("Alpha unsaved");
    paneManager.setActivePane(1);
    flush();
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls("watch_paths").at(-1)).toEqual({ paths: [workspace + "/manual/alpha.md"] });
    expect(calls("write_file")).toEqual([{ path: workspace + "/manual/alpha.md", content: "Alpha unsaved" }]);
  });

  it("updates another pane before a delayed tree refresh can autosave", async () => {
    const { folder, paneManager } = fixture();
    const guide = { ...alpha, path: "docs/alpha.md" };
    const renamed = { ...alpha, path: "manual/alpha.md" };
    const dir: FSEntry = { kind: "directory", name: "docs", path: "docs", children: [guide] };
    const refresh = Promise.withResolvers<FSEntry[]>();
    let moved = false;
    invoke.mockImplementation(async (command) => {
      if (command === "read_dir") return moved ? refresh.promise : [dir, beta];
      if (command === "rename_file") { moved = true; return; }
      if (command === "plugin:event|listen") return 1;
    });
    await folder.openFolderPath(workspace);
    openDocument(paneManager.activePane(), beta, "Beta");
    const right = paneManager.splitFromActive()!;
    flush();
    openDocument(right, guide, "Saved");
    right.setEditorContent("Unsaved");
    paneManager.setActivePane(0);
    flush();
    const rename = folder.handleRename(dir, workspace, "manual");
    try {
      await vi.advanceTimersByTimeAsync(1);
      expect(right.selectedFile()?.path).toBe(renamed.path);
      paneManager.setActivePane(1);
      flush();
      await vi.advanceTimersByTimeAsync(1000);
      expect(calls("write_file")).toEqual([{ path: `${workspace}/${renamed.path}`, content: "Unsaved" }]);
    } finally {
      refresh.resolve([{ ...dir, name: "manual", path: "manual", children: [renamed] }, beta]);
      await rename;
    }
  });

  it("autosaves a cross-root move at the destination while the trees still refresh, even with the same relative path", async () => {
    const { folder, paneManager, state } = fixture();
    const other = "/workspace-two";
    const refresh = Promise.withResolvers<FSEntry[]>();
    const reached = Promise.withResolvers<void>();
    let moved = false;
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_dir") {
        if (moved && args.path === workspace) {
          reached.resolve();
          return refresh.promise;
        }
        return args.path === other && moved ? [alpha] : [alpha, beta];
      }
      if (command === "move_path") { moved = true; return; }
      if (command === "plugin:event|listen") return 1;
    });
    await folder.openFolderPath(other);
    await folder.openFolderPath(workspace);
    const pane = paneManager.activePane();
    openDocument(pane, alpha, "original buffer");

    const moving = folder.handleMove(alpha, "", workspace, other);
    try {
      await reached.promise;
      flush();
      // The tab changed identity as soon as the file moved on disk, before any read.
      expect(pane.selectedRootId()).toBe(other);
      expect(pane.tabs.getActiveTab()).toMatchObject({ rootId: other, filePath: alpha.path });
      expect(state.selectedRootId()).toBe(other);
      pane.setEditorContent("edit during refresh");
      flush();
      await vi.advanceTimersByTimeAsync(1001);
      expect(calls("write_file")).toEqual([{ path: `${other}/alpha.md`, content: "edit during refresh" }]);
      expect(calls("write_file").map(({ path }) => path)).not.toContain(`${workspace}/alpha.md`);
    } finally {
      refresh.resolve([beta]);
      await moving;
    }
  });

  it.each(["rename", "move"])("restarts another pane's pending read after an ancestor %s", async (operation) => {
    const { folder, paneManager, actions } = fixture();
    const oldRead = Promise.withResolvers<string>();
    const newRead = Promise.withResolvers<string>();
    const guide = { ...alpha, path: "docs/alpha.md" };
    const renamed = { ...alpha, path: operation === "rename" ? "manual/alpha.md" : "manual/docs/alpha.md" };
    const dir: FSEntry = { kind: "directory", name: "docs", path: "docs", children: [guide] };
    let entries = [dir, beta];
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_dir") return entries;
      if (command === "read_file") return args.path === `${workspace}/${guide.path}` ? oldRead.promise : newRead.promise;
      if (command === "rename_file") entries = [{ ...dir, name: "manual", path: "manual", children: [renamed] }, beta];
      if (command === "plugin:event|listen") return 1;
    });
    await folder.openFolderPath(workspace);
    const left = paneManager.activePane();
    openDocument(left, beta, "Beta");
    const right = paneManager.splitFromActive()!;
    flush();
    paneManager.setActivePane(1);
    flush();
    const opening = actions.openFile(guide, workspace, true);
    try {
      await vi.advanceTimersByTimeAsync(1);
      paneManager.setActivePane(0);
      flush();
      if (operation === "rename") await folder.handleRename(dir, workspace, "manual");
      else await folder.handleMove(dir, "manual", workspace);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls("read_file")).toEqual([{ path: `${workspace}/${guide.path}` }, { path: `${workspace}/${renamed.path}` }]);
      oldRead.resolve("stale");
      await vi.advanceTimersByTimeAsync(1);
      await opening;
      expect(right.tabs.getActiveTab()?.needsLoad).toBe(true);
      newRead.resolve("new content");
      await vi.advanceTimersByTimeAsync(10);
      expect(right.selectedFile()?.path).toBe(renamed.path);
      expect(right.editorContent()).toBe("new content");
      expect(right.tabs.getActiveTab()?.needsLoad).toBe(false);
    } finally {
      oldRead.resolve("");
      newRead.resolve("");
      await vi.advanceTimersByTimeAsync(10);
      await opening;
    }
  });

  it("rescans includes when the containing folder is renamed", async () => {
    const { folder, paneManager, watcher } = fixture();
    const guide: FSEntry = { ...alpha, path: "docs/alpha.md" };
    const next: FSEntry = { ...alpha, path: "manual/alpha.md" };
    const dir: FSEntry = { kind: "directory", name: "docs", path: "docs", children: [guide] };
    let entries = [dir];
    invoke.mockImplementation(async (command) => {
      if (command === "read_dir") return entries;
      if (command === "rename_file") entries = [{ ...dir, name: "manual", path: "manual", children: [next] }];
      if (command === "plugin:event|listen") return 1;
    });
    await folder.openFolderPath(workspace);
    const pane = paneManager.activePane();
    const id = openDocument(pane, guide, "<!-- include: chapter.md -->");
    pane.tabs.updateTabContent(id, { includePaths: ["docs/chapter.md"] });
    watcher.setTarget({ filePath: workspace + "/docs/alpha.md", includePaths: ["docs/chapter.md"], rootPath: workspace });
    await watcher.start();
    flush();
    await vi.advanceTimersByTimeAsync(0);
    await folder.handleRename(dir, workspace, "manual");
    await vi.advanceTimersByTimeAsync(0);
    expect(pane.tabs.getActiveTab()?.filePath).toBe(next.path);
    expect(calls("watch_paths").at(-1)).toEqual({ paths: [workspace + "/manual/alpha.md", workspace + "/manual/chapter.md"] });
  });
});

// A tree read that began before a successful rename or move is superseded: it
// must publish nothing, clear no selection, and never end or revive the
// identity a renamed tab keeps while the confirming tree is pending.
describe("superseded tree reads and the pending tab identity", () => {
  async function pendingRename() {
    const { state, folder, paneManager, actions } = fixture();
    const before = { ...alpha, path: "docs/alpha.md" };
    const after = { ...alpha, path: "manual/alpha.md" };
    const oldDir: FSEntry = { kind: "directory", name: "docs", path: "docs", children: [before] };
    const newDir: FSEntry = { kind: "directory", name: "manual", path: "manual", children: [after] };
    const sibling: FSEntry = { kind: "file", name: "created.md", path: "created.md" };
    const responses: PromiseWithResolvers<FSEntry[]>[] = [];
    let held = false;
    invoke.mockImplementation(async (command) => {
      if (command === "read_dir") {
        if (!held) return [oldDir, beta];
        const response = Promise.withResolvers<FSEntry[]>();
        responses.push(response);
        return response.promise;
      }
      if (command === "plugin:event|listen") return 1;
    });
    await folder.openFolderPath(workspace);
    const pane = paneManager.activePane();
    const betaId = openDocument(pane, beta, "Beta");
    openDocument(pane, before, "Saved");
    pane.setEditorContent("Unsaved");
    flush();
    held = true;
    const older = folder.refreshRoot(workspace);
    const rename = folder.handleRename(oldDir, workspace, "manual");
    await vi.advanceTimersByTimeAsync(1);
    expect(responses).toHaveLength(2);
    const movedId = pane.tabs.activeTabId()!;
    expect(pane.tabs.getActiveTab()?.filePath).toBe(after.path);
    const olderArrives = async () => { responses[0]!.resolve([oldDir, beta, sibling]); await older; flush(); };
    const newerArrives = async () => { responses[1]!.resolve([newDir, beta, sibling]); await rename; flush(); };
    const switchBack = async () => {
      await actions.activateTab(pane, betaId);
      flush();
      await actions.activateTab(pane, movedId);
      flush();
    };
    const observed = () => ({
      selected: pane.selectedFile()?.path ?? null,
      root: pane.selectedRootId(),
      oldInTree: !!state.findEntryByPath(before.path, workspace),
      newInTree: !!state.findEntryByPath(after.path, workspace),
      buffer: pane.editorContent(),
      reads: calls("read_file"),
      writes: calls("write_file"),
    });
    const release = () => { held = false; };
    return { folder, olderArrives, newerArrives, switchBack, observed, after, responses, pane, release };
  }

  it("keeps the selection and the save target when the older read resolves first", async () => {
    const f = await pendingRename();
    try {
      await f.olderArrives();
      expect(f.observed()).toMatchObject({ selected: f.after.path, oldInTree: true, newInTree: false });
      await f.switchBack();
      await vi.advanceTimersByTimeAsync(1100);
      expect(f.observed()).toMatchObject({
        selected: f.after.path, root: workspace, buffer: "Unsaved",
        // The save reads the file it is about to replace, by its new name (MRK-198).
        reads: [{ path: `${workspace}/${f.after.path}` }],
        writes: [{ path: `${workspace}/${f.after.path}`, content: "Unsaved" }],
      });
    } finally { await f.newerArrives(); }
  });

  it("keeps the selected moved file without a tab switch and publishes only the newer tree", async () => {
    const f = await pendingRename();
    await f.olderArrives();
    await vi.advanceTimersByTimeAsync(1100);
    await f.newerArrives();
    await vi.advanceTimersByTimeAsync(1100);
    expect(f.observed()).toMatchObject({
      selected: f.after.path, oldInTree: false, newInTree: true,
      writes: [{ path: `${workspace}/${f.after.path}`, content: "Unsaved" }],
    });
  });

  it("does not roll the tree or the selection back when the older read resolves last", async () => {
    const f = await pendingRename();
    await f.newerArrives();
    await f.switchBack();
    await f.olderArrives();
    await f.switchBack();
    await vi.advanceTimersByTimeAsync(1100);
    expect(f.observed()).toMatchObject({
      selected: f.after.path, oldInTree: false, newInTree: true,
      writes: [{ path: `${workspace}/${f.after.path}`, content: "Unsaved" }],
    });
  });

  it("rejects a superseded read of refreshAllRoots without clearing the selection", async () => {
    const f = await pendingRename();
    // The fixture holds every read: start the all-roots refresh, then
    // supersede it with a second successful rename.
    const all = f.folder.refreshAllRoots();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.responses).toHaveLength(3);
    // A later successful rename supersedes the all-roots read in flight.
    const again = f.folder.handleRename(
      { kind: "directory", name: "manual", path: "manual", children: [f.after] }, workspace, "guides",
    );
    await vi.advanceTimersByTimeAsync(1);
    expect(f.responses).toHaveLength(4);
    f.responses[2]!.resolve([{ kind: "directory", name: "manual", path: "manual", children: [f.after] }]);
    await all;
    flush();
    expect(f.observed()).toMatchObject({ selected: "guides/alpha.md", root: workspace });
    expect(f.observed().oldInTree).toBe(true);
    f.responses[0]!.resolve([]);
    f.responses[1]!.resolve([]);
    f.responses[3]!.resolve([{
      kind: "directory", name: "guides", path: "guides", children: [{ ...f.after, path: "guides/alpha.md" }],
    }]);
    await again;
  });

  it("ends the pending identity once the confirming tree is published", async () => {
    const f = await pendingRename();
    await f.olderArrives();
    await f.newerArrives();
    expect(f.observed().newInTree).toBe(true);
    // The tab is not reselected; the file then vanishes from disk.
    const remove = f.folder.refreshRoot(workspace);
    await vi.advanceTimersByTimeAsync(1);
    f.responses[2]!.resolve([beta]);
    await remove;
    await f.switchBack();
    await vi.advanceTimersByTimeAsync(1100);
    expect(f.observed()).toMatchObject({ selected: null, oldInTree: false, newInTree: false, writes: [] });
  });

  it("drops the pending identity when its root is closed and reopened", async () => {
    const f = await pendingRename();
    await f.olderArrives();
    await f.folder.handleCloseRoot(workspace);
    f.responses[1]!.resolve([]);
    f.release();
    // The root comes back with a tree that does not list the renamed file.
    await f.folder.openFolderPath(workspace);
    flush();
    const reopened = f.pane.tabs.reopenClosedTab();
    flush();
    expect(reopened).toMatchObject({ rootId: workspace, filePath: f.after.path });
    await vi.advanceTimersByTimeAsync(1100);
    expect(f.observed()).toMatchObject({ selected: null, newInTree: false });
    expect(f.observed().writes).toEqual([]);
  });
});

describe("superseded tree reads around move and close", () => {
  const other = "/other";
  const guide = { ...alpha, path: "docs/alpha.md" };
  const docs: FSEntry = { kind: "directory", name: "docs", path: "docs", children: [guide] };

  async function held() {
    const { state, folder, paneManager } = fixture();
    const reads = new Map<string, PromiseWithResolvers<FSEntry[]>[]>();
    const trees = new Map<string, FSEntry[]>([[workspace, [docs, beta]], [other, []]]);
    let hold = false;
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_dir") {
        const root = String(args.path);
        if (!hold) return trees.get(root);
        const read = Promise.withResolvers<FSEntry[]>();
        reads.set(root, [...(reads.get(root) ?? []), read]);
        return read.promise;
      }
      if (command === "plugin:event|listen") return 1;
    });
    await folder.openFolderPath(other);
    await folder.openFolderPath(workspace);
    const pane = paneManager.activePane();
    openDocument(pane, beta, "Beta");
    openDocument(pane, guide, "Saved");
    pane.setEditorContent("Unsaved");
    flush();
    hold = true;
    return { state, folder, pane, reads, trees, release: () => { hold = false; } };
  }

  it("rejects a read started before a same-root move", async () => {
    const f = await held();
    const older = f.folder.refreshRoot(workspace);
    const move = f.folder.handleMove(docs.children![0]!, "manual", workspace);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.reads.get(workspace)).toHaveLength(2);
    f.reads.get(workspace)![0]!.resolve([docs, beta]);
    await older;
    flush();
    expect(f.pane.selectedFile()?.path).toBe("manual/alpha.md");
    expect(f.state.findEntryByPath(guide.path, workspace)).not.toBeNull();
    const moved = { ...guide, path: "manual/alpha.md" };
    f.reads.get(workspace)![1]!.resolve([{ kind: "directory", name: "manual", path: "manual", children: [moved] }, beta]);
    await move;
    flush();
    expect(f.state.findEntryByPath(guide.path, workspace)).toBeNull();
    expect(f.pane.selectedFile()?.path).toBe("manual/alpha.md");
  });

  it.each([["target", other], ["source", workspace]] as const)(
    "rejects a %s-root read started before a cross-root move",
    async (_side, rootId) => {
      const f = await held();
      const older = f.folder.refreshRoot(rootId);
      const move = f.folder.handleMove(guide, "sub", workspace, other);
      await vi.advanceTimersByTimeAsync(1);
      const source = f.reads.get(workspace)!;
      expect(f.reads.get(rootId)!.length).toBe(rootId === workspace ? 2 : 1);
      // The move's refreshes publish the real layout first.
      source[source.length - 1]!.resolve([beta]);
      await vi.advanceTimersByTimeAsync(1);
      const target = f.reads.get(other)!;
      target[target.length - 1]!.resolve([{
        kind: "directory", name: "sub", path: "sub", children: [{ ...guide, path: "sub/alpha.md" }],
      }]);
      await move;
      flush();
      // The older read then answers with the layout from before the move.
      f.reads.get(rootId)![0]!.resolve(rootId === workspace ? [docs, beta] : []);
      await older;
      flush();
      expect(f.pane.selectedRootId()).toBe(other);
      expect(f.pane.selectedFile()?.path).toBe("sub/alpha.md");
      expect(f.state.findEntryByPath(guide.path, workspace)).toBeNull();
      expect(f.state.findEntryByPath("sub/alpha.md", other)).not.toBeNull();
    },
  );

  it("rejects a read started before its root was closed and reopened", async () => {
    const f = await held();
    const older = f.folder.refreshRoot(workspace);
    await vi.advanceTimersByTimeAsync(1);
    await f.folder.handleCloseRoot(workspace);
    f.release();
    f.trees.set(workspace, [beta]);
    await f.folder.openFolderPath(workspace);
    flush();
    expect(f.state.findEntryByPath(guide.path, workspace)).toBeNull();
    f.reads.get(workspace)![0]!.resolve([docs, beta]);
    await older;
    flush();
    expect(f.state.findEntryByPath(guide.path, workspace)).toBeNull();
  });
});

describe("recovered draft name", () => {
  async function displacedDraft() {
    const { folder, paneManager } = fixture();
    const other = "/other";
    const moved = { ...alpha, path: "sub/alpha.md" };
    const sub: FSEntry = { kind: "directory", path: "sub", name: "sub", children: [] };
    let didMove = false;
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_dir") return args.path === other ? [{ ...sub, children: didMove ? [moved] : [] }] : didMove ? [beta] : [alpha, beta];
      if (command === "move_path") { didMove = true; return; }
      if (command === "plugin:event|listen") return 1;
    });
    await folder.openFolderPath(other);
    await folder.openFolderPath(workspace);
    const pane = paneManager.activePane();
    const stale = pane.tabs.openTab(moved, other, { background: true });
    pane.tabs.updateTabContent(stale, { editorContent: "Stale unsaved", savedContent: "Stale saved" });
    flush();
    openDocument(pane, alpha, "Source saved");
    await folder.handleMove(alpha, "sub", workspace, other);
    await vi.advanceTimersByTimeAsync(10);
    return pane.tabs.reopenClosedTab();
  }

  it.each([
    ["en", "alpha (recovered 1).md"],
    ["pt-BR", "alpha (recuperado 1).md"],
    ["es", "alpha (recuperado 1).md"],
  ] as const)("shows the %s suffix and keeps the internal identity language-independent", async (locale, name) => {
    setLocale(locale, { reload: false });
    try {
      const draft = await displacedDraft();
      expect(draft).toMatchObject({ rootId: SCRATCH_ROOT_ID });
      expect(tabDisplayName(draft!)).toBe(name);
      expect(draft?.filePath).toBe("scratch://alpha (recovered 1).md");
      expect(draft?.id).toBe(`${SCRATCH_ROOT_ID}::scratch://alpha (recovered 1).md`);
    } finally {
      setLocale("en", { reload: false });
    }
  });

  it("stores only the base name: the suffix is derived, never saved in the tab", async () => {
    const draft = await displacedDraft();
    expect(draft?.fileName).toBe("alpha.md");
    expect(tabDisplayName({ fileName: "alpha.md", filePath: "scratch://Untitled-1.md" })).toBe("alpha.md");
    expect(tabDisplayName({ fileName: "alpha (recovered 2).md", filePath: "alpha (recovered 2).md" })).toBe("alpha (recovered 2).md");
  });

  it("re-derives the draft name in the tab bar when the language changes, keeping path and id", async () => {
    const { folder, paneManager } = fixture();
    const other = "/other";
    const moved = { ...alpha, path: "sub/alpha.md" };
    const sub: FSEntry = { kind: "directory", path: "sub", name: "sub", children: [] };
    let didMove = false;
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_dir") return args.path === other ? [{ ...sub, children: didMove ? [moved] : [] }] : didMove ? [beta] : [alpha, beta];
      if (command === "move_path") { didMove = true; return; }
      if (command === "plugin:event|listen") return 1;
    });
    await folder.openFolderPath(other);
    await folder.openFolderPath(workspace);
    const pane = paneManager.activePane();
    const stale = pane.tabs.openTab(moved, other, { background: true });
    pane.tabs.updateTabContent(stale, { editorContent: "Stale unsaved", savedContent: "Stale saved" });
    flush();
    openDocument(pane, alpha, "Source saved");
    await folder.handleMove(alpha, "sub", workspace, other);
    await vi.advanceTimersByTimeAsync(10);
    const draft = pane.tabs.reopenClosedTab()!;
    flush();
    const { getByRole, queryByRole, unmount } = render(() => createComponent(DragDropProvider, {
      get children() {
        return createComponent(TabBar, { paneIndex: 0, tabStore: pane.tabs, onActivateTab: () => {}, onCloseTab: () => {} });
      },
    }));
    try {
      expect(getByRole("button", { name: "alpha (recovered 1).md" })).toBeTruthy();
      switchLocale("pt-BR");
      flush();
      expect(getByRole("button", { name: "alpha (recuperado 1).md" })).toBeTruthy();
      expect(queryByRole("button", { name: "alpha (recovered 1).md" })).toBeNull();
      const kept = pane.tabs.getTab(draft.id)!;
      expect(kept.id).toBe(draft.id);
      expect(kept.filePath).toBe("scratch://alpha (recovered 1).md");
      expect(kept.fileName).toBe("alpha.md");
    } finally {
      switchLocale("en");
      unmount();
    }
  });

  it("names a draft reopened after a language change in the language in use then", async () => {
    const { folder, paneManager } = fixture();
    const other = "/other";
    const moved = { ...alpha, path: "sub/alpha.md" };
    const sub: FSEntry = { kind: "directory", path: "sub", name: "sub", children: [] };
    let didMove = false;
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_dir") return args.path === other ? [{ ...sub, children: didMove ? [moved] : [] }] : didMove ? [beta] : [alpha, beta];
      if (command === "move_path") { didMove = true; return; }
      if (command === "plugin:event|listen") return 1;
    });
    await folder.openFolderPath(other);
    await folder.openFolderPath(workspace);
    const pane = paneManager.activePane();
    const stale = pane.tabs.openTab(moved, other, { background: true });
    pane.tabs.updateTabContent(stale, { editorContent: "Stale unsaved", savedContent: "Stale saved" });
    flush();
    openDocument(pane, alpha, "Source saved");
    await folder.handleMove(alpha, "sub", workspace, other);
    await vi.advanceTimersByTimeAsync(10);
    switchLocale("pt-BR");
    try {
      const draft = pane.tabs.reopenClosedTab()!;
      flush();
      expect(pane.selectedFile()?.name).toBe("alpha (recuperado 1).md");
      expect(draft.filePath).toBe("scratch://alpha (recovered 1).md");
    } finally {
      switchLocale("en");
    }
  });
});

describe("reopening a closed tab whose id a live tab now holds", () => {
  const other = "/other";
  const moved = { ...alpha, path: "sub/alpha.md" };
  const target = `${other}/${moved.path}`;
  const source = `${workspace}/alpha.md`;

  // A closed tab for other::sub/alpha.md, then a background tab moved onto that
  // path: the moved tab takes the canonical id the history entry still carries.
  async function movedOntoClosedPath(history: { editorContent: string; savedContent: string }) {
    const f = fixture();
    const sub: FSEntry = { kind: "directory", path: "sub", name: "sub", children: [] };
    const disk = new Map([[source, "Source on disk"], [target, "Former destination"]]);
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_dir") return args.path === other
        ? [{ ...sub, children: disk.has(target) ? [moved] : [] }]
        : disk.has(source) ? [alpha, beta] : [beta];
      if (command === "move_path") {
        expect(disk.has(target)).toBe(false);
        disk.set(target, disk.get(source)!);
        disk.delete(source);
      }
      if (command === "write_file") disk.set(String(args.path), String(args.content));
      if (command === "plugin:event|listen") return 1;
    });
    await f.folder.openFolderPath(other);
    await f.folder.openFolderPath(workspace);
    const pane = f.paneManager.activePane();
    const stale = pane.tabs.openTab(moved, other, { background: true });
    pane.tabs.updateTabContent(stale, { ...history, editorMode: "split" });
    flush();
    pane.tabs.closeTab(stale);
    const sourceId = pane.tabs.openTab(alpha, workspace, { background: true });
    pane.tabs.updateTabContent(sourceId, { editorContent: "Source on disk", savedContent: "Source on disk" });
    openDocument(pane, beta, "Sibling");
    disk.delete(target);
    await f.folder.refreshRoot(other);
    await f.folder.handleMove(alpha, "sub", workspace, other);
    flush();
    expect(pane.selectedFile()?.path).toBe(beta.path);
    const liveId = `${other}::${moved.path}`;
    expect(pane.tabs.getTab(liveId)?.editorContent).toBe("Source on disk");
    return { ...f, pane, disk, liveId };
  }

  const ids = (pane: PaneStore) => pane.tabs.tabs().map(tab => tab.id);

  it("keeps the unsaved edits of the closed tab as a draft with a new id, never writing them to the moved file", async () => {
    const { pane, disk, liveId } = await movedOntoClosedPath({
      editorContent: "Unsaved former destination", savedContent: "Former destination",
    });
    const reopened = pane.tabs.reopenClosedTab();
    flush();
    expect(new Set(ids(pane)).size).toBe(ids(pane).length);
    expect(ids(pane).filter(id => id === liveId)).toHaveLength(1);
    expect(reopened).toMatchObject({
      rootId: SCRATCH_ROOT_ID, editorContent: "Unsaved former destination", fileName: "alpha.md",
    });
    expect(isScratchPath(reopened?.filePath)).toBe(true);
    expect(reopened?.id).not.toBe(liveId);
    expect(pane.tabs.activeTabId()).toBe(reopened?.id);
    expect(pane.selectedFile()?.path).toBe(reopened?.filePath);
    expect(pane.tabs.getTab(liveId)?.editorContent).toBe("Source on disk");
    await vi.advanceTimersByTimeAsync(2100);
    expect(disk.get(target)).toBe("Source on disk");
    expect(calls("write_file").filter(args => args.path === target)).toEqual([]);
    // The two tabs are operable independently: closing the draft leaves the moved file's tab.
    pane.tabs.closeTab(reopened!.id);
    flush();
    expect(ids(pane)).toContain(liveId);
  });

  it("activates the live tab instead of duplicating it when the closed tab had no unsaved edits", async () => {
    const { pane, liveId } = await movedOntoClosedPath({
      editorContent: "Former destination", savedContent: "Former destination",
    });
    const before = ids(pane);
    const reopened = pane.tabs.reopenClosedTab();
    flush();
    expect(ids(pane)).toEqual(before);
    expect(reopened?.id).toBe(liveId);
    expect(pane.tabs.activeTabId()).toBe(liveId);
    expect(pane.selectedFile()?.path).toBe(moved.path);
  });

  it("activates the live tab when the closed tab's unsaved content is what the live tab holds", async () => {
    const { pane, liveId } = await movedOntoClosedPath({
      editorContent: "Source on disk", savedContent: "Former destination",
    });
    const before = ids(pane);
    const reopened = pane.tabs.reopenClosedTab();
    flush();
    expect(ids(pane)).toEqual(before);
    expect(reopened?.id).toBe(liveId);
    expect(pane.tabs.activeTabId()).toBe(liveId);
  });

  it("reopens a displaced draft, edits it, and leaves the moved tab in sync with disk", async () => {
    const { folder, paneManager, actions } = fixture();
    const disk = new Map([[source, "Source on disk"]]);
    const sub: FSEntry = { kind: "directory", path: "sub", name: "sub", children: [] };
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_dir") return args.path === other
        ? [{ ...sub, children: disk.has(target) ? [moved] : [] }]
        : disk.has(source) ? [alpha, beta] : [beta];
      if (command === "move_path") {
        disk.set(target, disk.get(source)!);
        disk.delete(source);
      }
      if (command === "write_file") disk.set(String(args.path), String(args.content));
      if (command === "plugin:event|listen") return 1;
    });
    await folder.openFolderPath(other);
    await folder.openFolderPath(workspace);
    const pane = paneManager.activePane();
    const stale = pane.tabs.openTab(moved, other, { background: true });
    pane.tabs.updateTabContent(stale, { editorContent: "Stale unsaved", savedContent: "Stale saved" });
    const sibling = openDocument(pane, beta, "Sibling saved");
    pane.setEditorContent("Sibling unsaved");
    flush();
    openDocument(pane, alpha, "Source on disk");
    pane.setEditorContent("Source edited");
    flush();
    await folder.handleMove(alpha, "sub", workspace, other);
    await vi.advanceTimersByTimeAsync(1100);
    const movedId = pane.tabs.activeTabId()!;
    expect(disk.get(target)).toBe("Source edited");
    const recovered = pane.tabs.reopenClosedTab();
    flush();
    expect(pane.editorContent()).toBe("Stale unsaved");
    expect(pane.selectedRootId()).toBe(SCRATCH_ROOT_ID);
    expect(recovered?.filePath).toMatch(/^scratch:\/\//);
    expect(recovered?.id).not.toBe(stale);
    pane.setEditorContent("Draft edited again");
    flush();
    await vi.advanceTimersByTimeAsync(2100);
    await actions.activateTab(pane, movedId);
    flush();
    expect(pane.editorContent()).toBe(disk.get(target));
    await actions.activateTab(pane, sibling);
    flush();
    expect(disk.get(target)).toBe("Source edited");
    // The sibling was left with unsaved text, which is saved too (MRK-250).
    expect(calls("write_file")).toMatchObject([
      { path: `${workspace}/beta.md`, content: "Sibling unsaved" },
      { path: target, content: "Source edited" },
    ]);
    expect(pane.editorContent()).toBe("Sibling unsaved");
    expect(pane.savedContent()).toBe("Sibling unsaved");
  });

  it("does not even ask the resolver about a closed tab without unsaved edits", async () => {
    const { pane, liveId } = await movedOntoClosedPath({
      editorContent: "Former destination", savedContent: "Former destination",
    });
    const asked = vi.fn((closed: TabState) => ({ ...closed, id: "__scratch__::scratch://never.md", rootId: "__scratch__" }));
    pane.tabs.setReopenResolver(asked);
    const before = ids(pane);
    expect(pane.tabs.reopenClosedTab()?.id).toBe(liveId);
    flush();
    expect(asked).not.toHaveBeenCalled();
    expect(ids(pane)).toEqual(before);
  });

  it("never inserts a draft whose id is taken either: it activates the holder", async () => {
    const { pane, liveId } = await movedOntoClosedPath({
      editorContent: "Unsaved former destination", savedContent: "Former destination",
    });
    pane.tabs.setReopenResolver((closed) => ({ ...closed, id: liveId }));
    const before = ids(pane);
    const reopened = pane.tabs.reopenClosedTab();
    flush();
    expect(ids(pane)).toEqual(before);
    expect(reopened?.id).toBe(liveId);
    expect(pane.tabs.activeTabId()).toBe(liveId);
  });

  it("falls back to the live tab when no resolver is set and drops the edits it cannot keep as a draft", async () => {
    const { pane, liveId } = await movedOntoClosedPath({
      editorContent: "Unsaved former destination", savedContent: "Former destination",
    });
    pane.tabs.setReopenResolver(null);
    const before = ids(pane);
    expect(pane.tabs.reopenClosedTab()?.id).toBe(liveId);
    flush();
    expect(ids(pane)).toEqual(before);
  });

  it("reopens with the same id when nothing holds it", async () => {
    const { folder, paneManager } = fixture();
    await folder.openFolderPath(workspace);
    const pane = paneManager.activePane();
    const id = pane.tabs.openTab(alpha, workspace, { background: true });
    openDocument(pane, beta, "Sibling");
    pane.tabs.closeTab(id);
    flush();
    const reopened = pane.tabs.reopenClosedTab();
    flush();
    expect(reopened?.id).toBe(id);
    expect(ids(pane).filter(tabId => tabId === id)).toHaveLength(1);
    expect(pane.tabs.activeTabId()).toBe(id);
  });
});

describe("recovered draft selection from the store alone", () => {
  it("names the selection of the draft that becomes active after a bulk close in the current language", () => {
    const disposers: (() => void)[] = [];
    try {
      const pane = createRoot((dispose) => {
        disposers.push(dispose);
        return createPaneStore("draft-selection");
      });
      const draft = pane.tabs.openTab({ kind: "file", name: "alpha.md", path: "scratch://alpha (recovered 3).md" }, SCRATCH_ROOT_ID);
      const other = pane.tabs.openTab({ kind: "file", name: "beta.md", path: "beta.md" }, workspace);
      flush();
      switchLocale("pt-BR");
      pane.tabs.closeTabs([other]);
      flush();
      expect(pane.tabs.activeTabId()).toBe(draft);
      expect(pane.selectedFile()?.name).toBe("alpha (recuperado 3).md");
    } finally {
      switchLocale("en");
      for (const dispose of disposers) dispose();
    }
  });
});

describe("restoring the last session after a webview reload", () => {
  const otherRoot = "/workspace-two";
  const thirdRoot = "/workspace-three";
  const paneZeroKey = "markdraw-tab-session-pane-0";
  const gone = "No such file or directory (os error 2)";

  function persistedTab(rootId: string, filePath: string, isPinned = false) {
    return {
      id: `${rootId}::${filePath}`,
      filePath,
      rootId,
      fileName: filePath,
      isPinned,
      editorMode: "edit" as const,
    };
  }

  // What App does: the session is read once, when the restore is created.
  function sessionRestore(pane: PaneStore, state: AppState) {
    return createSessionRestore(pane, (filePath, rootId) => state.findEntryByPath(filePath, rootId));
  }

  // Park the directory read of one root (and fail the reads of `missing`).
  function holdRoot(path: string, failing: Record<string, string> = {}) {
    const held = Promise.withResolvers<FSEntry[]>();
    const reached = Promise.withResolvers<void>();
    const fallback = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_dir" && typeof args.path === "string" && args.path in failing) throw failing[args.path];
      // Asked about the root itself, a folder that failed to read answers like the
      // OS: not found only when it is really gone, "is a directory" when it exists.
      if (command === "read_file" && typeof args.path === "string" && args.path in failing) {
        throw failing[args.path] === gone ? gone : "Is a directory (os error 21)";
      }
      if (command === "read_dir" && args.path === path) {
        reached.resolve();
        return held.promise;
      }
      return fallback(command, args);
    });
    return { held, reached };
  }

  function savedSession() {
    return JSON.parse(localStorage.getItem(paneZeroKey) ?? "null") as
      { tabs: { id: string }[]; activeTabId: string | null } | null;
  }

  it("reopens the persisted roots and restores their tabs as needsLoad", async () => {
    const { folder, paneManager, rootPaths, state } = fixture();
    setOpenRoots([
      { id: workspace, path: workspace },
      { id: otherRoot, path: otherRoot },
    ]);
    setTabSession({
      activeTabId: `${otherRoot}::beta.md`,
      tabs: [persistedTab(workspace, "alpha.md"), persistedTab(otherRoot, "beta.md", true)],
    }, paneZeroKey);
    const pane = paneManager.activePane();
    const restore = sessionRestore(pane, state);

    expect(await folder.restoreOpenRoots()).toEqual([workspace, otherRoot]);
    expect(Array.from(rootPaths().keys())).toEqual([workspace, otherRoot]);
    expect(restore.rootsChanged(rootPaths().keys())).toBeNull();
    flush();

    const tabs = pane.tabs.tabs();
    expect(tabs.map((tab) => tab.id)).toEqual([`${workspace}::alpha.md`, `${otherRoot}::beta.md`]);
    // Every restored tab must read its content from disk before activation.
    expect(tabs.map((tab) => tab.needsLoad)).toEqual([true, true]);
    expect(pane.tabs.getTab(`${otherRoot}::beta.md`)?.isPinned).toBe(true);
    // Nothing is active until the whole batch is known; then the saved active
    // tab wins even though its root opened last.
    expect(pane.tabs.activeTabId()).toBeNull();
    expect(restore.settle([workspace, otherRoot])).toBe(`${otherRoot}::beta.md`);
  });

  it("restores per root: a root opened later restores only its own tabs, without a new activation", async () => {
    const { folder, paneManager, rootPaths, state } = fixture();
    setOpenRoots([{ id: workspace, path: workspace }]);
    setTabSession({
      activeTabId: `${workspace}::alpha.md`,
      tabs: [persistedTab(workspace, "alpha.md"), persistedTab(thirdRoot, "beta.md")],
    }, paneZeroKey);
    const pane = paneManager.activePane();
    const restore = sessionRestore(pane, state);
    expect(await folder.restoreOpenRoots()).toEqual([workspace]);

    expect(restore.rootsChanged(rootPaths().keys())).toBeNull();
    expect(restore.settle([workspace])).toBe(`${workspace}::alpha.md`);
    flush();
    expect(pane.tabs.tabs()).toHaveLength(1);

    // Same roots again: nothing is replayed, and no activation is requested.
    expect(restore.rootsChanged(rootPaths().keys())).toBeNull();
    expect(pane.tabs.tabs()).toHaveLength(1);

    // The settled session no longer keeps the tab of a folder that was not
    // reopened, so storage has lost it by now...
    await vi.advanceTimersByTimeAsync(501);
    expect(savedSession()?.tabs.map(({ id }) => id)).toEqual([`${workspace}::alpha.md`]);

    // ...yet a folder opened later still brings its own saved tab, from the
    // stable snapshot rather than from the storage rewritten since, and only it.
    expect(await folder.openFolderPath(thirdRoot)).toBe(true);
    flush();
    expect(restore.rootsChanged(rootPaths().keys())).toBeNull();
    flush();
    expect(pane.tabs.tabs().map((tab) => tab.id)).toEqual([
      `${workspace}::alpha.md`,
      `${thirdRoot}::beta.md`,
    ]);
  });

  it("keeps the tabs of a root whose read outlasts the tab-store debounce, and activates the saved one when it opens last", async () => {
    const { folder, paneManager, rootPaths, state } = fixture();
    const a = persistedTab(workspace, "alpha.md");
    const b = persistedTab(otherRoot, "beta.md");
    setOpenRoots([{ id: workspace, path: workspace }, { id: otherRoot, path: otherRoot }]);
    setTabSession({ tabs: [a, b], activeTabId: b.id }, paneZeroKey);
    const pane = paneManager.activePane();
    const restore = sessionRestore(pane, state);
    const pending = holdRoot(otherRoot);

    const restoring = folder.restoreOpenRoots();
    await pending.reached.promise;
    flush();
    expect(restore.rootsChanged(rootPaths().keys())).toBeNull();
    flush();
    expect(pane.tabs.tabs().map(({ id }) => id)).toEqual([a.id]);

    // The tab store rewrites its key after 500ms: the pending root's tab and
    // the saved active tab must survive that write.
    await vi.advanceTimersByTimeAsync(501);
    expect(savedSession()?.tabs.map(({ id }) => id)).toEqual([a.id, b.id]);
    expect(savedSession()?.activeTabId).toBe(b.id);

    pending.held.resolve([beta]);
    await restoring;
    flush();
    expect(restore.rootsChanged(rootPaths().keys())).toBeNull();
    flush();
    expect(pane.tabs.tabs().map(({ id }) => id)).toEqual([a.id, b.id]);
    expect(restore.settle([workspace, otherRoot])).toBe(b.id);
  });

  it("settling keeps the tabs of a root that failed to open and drops those of a confirmed-missing root", async () => {
    const { folder, paneManager, rootPaths, state } = fixture();
    const a = persistedTab(workspace, "alpha.md");
    const locked = persistedTab(otherRoot, "beta.md");
    const missing = persistedTab(thirdRoot, "beta.md");
    setOpenRoots([workspace, otherRoot, thirdRoot].map((path) => ({ id: path, path })));
    setTabSession({ tabs: [a, locked, missing], activeTabId: a.id }, paneZeroKey);
    const pane = paneManager.activePane();
    const restore = sessionRestore(pane, state);
    holdRoot("/unused", { [otherRoot]: "Permission denied (os error 13)", [thirdRoot]: gone });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(await folder.restoreOpenRoots()).toEqual([workspace]);
    warnSpy.mockRestore();
    expect(restore.rootsChanged(rootPaths().keys())).toBeNull();
    expect(restore.settle(folder.savedRootIds())).toBe(a.id);
    flush();
    await vi.advanceTimersByTimeAsync(501);

    expect(getOpenRoots().map(({ path }) => path)).toEqual([workspace, otherRoot]);
    expect(savedSession()?.tabs.map(({ id }) => id)).toEqual([a.id, locked.id]);
  });

  it("an in-flight restore cannot reopen a root the user opened and closed meanwhile", async () => {
    const { folder, rootPaths } = fixture();
    setOpenRoots([{ id: workspace, path: workspace }]);
    const initialRead = Promise.withResolvers<FSEntry[]>();
    const started = Promise.withResolvers<void>();
    const fallback = invoke.getMockImplementation()!;
    let count = 0;
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_dir" && args.path === workspace && ++count === 1) {
        started.resolve();
        return initialRead.promise;
      }
      return fallback(command, args);
    });
    const restoring = folder.restoreOpenRoots();
    await started.promise;
    expect(await folder.openFolderPath(workspace)).toBe(true);
    await folder.handleCloseRoot(workspace);
    flush();
    expect(rootPaths().size).toBe(0);

    initialRead.resolve([alpha]);
    await restoring;
    flush();

    expect({
      roots: [...rootPaths().keys()],
      saved: getOpenRoots().map(({ path }) => path),
      registry: calls("mcp_set_roots").at(-1)?.roots,
    }).toEqual({ roots: [], saved: [], registry: [] });
  });

  it("activates a tab that is still open when the saved active tab's root was closed during startup", async () => {
    const { folder, paneManager, rootPaths, state } = fixture();
    const a = persistedTab(workspace, "alpha.md");
    const b = persistedTab(otherRoot, "beta.md");
    setOpenRoots([workspace, otherRoot].map((path) => ({ id: path, path })));
    setTabSession({ tabs: [a, b], activeTabId: a.id }, paneZeroKey);
    const pane = paneManager.activePane();
    const restore = sessionRestore(pane, state);
    const pending = holdRoot(otherRoot);

    const restoring = folder.restoreOpenRoots();
    await pending.reached.promise;
    flush();
    expect(restore.rootsChanged(rootPaths().keys())).toBeNull();
    flush();
    expect(pane.tabs.tabs().map(({ id }) => id)).toEqual([a.id]);
    // The user closes the root of the saved active tab while the other still reads.
    await folder.handleCloseRoot(workspace);
    flush();
    expect(pane.tabs.tabs()).toEqual([]);

    pending.held.resolve([beta]);
    await restoring;
    flush();
    expect(restore.rootsChanged(rootPaths().keys())).toBeNull();
    flush();
    expect(pane.tabs.tabs().map(({ id }) => id)).toEqual([b.id]);
    expect(restore.settle(folder.savedRootIds())).toBe(b.id);
  });

  it("keeps the activation pending until a restored tab is still open", async () => {
    const { folder, paneManager, rootPaths, state } = fixture();
    const a = persistedTab(workspace, "alpha.md");
    const b = persistedTab(otherRoot, "beta.md");
    setOpenRoots([workspace, otherRoot].map((path) => ({ id: path, path })));
    setTabSession({ tabs: [a, b], activeTabId: a.id }, paneZeroKey);
    const pane = paneManager.activePane();
    const restore = sessionRestore(pane, state);
    holdRoot("/unused", { [otherRoot]: "Permission denied (os error 13)" });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(await folder.restoreOpenRoots()).toEqual([workspace]);
    warnSpy.mockRestore();
    expect(restore.rootsChanged(rootPaths().keys())).toBeNull();
    flush();
    await folder.handleCloseRoot(workspace);
    flush();
    // Nothing alive to activate: the activation is not consumed.
    expect(restore.settle(folder.savedRootIds())).toBeNull();
    expect(pane.tabs.activeTabId()).toBeNull();

    // The root that failed opens later: its tab is the one to activate.
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_dir") return args.path === otherRoot ? [beta] : [alpha, beta];
      if (command === "plugin:event|listen") return 1;
    });
    expect(await folder.openFolderPath(otherRoot)).toBe(true);
    expect(restore.rootsChanged(rootPaths().keys())).toBe(b.id);
    flush();
    expect(restore.rootsChanged(rootPaths().keys())).toBeNull();
  });

  it("settles without an inventory by keeping the saved tabs' roots pending, then restores them when their folder opens", async () => {
    const { folder, paneManager, rootPaths, state } = fixture();
    const a = persistedTab(workspace, "alpha.md");
    const b = persistedTab(otherRoot, "beta.md");
    setTabSession({ tabs: [a, b], activeTabId: b.id }, paneZeroKey);
    const pane = paneManager.activePane();
    const restore = sessionRestore(pane, state);
    folder.adoptSessionRoots(restore.rootIds());

    expect(await folder.restoreOpenRoots()).toEqual([]);
    expect(folder.savedRootIds()).toEqual([workspace, otherRoot]);
    expect(restore.settle(folder.savedRootIds())).toBeNull();
    await vi.advanceTimersByTimeAsync(501);
    expect(savedSession()?.tabs.map(({ id }) => id)).toEqual([a.id, b.id]);
    expect(savedSession()?.activeTabId).toBe(b.id);

    // Opening one folder later restores only its tabs and keeps the other's.
    expect(await folder.openFolderPath(otherRoot)).toBe(true);
    expect(restore.rootsChanged(rootPaths().keys())).toBe(b.id);
    flush();
    await vi.advanceTimersByTimeAsync(501);
    expect(savedSession()?.tabs.map(({ id }) => id)).toEqual([b.id, a.id]);
  });

  it("keeps a legacy root's tabs through the partial list the first session wrote and a second restart", async () => {
    const b = persistedTab(otherRoot, "beta.md");
    setTabSession({ tabs: [b], activeTabId: b.id }, paneZeroKey);

    // First start after the update: no list yet; the user opens an unrelated folder.
    const first = fixture();
    const firstRestore = sessionRestore(first.paneManager.activePane(), first.state);
    first.folder.adoptSessionRoots(firstRestore.rootIds());
    expect(await first.folder.restoreOpenRoots()).toEqual([]);
    expect(firstRestore.settle(first.folder.savedRootIds())).toBeNull();
    expect(await first.folder.openFolderPath(workspace)).toBe(true);
    await vi.advanceTimersByTimeAsync(501);
    expect(getOpenRoots()).toEqual([{ id: workspace, path: workspace }]);
    expect(savedSession()?.tabs.map(({ id }) => id)).toEqual([b.id]);

    // Second start: the list exists but only holds the folder opened since.
    const second = fixture();
    const secondRestore = sessionRestore(second.paneManager.activePane(), second.state);
    second.folder.adoptSessionRoots(secondRestore.rootIds());
    expect(await second.folder.restoreOpenRoots()).toEqual([workspace]);
    secondRestore.rootsChanged(second.rootPaths().keys());
    expect(secondRestore.settle(second.folder.savedRootIds())).toBeNull();
    await vi.advanceTimersByTimeAsync(501);
    expect(savedSession()?.tabs.map(({ id }) => id)).toEqual([b.id]);

    // The control: the folder opens later and the saved tab comes back.
    expect(await second.folder.openFolderPath(otherRoot)).toBe(true);
    expect(secondRestore.rootsChanged(second.rootPaths().keys())).toBe(b.id);
  });

  it("drops a legacy root's tabs once its directory is confirmed gone, and only then", async () => {
    const b = persistedTab(otherRoot, "beta.md");
    const c = persistedTab(thirdRoot, "gamma.md");
    setTabSession({ tabs: [b, c], activeTabId: b.id }, paneZeroKey);
    // A previous start already parked both roots; the list is the partial one.
    setOpenRoots([{ id: workspace, path: workspace }]);
    setPendingTabRoots([otherRoot, thirdRoot]);
    holdRoot("/unused", { [thirdRoot]: gone });
    const { folder, paneManager, state } = fixture();
    const restore = sessionRestore(paneManager.activePane(), state);
    folder.adoptSessionRoots(restore.rootIds());

    await folder.restoreOpenRoots();
    restore.settle(folder.savedRootIds());
    await vi.advanceTimersByTimeAsync(501);

    expect(folder.savedRootIds()).toEqual([workspace, otherRoot]);
    expect(savedSession()?.tabs.map(({ id }) => id)).toEqual([b.id]);
  });

  it("preserves a root when two recursive reads return an unqualified not-found but the root still answers", async () => {
    const { folder } = fixture();
    setOpenRoots([{ id: workspace, path: workspace }]);
    const fallback = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_dir" && args.path === workspace) throw gone;
      // The root path itself still exists: reading it fails as "is a directory".
      if (command === "read_file" && args.path === workspace) throw "Is a directory (os error 21)";
      return fallback(command, args);
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(await folder.restoreOpenRoots()).toEqual([]);
    warnSpy.mockRestore();

    expect(calls("read_dir")).toHaveLength(2);
    expect(getOpenRoots()).toEqual([{ id: workspace, path: workspace }]);
    expect(folder.savedRootIds()).toEqual([workspace]);
  });

  it("starts clean when the root storage is missing", async () => {
    const { folder, paneManager, rootPaths, state } = fixture();
    const pane = paneManager.activePane();
    const restore = sessionRestore(pane, state);
    expect(await folder.restoreOpenRoots()).toEqual([]);
    expect(rootPaths().size).toBe(0);

    expect(restore.settle([])).toBeNull();
    expect(pane.tabs.tabs()).toEqual([]);
  });

  it("starts clean when the root storage is corrupt or from another version", async () => {
    const { folder, paneManager, rootPaths, state } = fixture();
    localStorage.setItem("markdraw-open-roots-v1", "{not json");
    expect(await folder.restoreOpenRoots()).toEqual([]);

    localStorage.setItem("markdraw-open-roots-v1", JSON.stringify([{ path: workspace }]));
    expect(getOpenRoots()).toEqual([]);
    expect(await folder.restoreOpenRoots()).toEqual([]);

    const pane = paneManager.activePane();
    expect(sessionRestore(pane, state).rootsChanged([workspace])).toBeNull();
    expect(rootPaths().size).toBe(0);
    expect(pane.tabs.tabs()).toEqual([]);
  });

  it("reopens the roots but activates nothing when no tab session was persisted", async () => {
    const { folder, paneManager, rootPaths, state } = fixture();
    setOpenRoots([{ id: workspace, path: workspace }]);
    const pane = paneManager.activePane();
    const restore = sessionRestore(pane, state);

    expect(await folder.restoreOpenRoots()).toEqual([workspace]);
    expect(restore.rootsChanged(rootPaths().keys())).toBeNull();
    expect(restore.settle([workspace])).toBeNull();
    expect(pane.tabs.tabs()).toEqual([]);
    // The root itself is open and selected, so the user lands on the folder.
    expect(pane.selectedRootId()).toBe(workspace);
  });

  it("saves the open document to its own root after another folder is opened", async () => {
    const { folder, paneManager } = fixture();
    expect(await folder.openFolderPath(workspace)).toBe(true);
    const pane = paneManager.activePane();
    openDocument(pane, alpha, "Alpha buffer");

    // Opening a second folder moves the selected root, not the open tab.
    expect(await folder.openFolderPath(otherRoot)).toBe(true);
    flush();
    expect(pane.selectedRootId()).toBe(otherRoot);
    pane.setEditorContent("Edited alpha");
    flush();
    await vi.advanceTimersByTimeAsync(1000);

    expect(calls("write_file")).toEqual([{ path: `${workspace}/alpha.md`, content: "Edited alpha" }]);
    expect(pane.savedContent()).toBe("Edited alpha");
  });

  it("restoring a second folder in the background keeps the selection and the save target", async () => {
    const { folder, paneManager } = fixture();
    setOpenRoots([{ id: workspace, path: workspace }, { id: otherRoot, path: otherRoot }]);
    expect(await folder.openFolderPath(workspace)).toBe(true);
    const pane = paneManager.activePane();
    openDocument(pane, alpha, "Alpha buffer");

    expect(await folder.restoreOpenRoots()).toEqual([workspace, otherRoot]);
    flush();
    expect(pane.selectedRootId()).toBe(workspace);
    pane.setEditorContent("Edited alpha");
    flush();
    await folder.handleEditorSave();

    expect(calls("write_file")).toEqual([{ path: `${workspace}/alpha.md`, content: "Edited alpha" }]);
  });
});

// The real `App`, mounted: the reload bug lived in how App wires the startup
// (`runColdStart`, the session restore and the root-publishing effect), which
// calling the helpers directly cannot prove. Only the IPC is simulated.
describe("the mounted app restores the saved session at startup", () => {
  const otherRoot = "/workspace-two";
  const sessionKey = "markdraw-tab-session-pane-0";
  const missing = "No such file or directory (os error 2)";

  function persistedTab(rootId: string, filePath: string) {
    return {
      id: `${rootId}::${filePath}`, filePath, rootId, fileName: filePath,
      isPinned: true, editorMode: "edit" as const,
    };
  }

  async function settleApp(rounds = 12) {
    for (let i = 0; i < rounds; i++) {
      await vi.advanceTimersByTimeAsync(0);
      flush();
    }
  }

  // The first import transforms the whole app: far past the 5s default on a
  // busy machine.
  const APP_TIMEOUT = 60_000;

  // The app keeps one worker for the whole file, so the tests that need a
  // finished conversion turn the answers on here, not on a new stub.
  let workerAnswers = false;
  let workerHtml = "<p>content</p>";

  /** Answers a command before the default tree does; undefined leaves it to the tree. */
  type AppAnswer = (command: string, args: Record<string, unknown>) => Promise<unknown> | undefined;

  async function mountApp(options: {
    held?: Record<string, Promise<FSEntry[]>>;
    args?: string[];
    answer?: AppAnswer;
    /** Receives every handler the app hands to the system; returns its id. */
    transformCallback?: (callback: (message: unknown) => void) => number;
  } = {}) {
    const tree: Record<string, FSEntry[]> = { [workspace]: [alpha, beta], [otherRoot]: [beta] };
    invoke.mockImplementation(async (command, args) => {
      const answered = options.answer?.(command, args);
      if (answered) return answered;
      switch (command) {
        case "read_dir": {
          const path = args.path as string;
          if (options.held?.[path]) return options.held[path];
          if (path in tree) return tree[path];
          throw missing;
        }
        case "rename_file":
          tree[workspace] = [alpha, { ...beta, name: "renamed.md", path: "renamed.md" }];
          return;
        case "get_startup_args": return options.args ?? [];
        case "plugin:event|listen": return 1;
        case "ai_mcp_list_servers":
        case "mcp_discover":
        case "skills_discover": return [];
        case "read_file": {
          // Asking a root path itself (to confirm it is gone) answers like the OS:
          // not found for a folder that vanished, "is a directory" for one that exists.
          const path = args.path as string;
          if (path in tree) throw "Is a directory (os error 21)";
          if (!path.includes("/", 1)) throw missing;
          return "# content";
        }
      }
    });
    vi.stubGlobal("__TAURI_INTERNALS__", {
      invoke, transformCallback: options.transformCallback ?? (() => 1),
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
    });
    // The converter worker is a Vite `?worker`; the app only needs it to exist.
    vi.stubGlobal("Worker", class {
      onmessage: ((event: { data: unknown }) => void) | null = null;
      postMessage({ id }: { id: number }) {
        if (workerAnswers) queueMicrotask(() => this.onmessage?.({ data: { id, html: workerHtml, error: null } }));
      }
      terminate() {}
      addEventListener() {}
      removeEventListener() {}
    });
    const { App } = await import("../../../../apps/desktop/src/app.tsx");
    const view = render(() => createComponent(App, {}));
    disposeFixtures.push(async () => {
      view.unmount();
      await settleApp(3);
    });
    flush();
    await settleApp();
  }

  const tabIds = () => Array.from(document.querySelectorAll("[data-tab-id]"), (el) => el.getAttribute("data-tab-id"));
  const activeTabId = () => document.querySelector(".tab-bar-item-active")?.closest("[data-tab-id]")?.getAttribute("data-tab-id") ?? null;
  const commandOrder = () => invoke.mock.calls.map(([command, args]) => `${command}:${(args as { path?: string })?.path ?? ""}`);

  // MRK-254: what is read slowly is for the chat that was on the screen when
  // the person asked, read in the request of each chat.
  describe("a file read slowly goes to the chat it was added in", () => {
    let sent: { chat?: string; content: string }[] = [];
    beforeEach(() => {
      sent = [];
      mounted.provider = {
        async *chat(messages, options) {
          sent.push({ ...(options?.sessionId ? { chat: options.sessionId } : {}), content: messages.at(-1)!.content });
          yield { type: "done" };
        },
        complete: async () => "",
        embed: async () => [],
      };
    });
    afterEach(() => delete mounted.provider);

    const openChat = async (): Promise<string> => {
      const id = mounted.state!.newChat();
      flush();
      await settleApp(3);
      return id;
    };
    /** What a message sent now in the chat `id` takes to the provider. */
    const asked = async (id: string): Promise<string> => {
      const { aiSessions } = mounted.state!;
      await aiSessions.storeFor(id)!.sendMessage("hi");
      await settleApp(3);
      return sent.filter(({ chat }) => chat === aiSessions.draftIdOf(id)).at(-1)!.content;
    };

    // The PDF is one that cannot be read: its notice is attached by the same
    // call as its text, and needs no real PDF here.
    it.each([
      ["a text file", "slow.md", (read: PromiseWithResolvers<string>) => read.resolve("SLOW-TEXT"), "SLOW-TEXT"],
      ["a PDF", "slow.pdf", (read: PromiseWithResolvers<string>) => read.reject("offline"), "slow.pdf"],
    ])("%s from the tree", async (_what, name, finish, mark) => {
      setOpenRoots([{ id: workspace, path: workspace }]);
      const read = Promise.withResolvers<string>();
      let reads = 0;
      const begin = (path: unknown) => (String(path).includes(name) ? ((reads += 1), read.promise) : undefined);
      await mountApp({
        held: { [workspace]: Promise.resolve([{ kind: "file", name, path: name }]) },
        answer: (command, args) => (/^read_(?!dir)/.test(command) ? begin(args.path) : undefined),
      });
      vi.stubGlobal("fetch", (url: unknown) => begin(url) ?? Promise.reject(new Error("offline")));
      vi.stubGlobal("__TAURI_INTERNALS__", {
        ...(globalThis as unknown as { __TAURI_INTERNALS__: object }).__TAURI_INTERNALS__,
        convertFileSrc: (path: string) => path,
      });
      const first = await openChat();
      const row = Array.from(document.querySelectorAll(".tree-item")).find((el) => el.textContent?.includes(name))!;
      for (const el of [row, ...row.querySelectorAll("*")]) el.dispatchEvent(new CustomEvent("tree-add-to-chat"));
      await settleApp(3);
      expect(reads).toBeGreaterThan(0);
      const second = await openChat();
      finish(read);
      await settleApp(20);
      expect(await asked(second)).toBe("hi");
      expect(await asked(first)).toContain(mark);
    }, APP_TIMEOUT);

    it("the selection of a drawing, with no reference to it in the field of the other chat", async () => {
      const name = "slow.excalidraw";
      setOpenRoots([{ id: workspace, path: workspace }]);
      const tab = persistedTab(workspace, name);
      setTabSession({ tabs: [tab], activeTabId: tab.id }, sessionKey);
      await mountApp({
        held: { [workspace]: Promise.resolve([{ kind: "file", name, path: name }]) },
        answer: (command) =>
          command === "read_file" ? Promise.resolve('{"type":"excalidraw","elements":[]}') : undefined,
      });
      await vi.waitFor(async () => {
        await settleApp(1);
        expect(document.querySelector("z-frame")).not.toBeNull();
      });
      const first = await openChat();
      const scene = Promise.withResolvers<unknown>();
      const getScene = vi.fn(() => scene.promise);
      Object.assign(document.querySelector("z-frame")!, { getScene });
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "i", ctrlKey: true, bubbles: true, cancelable: true }),
      );
      await settleApp(3);
      expect(getScene).toHaveBeenCalledTimes(1);
      const second = await openChat();
      scene.resolve({
        elements: [{ id: "x", type: "text", text: "SHAPE-TEXT" }],
        appState: { selectedElementIds: { x: true } },
        files: {},
      });
      await settleApp(20);
      expect(document.querySelector<HTMLTextAreaElement>(".ai-composer-input")!.value).toBe("");
      expect(await asked(second)).toBe("hi");
      expect(await asked(first)).toContain("SHAPE-TEXT");
    }, APP_TIMEOUT);
  });

  it("reopens the folders and tabs after a reload, whatever order they finish in", async () => {
    const a = persistedTab(workspace, "alpha.md");
    const b = persistedTab(otherRoot, "beta.md");
    setOpenRoots([workspace, otherRoot].map((path) => ({ id: path, path })));
    setTabSession({ tabs: [a, b], activeTabId: b.id }, sessionKey);
    const second = Promise.withResolvers<FSEntry[]>();

    await mountApp({ held: { [otherRoot]: second.promise } });

    // Folder one is open and its tab is restored in the background; folder two
    // is still reading, so nothing is active and the command-line step waits.
    expect(tabIds()).toEqual([a.id]);
    expect(activeTabId()).toBeNull();
    expect(commandOrder()).not.toContain("get_startup_args:");

    // The tab store's debounced write must not erase the pending folder's tab.
    await vi.advanceTimersByTimeAsync(501);
    expect(JSON.parse(localStorage.getItem(sessionKey)!)).toMatchObject({
      tabs: [{ id: a.id }, { id: b.id }], activeTabId: b.id,
    });

    second.resolve([beta]);
    await settleApp();

    expect(tabIds()).toEqual([a.id, b.id]);
    expect(activeTabId()).toBe(b.id);
    expect(calls("mcp_set_roots").at(-1)).toEqual({
      roots: [{ path: workspace, name: "workspace" }, { path: otherRoot, name: "workspace-two" }],
    });
    const order = commandOrder();
    expect(order.indexOf("get_startup_args:")).toBeGreaterThan(order.lastIndexOf(`read_dir:${otherRoot}`));
  }, APP_TIMEOUT);

  it("keeps the saved tabs when the update from a version without the folder list starts the app", async () => {
    const a = persistedTab(workspace, "alpha.md");
    const b = persistedTab(otherRoot, "beta.md");
    setTabSession({ tabs: [a, b], activeTabId: b.id }, sessionKey);
    expect(localStorage.getItem("markdraw-open-roots-v1")).toBeNull();

    await mountApp();
    expect(tabIds()).toEqual([]);
    await vi.advanceTimersByTimeAsync(501);

    // Nothing is open, so nothing is restored, and nothing is erased either.
    expect(JSON.parse(localStorage.getItem(sessionKey)!)).toMatchObject({
      tabs: [{ id: a.id }, { id: b.id }], activeTabId: b.id,
    });
    expect(JSON.parse(localStorage.getItem("markdraw-pending-tab-roots-v1")!)).toEqual([workspace, otherRoot]);
  }, APP_TIMEOUT);

  it("keeps the legacy tabs of another folder when the list the first session wrote is partial", async () => {
    const b = persistedTab(otherRoot, "beta.md");
    setTabSession({ tabs: [b], activeTabId: b.id }, sessionKey);

    // First start after the update, then the user opened an unrelated folder.
    await mountApp();
    cleanup();
    setOpenRoots([{ id: workspace, path: workspace }]);
    expect(JSON.parse(localStorage.getItem(sessionKey)!).tabs.map(({ id }: { id: string }) => id)).toEqual([b.id]);

    // Second start: the folder opens, the other one is not in the list.
    await mountApp();
    expect(tabIds()).toEqual([]);
    await vi.advanceTimersByTimeAsync(501);

    expect(JSON.parse(localStorage.getItem(sessionKey)!)).toMatchObject({ tabs: [{ id: b.id }], activeTabId: b.id });
    expect(getOpenRoots()).toEqual([{ id: workspace, path: workspace }]);
  }, APP_TIMEOUT);

  // MRK-166: the process of the page ended too many times, so `page_ends.rs` asks
  // for a page without the saved tabs.
  describe("the page opens without the tabs that may end it", () => {
    const first = persistedTab(workspace, "alpha.md");
    const second = persistedTab(workspace, "beta.md");
    const right = persistedTab(otherRoot, "beta.md");
    const rightKey = "markdraw-tab-session-pane-1";
    const session = (key: string) => JSON.parse(localStorage.getItem(key)!);
    const notices = () => document.querySelector('[aria-label="Notifications"]')?.textContent ?? "";
    const mark = globalThis as { __MARKDRAW_SAFE_OPENING__?: boolean };
    const row = (name: string) => Array.from(document.querySelectorAll<HTMLElement>(".tree-name"))
      .find((element) => element.textContent === name)!;
    /** The next start of the app, or a page that comes back, with its tabs. */
    const nextPage = async (options: Parameters<typeof mountApp>[0] = {}) => {
      await vi.advanceTimersByTimeAsync(501);
      cleanup();
      await mountApp(options);
    };

    beforeEach(() => {
      setOpenRoots([workspace, otherRoot].map((path) => ({ id: path, path })));
      mark.__MARKDRAW_SAFE_OPENING__ = true;
    });
    afterEach(() => { delete mark.__MARKDRAW_SAFE_OPENING__; });

    it("opens the folders and no file, says which files were open, and keeps them for the next start", async () => {
      localStorage.setItem(layoutKey, JSON.stringify({ paneCount: 2, activePaneIndex: 0 }));
      const draft = persistedTab("__scratch__", "scratch://Untitled-1.md");
      setTabSession({ tabs: [first, draft, second], activeTabId: second.id }, sessionKey);
      setTabSession({ tabs: [right], activeTabId: right.id }, rightKey);

      await mountApp({ args: [`${workspace}/alpha.md`] });
      await vi.advanceTimersByTimeAsync(501);

      expect(document.querySelectorAll(".workspace-root-name")).toHaveLength(2);
      expect(tabIds()).toEqual([]);
      expect(notices()).toContain("The window stopped several times");
      expect(notices()).toContain("one of these files may be the cause: alpha.md, beta.md. Open them");
      expect(session(sessionKey)).toMatchObject({
        tabs: [{ id: first.id }, { id: draft.id }, { id: second.id }], activeTabId: second.id,
      });
      expect(session(rightKey)).toMatchObject({ tabs: [{ id: right.id }], activeTabId: right.id });

      // Only this page: the mark is gone, and the next one has the tabs.
      expect(mark.__MARKDRAW_SAFE_OPENING__).toBeUndefined();
      cleanup();
      await mountApp();
      expect(tabIds()).toEqual([first.id, second.id, right.id]);
    }, APP_TIMEOUT);

    it("keeps the saved tabs when a file is opened there", async () => {
      setTabSession({ tabs: [first, second], activeTabId: first.id }, sessionKey);
      await mountApp();
      Array.from(document.querySelectorAll<HTMLElement>(".tree-name"))
        .find((name) => name.textContent === "beta.md")!.click();
      await settleApp();
      expect(tabIds()).toEqual([second.id]);
      await vi.advanceTimersByTimeAsync(501);
      expect(session(sessionKey).activeTabId).toBe(second.id);
      expect(session(sessionKey).tabs.map(({ id }: { id: string }) => id).sort()).toEqual([first.id, second.id]);
    }, APP_TIMEOUT);

    // The usual page is the control: its tabs were open, and move with the split.
    it.each([["safe", true], ["usual", false]])("closing the split of a %s page keeps the tabs of both panes, in order", async (_page, safe) => {
      if (!safe) delete mark.__MARKDRAW_SAFE_OPENING__;
      localStorage.setItem(layoutKey, JSON.stringify({ paneCount: 2, activePaneIndex: 0 }));
      setTabSession({ tabs: [second, first], activeTabId: first.id }, sessionKey);
      setTabSession({ tabs: [right, first], activeTabId: right.id }, rightKey);
      await mountApp();
      expect(document.querySelectorAll("[data-pane-index]")).toHaveLength(2);
      document.querySelector<HTMLElement>('[aria-label="Split editor"]')!.click();
      await settleApp();
      expect(document.querySelectorAll("[data-pane-index]")).toHaveLength(1);
      await nextPage();
      expect(tabIds()).toEqual([second.id, first.id, right.id]);
      expect(activeTabId()).toBe(first.id);
    }, APP_TIMEOUT);

    // The saved tab of the right pane is opened for good in the left one before.
    it.each([["safe", true], ["usual", false]])("a tab closed after the split of a %s page closed does not come back", async (_page, safe) => {
      if (!safe) delete mark.__MARKDRAW_SAFE_OPENING__;
      localStorage.setItem(layoutKey, JSON.stringify({ paneCount: 2, activePaneIndex: 0 }));
      setTabSession({ tabs: [first], activeTabId: first.id }, sessionKey);
      setTabSession({ tabs: [second], activeTabId: second.id }, rightKey);
      await mountApp();
      row("beta.md").dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      await settleApp();
      document.querySelector<HTMLElement>('[aria-label="Split editor"]')!.click();
      await settleApp();
      expect(document.querySelectorAll("[data-pane-index]")).toHaveLength(1);
      document.querySelector<HTMLElement>(`[data-tab-id="${second.id}"] .tab-bar-item-close`)!.click();
      await settleApp();
      await nextPage();
      expect(tabIds()).toEqual([first.id]);
    }, APP_TIMEOUT);

    it("a file renamed there comes back with its new name", async () => {
      setTabSession({ tabs: [first, second], activeTabId: second.id }, sessionKey);
      await mountApp();
      row("beta.md").closest(".tree-item")!.dispatchEvent(new Event("tree-rename"));
      await settleApp();
      const label = document.querySelector<HTMLElement>(".tree-name-editing")!;
      label.textContent = "renamed.md";
      label.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await settleApp();
      expect(calls("rename_file")).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(501);
      const renamed = { ...persistedTab(workspace, "renamed.md") };
      expect(session(sessionKey)).toEqual({ tabs: [first, renamed], activeTabId: renamed.id });
    }, APP_TIMEOUT);

    it("a file that was only looked at stays saved, and one opened for good and closed does not", async () => {
      setTabSession({ tabs: [first, second], activeTabId: first.id }, sessionKey);
      await mountApp();
      row("beta.md").click();
      await settleApp();
      row("alpha.md").click();
      await settleApp();
      expect(tabIds()).toEqual([first.id]);
      row("alpha.md").dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      await settleApp();
      document.querySelector<HTMLElement>(`[data-tab-id="${first.id}"] .tab-bar-item-close`)!.click();
      await settleApp();
      await nextPage();
      expect(tabIds()).toEqual([second.id]);
    }, APP_TIMEOUT);

    // One click opens a temporary tab, which the move fixes.
    it.each(["click", "dblclick"])("a tab opened with a %s and dragged to a new split is only there at the next start", async (gesture) => {
      setTabSession({ tabs: [first, second], activeTabId: first.id }, sessionKey);
      await mountApp();
      row("beta.md").dispatchEvent(new MouseEvent(gesture, { bubbles: true }));
      await settleApp();
      (window as unknown as { __DEV__: { moveTab: (id: string, pane: number) => void } }).__DEV__.moveTab(second.id, 0);
      await settleApp();
      await vi.advanceTimersByTimeAsync(501);
      expect(session(sessionKey).tabs.map(({ id }: { id: string }) => id)).toEqual([first.id]);
      expect(session(rightKey).tabs.map(({ id }: { id: string }) => id)).toEqual([second.id]);
    }, APP_TIMEOUT);

    it("keeps the folders of the saved tabs when there is no list of folders", async () => {
      localStorage.removeItem("markdraw-open-roots-v1");
      setTabSession({ tabs: [first, right], activeTabId: first.id }, sessionKey);
      await mountApp();
      expect(JSON.parse(localStorage.getItem("markdraw-pending-tab-roots-v1")!)).toEqual([workspace, otherRoot]);
    }, APP_TIMEOUT);

    // The Rust side (files_to_open.rs), which outlives the pages.
    describe("a file asked for from outside the app", () => {
      const alphaPath = `${workspace}/alpha.md`;
      function outside(args: string[], sent: string[] = []) {
        let startup = args;
        let waiting = sent.map((path) => ({ path, tried: false }));
        const answer: AppAnswer = (command, { path }) => {
          if (command === "get_startup_args") return Promise.resolve(startup);
          if (command === "files_sent_to_open") {
            const now = waiting;
            waiting = waiting.map((file) => ({ ...file, tried: true }));
            return Promise.resolve(now);
          }
          if (command === "file_opened") {
            if (startup.includes(path as string)) startup = [];
            waiting = waiting.filter((file) => file.path !== path);
            return Promise.resolve(null);
          }
          return undefined;
        };
        return { answer };
      }
      beforeEach(() => {
        delete mark.__MARKDRAW_SAFE_OPENING__;
        setTabSession({ tabs: [second], activeTabId: second.id }, sessionKey);
        // A file is open once its text is converted.
        workerAnswers = true;
      });
      afterEach(() => { workerAnswers = false; });

      it("the one of the command line does not come back once it was closed", async () => {
        const rust = outside(["--flag", alphaPath]);
        await mountApp(rust);
        expect(activeTabId()).toBe(first.id);
        await vi.advanceTimersByTimeAsync(1001);
        document.querySelector<HTMLElement>(`[data-tab-id="${first.id}"] .tab-bar-item-close`)!.click();
        await settleApp();
        await nextPage(rust);
        expect(tabIds()).toEqual([second.id]);
        expect(activeTabId()).toBe(second.id);
      }, APP_TIMEOUT);

      it("one whose page ended before its tab was saved opens in the next page", async () => {
        const rust = outside([alphaPath]);
        await mountApp(rust);
        expect(activeTabId()).toBe(first.id);
        await vi.advanceTimersByTimeAsync(400);
        cleanup();
        setTabSession({ tabs: [second], activeTabId: second.id }, sessionKey);
        await mountApp(rust);
        expect(activeTabId()).toBe(first.id);
      }, APP_TIMEOUT);

      it.each([["usual", false], ["safe", true]])("one sent while the page was dead opens in the %s page that comes back", async (_page, safe) => {
        mark.__MARKDRAW_SAFE_OPENING__ = safe;
        const rust = outside([], [alphaPath]);
        await mountApp(rust);
        expect(activeTabId()).toBe(first.id);
        await vi.advanceTimersByTimeAsync(1001);
        expect(calls("file_opened")).toEqual([{ path: alphaPath }]);
      }, APP_TIMEOUT);

      it("one that an earlier page tried is only named by the safe page, once", async () => {
        const elsewhere = "/elsewhere/other.md";
        const rust = outside(["/elsewhere/start.md"], [elsewhere, alphaPath]);
        // An earlier page got them, and ended.
        await rust.answer("files_sent_to_open", {});
        mark.__MARKDRAW_SAFE_OPENING__ = true;
        await mountApp(rust);
        expect(tabIds()).toEqual([]);
        expect(notices()).toContain("the cause: beta.md, /elsewhere/start.md, /elsewhere/other.md, /workspace/alpha.md. Open");
        await vi.advanceTimersByTimeAsync(1001);
        await nextPage(rust);
        expect(tabIds()).toEqual([second.id]);
      }, APP_TIMEOUT);

      it("one that a second start sends opens at once, and no later page opens it", async () => {
        const handlers: ((message: unknown) => void)[] = [];
        const rust = outside([]);
        await mountApp({ ...rust, transformCallback: (callback) => handlers.push(callback) - 1 });
        const listener = calls("plugin:event|listen").find(({ event }) => event === "open-file") as { handler: number };
        // As Rust does: it keeps the file, and tells the page.
        const sent = outside([], [alphaPath]);
        handlers[listener.handler]!({ event: "open-file", id: 1, payload: alphaPath });
        await settleApp();
        expect(activeTabId()).toBe(first.id);
        await vi.advanceTimersByTimeAsync(1001);
        const told = calls("file_opened");
        expect(told).toEqual([{ path: alphaPath }]);
        await sent.answer("file_opened", told[0]!);
        expect(await sent.answer("files_sent_to_open", {})).toEqual([]);
      }, APP_TIMEOUT);
    });

    it("names no file when none was open", async () => {
      await mountApp();
      expect(notices()).toContain("The window stopped several timesNo file was open.");
    }, APP_TIMEOUT);
  });

  it("restores the tabs of a pane that does not have the focus when its folder opens", async () => {
    const left = persistedTab(workspace, "alpha.md");
    const right = persistedTab(otherRoot, "beta.md");
    localStorage.setItem(layoutKey, JSON.stringify({ paneCount: 2, activePaneIndex: 0 }));
    setOpenRoots([workspace, otherRoot].map((path) => ({ id: path, path })));
    setTabSession({ tabs: [left], activeTabId: left.id }, sessionKey);
    setTabSession({ tabs: [right], activeTabId: right.id }, "markdraw-tab-session-pane-1");

    await mountApp();

    // Both panes reopen their own tab, the right one active, the focus untouched.
    expect(tabIds()).toEqual([left.id, right.id]);
    expect(Array.from(document.querySelectorAll(".tab-bar-item-active"), (el) =>
      el.closest("[data-tab-id]")?.getAttribute("data-tab-id"))).toEqual([left.id, right.id]);
    expect(JSON.parse(localStorage.getItem(layoutKey)!)).toEqual({ paneCount: 2, activePaneIndex: 0 });
    await vi.advanceTimersByTimeAsync(501);
    expect(JSON.parse(localStorage.getItem("markdraw-tab-session-pane-1")!)).toMatchObject({ tabs: [{ id: right.id }] });
  }, APP_TIMEOUT);

  it("keeps the legacy tabs of the right pane, and its folder's tabs once that folder opens", async () => {
    const right = persistedTab(otherRoot, "beta.md");
    localStorage.setItem(layoutKey, JSON.stringify({ paneCount: 2, activePaneIndex: 0 }));
    setTabSession({ tabs: [right], activeTabId: right.id }, "markdraw-tab-session-pane-1");

    await mountApp();
    await vi.advanceTimersByTimeAsync(501);

    expect(tabIds()).toEqual([]);
    expect(JSON.parse(localStorage.getItem("markdraw-pending-tab-roots-v1")!)).toEqual([otherRoot]);
    expect(JSON.parse(localStorage.getItem("markdraw-tab-session-pane-1")!)).toMatchObject({ tabs: [{ id: right.id }] });
  }, APP_TIMEOUT);

  it("keeps the saved active tab on disk while another folder is still reopening, across a second reload", async () => {
    const first = persistedTab(workspace, "alpha.md");
    const second = persistedTab(workspace, "beta.md");
    setOpenRoots([workspace, otherRoot].map((path) => ({ id: path, path })));
    setTabSession({ tabs: [first, second], activeTabId: second.id }, sessionKey);
    const slow = Promise.withResolvers<FSEntry[]>();

    // The first folder restores both tabs while the second (no tab) still reads.
    await mountApp({ held: { [otherRoot]: slow.promise } });
    expect(tabIds()).toEqual([first.id, second.id]);
    await vi.advanceTimersByTimeAsync(501);

    expect(JSON.parse(localStorage.getItem(sessionKey)!)).toMatchObject({
      tabs: [{ id: first.id }, { id: second.id }], activeTabId: second.id,
    });

    // The reload lands before the slow folder finished: the saved tab is still the active one.
    cleanup();
    await mountApp();
    expect(activeTabId()).toBe(second.id);
  }, APP_TIMEOUT);

  it("lets an explicit choice during the restore win over the saved active tab on disk", async () => {
    const first = persistedTab(workspace, "alpha.md");
    const second = persistedTab(workspace, "beta.md");
    setOpenRoots([workspace, otherRoot].map((path) => ({ id: path, path })));
    setTabSession({ tabs: [first, second], activeTabId: second.id }, sessionKey);
    const slow = Promise.withResolvers<FSEntry[]>();

    await mountApp({ held: { [otherRoot]: slow.promise } });
    expect(activeTabId()).toBeNull();
    (document.querySelector(`[data-tab-id="${first.id}"] .tab-bar-item`) as HTMLElement).click();
    await settleApp();
    expect(activeTabId()).toBe(first.id);
    await vi.advanceTimersByTimeAsync(501);

    expect(JSON.parse(localStorage.getItem(sessionKey)!)).toMatchObject({ activeTabId: first.id });
  }, APP_TIMEOUT);

  it("keeps the saved active tab through a rename while another folder is still reopening", async () => {
    const first = persistedTab(workspace, "alpha.md");
    const second = persistedTab(workspace, "beta.md");
    const renamed = persistedTab(workspace, "renamed.md");
    setOpenRoots([workspace, otherRoot].map((path) => ({ id: path, path })));
    setTabSession({ tabs: [first, second], activeTabId: second.id }, sessionKey);
    const slow = Promise.withResolvers<FSEntry[]>();
    try {
      await mountApp({ held: { [otherRoot]: slow.promise } });
      expect(tabIds()).toEqual([first.id, second.id]);
      const label = Array.from(document.querySelectorAll<HTMLElement>(".tree-name"))
        .find((element) => element.textContent === "beta.md");
      expect(label).toBeDefined();
      label!.closest(".tree-item")!.dispatchEvent(new Event("tree-rename"));
      await settleApp();
      expect(label!.classList.contains("tree-name-editing")).toBe(true);
      label!.textContent = "renamed.md";
      label!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await settleApp();
      expect(calls("rename_file")).toHaveLength(1);
      expect(tabIds()).toEqual([first.id, renamed.id]);
      await vi.advanceTimersByTimeAsync(501);
      expect(JSON.parse(localStorage.getItem(sessionKey)!)).toMatchObject({
        tabs: [{ id: first.id }, { id: renamed.id }], activeTabId: renamed.id,
      });

      // The slow folder lands: the renamed tab is the one that gets activated.
      slow.resolve([]);
      await settleApp();
      expect(activeTabId()).toBe(renamed.id);
    } finally {
      slow.resolve([]);
      await settleApp();
    }
  }, APP_TIMEOUT);

  it("keeps an explicit choice over the renamed saved active tab", async () => {
    const first = persistedTab(workspace, "alpha.md");
    const second = persistedTab(workspace, "beta.md");
    const renamed = persistedTab(workspace, "renamed.md");
    setOpenRoots([workspace, otherRoot].map((path) => ({ id: path, path })));
    setTabSession({ tabs: [first, second], activeTabId: second.id }, sessionKey);
    const slow = Promise.withResolvers<FSEntry[]>();
    try {
      await mountApp({ held: { [otherRoot]: slow.promise } });
      const label = Array.from(document.querySelectorAll<HTMLElement>(".tree-name"))
        .find((element) => element.textContent === "beta.md");
      label!.closest(".tree-item")!.dispatchEvent(new Event("tree-rename"));
      await settleApp();
      label!.textContent = "renamed.md";
      label!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await settleApp();
      expect(tabIds()).toEqual([first.id, renamed.id]);
      (document.querySelector(`[data-tab-id="${first.id}"] .tab-bar-item`) as HTMLElement).click();
      await settleApp();
      slow.resolve([]);
      await settleApp();
      await vi.advanceTimersByTimeAsync(501);
      expect(activeTabId()).toBe(first.id);
      expect(JSON.parse(localStorage.getItem(sessionKey)!)).toMatchObject({ activeTabId: first.id });
    } finally {
      slow.resolve([]);
      await settleApp();
    }
  }, APP_TIMEOUT);

  it("does not restore or save a pane the user collapsed while its folder was still reopening", async () => {
    const left = persistedTab(workspace, "alpha.md");
    const right = persistedTab(otherRoot, "beta.md");
    const rightKey = "markdraw-tab-session-pane-1";
    localStorage.setItem(layoutKey, JSON.stringify({ paneCount: 2, activePaneIndex: 0 }));
    setOpenRoots([workspace, otherRoot].map((path) => ({ id: path, path })));
    setTabSession({ tabs: [left], activeTabId: left.id }, sessionKey);
    setTabSession({ tabs: [right], activeTabId: right.id }, rightKey);
    const slow = Promise.withResolvers<FSEntry[]>();

    await mountApp({ held: { [otherRoot]: slow.promise } });
    expect(tabIds()).toEqual([left.id]);
    (document.querySelector('[aria-label="Split editor"]') as HTMLElement).click();
    await settleApp();
    expect(localStorage.getItem(rightKey)).toBeNull();

    slow.resolve([beta]);
    await settleApp();
    await vi.advanceTimersByTimeAsync(501);

    expect(tabIds()).toEqual([left.id]);
    expect(localStorage.getItem(rightKey)).toBeNull();
    expect(JSON.parse(localStorage.getItem(layoutKey)!)).toEqual({ paneCount: 1, activePaneIndex: 0 });
  }, APP_TIMEOUT);

  it("opens a command-line file after the restored folders and lets it win the focus", async () => {
    const a = persistedTab(workspace, "alpha.md");
    const other = persistedTab(workspace, "beta.md");
    setOpenRoots([{ id: workspace, path: workspace }]);
    setTabSession({ tabs: [a, other], activeTabId: other.id }, sessionKey);

    await mountApp({ args: [`${workspace}/alpha.md`] });

    expect(tabIds()).toEqual([a.id, other.id]);
    expect(activeTabId()).toBe(a.id);
    expect(calls("mcp_set_roots").at(-1)).toEqual({ roots: [{ path: workspace, name: "workspace" }] });
  }, APP_TIMEOUT);

  it("opens a command-line file of a subfolder inside the open workspace, also one newer than its tree", async () => {
    setOpenRoots([{ id: workspace, path: workspace }]);
    let reads = 0;
    const docs = (names: string[]): FSEntry => ({
      kind: "directory", name: "docs", path: "docs",
      children: names.map((name) => ({ kind: "file", name, path: `docs/${name}` })),
    });
    await mountApp({
      args: [`${workspace}/docs/new.md`],
      answer: (command, args) => command === "read_dir" && args.path === workspace
        ? Promise.resolve([alpha, docs(reads++ === 0 ? [] : ["new.md"])]) : undefined,
    });
    expect(tabIds()).toEqual([`${workspace}::docs/new.md`]);
    expect(calls("mcp_set_roots").at(-1)).toEqual({ roots: [{ path: workspace, name: "workspace" }] });
  }, APP_TIMEOUT);

  it("starts empty when nothing was saved, and survives a folder that vanished", async () => {
    setOpenRoots([{ id: "/gone", path: "/gone" }]);
    await mountApp();

    expect(tabIds()).toEqual([]);
    expect(activeTabId()).toBeNull();
    // The vanished folder is dropped; the (now empty) inventory is still an inventory.
    expect(localStorage.getItem("markdraw-open-roots-v1")).toBe("[]");
  }, APP_TIMEOUT);

  // Two panes of the mounted app, seen through the DOM.
  const rightKey = "markdraw-tab-session-pane-1";
  const paneTabs = (index: number) => Array.from(
    document.querySelectorAll(`[data-pane-index="${index}"] [data-tab-id]`),
    (el) => el.getAttribute("data-tab-id"),
  );
  const tabIn = (index: number, id: string) =>
    document.querySelector<HTMLElement>(`[data-pane-index="${index}"] [data-tab-id="${id}"] .tab-bar-item`)!;
  const activePanes = () => Array.from(document.querySelectorAll(".pane-view-active"), (el) => el.getAttribute("data-pane-index"));
  const storedLayout = () => JSON.parse(localStorage.getItem(layoutKey)!);
  const editorIn = (index: number) =>
    EditorView.findFromDOM(document.querySelector<HTMLElement>(`[data-pane-index="${index}"] .cm-editor`)!)!;
  const editorTextIn = (index: number) => editorIn(index).state.doc.toString();
  const dialog = () => document.querySelector('[role="alertdialog"]');

  async function press(target: HTMLElement, button: number) {
    target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button }));
    await settleApp();
  }

  async function answer(label: string) {
    const button = Array.from(dialog()!.querySelectorAll("button")).find((el) => el.textContent?.trim() === label);
    expect(button, `the dialog has a "${label}" button`).toBeDefined();
    button!.click();
    await settleApp();
  }

  /** Two panes from a saved session; the second tab list is the right pane's. */
  async function mountSplit(left: string[], right: string[], active: 0 | 1, answer?: AppAnswer) {
    const ids = (paths: string[]) => paths.map((path) => persistedTab(workspace, path));
    const [leftTabs, rightTabs] = [ids(left), ids(right)];
    localStorage.setItem(layoutKey, JSON.stringify({ paneCount: 2, activePaneIndex: active }));
    if (getOpenRoots().length === 0) setOpenRoots([{ id: workspace, path: workspace }]);
    setTabSession({ tabs: leftTabs, activeTabId: leftTabs[0]!.id }, sessionKey);
    setTabSession({ tabs: rightTabs, activeTabId: rightTabs[0]!.id }, rightKey);
    await mountApp({ answer });
    expect(paneTabs(0)).toEqual(leftTabs.map((tab) => tab.id));
    expect(paneTabs(1)).toEqual(rightTabs.map((tab) => tab.id));
    expect(activePanes()).toEqual([String(active)]);
  }

  const alphaId = `${workspace}::alpha.md`;
  const betaId = `${workspace}::beta.md`;

  // MRK-137 — the real gesture: DOM event → TabBar → PaneView → AppShell →
  // handleCloseTab (app.tsx) → pane store. A middle button closes on
  // `mousedown`, which reaches the tab before the pane root activates its pane.
  describe("closing a tab of the inactive pane (MRK-137)", () => {
    beforeEach(() => { workerAnswers = true; });
    afterEach(() => { workerAnswers = false; });

    it.each([
      { closing: 1, other: 0 },
      { closing: 0, other: 1 },
    ] as const)("middle-click closes the tab in pane $closing and keeps the same tab id in pane $other", async ({ closing, other }) => {
      await mountSplit(["alpha.md", "beta.md"], ["alpha.md", "beta.md"], other);

      await press(tabIn(closing, alphaId), 1);

      expect(paneTabs(closing)).toEqual([betaId]);
      expect(paneTabs(other)).toEqual([alphaId, betaId]);
      expect(dialog()).toBeNull();
      // The event went on to the pane root: the clicked pane is the active one.
      expect(activePanes()).toEqual([String(closing)]);
    }, APP_TIMEOUT);

    it("middle-click on the only tab of the inactive pane leaves that pane empty, open and active", async () => {
      await mountSplit(["alpha.md"], ["beta.md"], 0);

      await press(tabIn(1, betaId), 1);

      // Closing the last tab does not collapse the split.
      expect(paneTabs(0)).toEqual([alphaId]);
      expect(paneTabs(1)).toEqual([]);
      expect(document.querySelectorAll("[data-pane-index]")).toHaveLength(2);
      expect(activePanes()).toEqual(["1"]);
      expect(storedLayout()).toEqual({ paneCount: 2, activePaneIndex: 1 });

      // The active pane is usable: the next file opened from the tree lands in it.
      const row = Array.from(document.querySelectorAll<HTMLElement>(".tree-name")).find((el) => el.textContent === "beta.md");
      row!.click();
      await settleApp();
      expect(paneTabs(0)).toEqual([alphaId]);
      expect(paneTabs(1)).toEqual([betaId]);
    }, APP_TIMEOUT);

    it("middle-click on a dirty tab of the inactive pane asks for that file, and Cancel keeps it", async () => {
      await mountSplit(["beta.md"], ["alpha.md", "beta.md"], 1);
      const editMode = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
        .find((el) => (el.getAttribute("aria-label") ?? el.textContent)?.trim() === "Edit");
      expect(editMode?.disabled, "the Edit mode is available").toBe(false);
      editMode!.click();
      // The editor mounts once the restored tab finished loading.
      await vi.waitFor(() => {
        flush();
        expect(document.querySelector('[data-pane-index="1"] .cm-editor')).not.toBeNull();
      }, { timeout: 5_000 });
      const editor = editorIn(1);
      editor.dispatch({ changes: { from: 0, insert: "unsaved " } });
      flush();
      // Focus the left pane before the autosave deadline.
      await press(document.querySelector<HTMLElement>('[data-pane-index="0"]')!, 0);
      expect(activePanes()).toEqual(["0"]);

      await press(tabIn(1, alphaId), 1);

      expect(dialog()?.textContent).toContain("alpha.md");
      expect(dialog()?.textContent).not.toContain("beta.md");
      expect(paneTabs(1)).toEqual([alphaId, betaId]);

      await answer("Cancel");
      expect(paneTabs(0)).toEqual([betaId]);
      expect(paneTabs(1)).toEqual([alphaId, betaId]);
      expect(editor.state.doc.toString()).toBe("unsaved # content");
    }, APP_TIMEOUT);

    it("middle-click on a draft of the inactive pane asks before dropping text typed since it was opened", async () => {
      await mountSplit(["alpha.md"], ["beta.md"], 1);
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "p", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
      await settleApp();
      const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
        .find((el) => /new scratch.*markdown/i.test(el.textContent ?? ""));
      expect(option, "the palette lists the new Markdown draft command").toBeDefined();
      // The palette picks on mousedown.
      await press(option!, 0);
      const draftId = paneTabs(1).find((id) => id !== betaId)!;
      expect(draftId).toContain("scratch://");
      const editor = editorIn(1);
      editor.dispatch({ changes: { from: 0, insert: "only in memory" } });
      flush();
      await press(document.querySelector<HTMLElement>('[data-pane-index="0"]')!, 0);
      expect(activePanes()).toEqual(["0"]);

      await press(tabIn(1, draftId), 1);

      expect(dialog()?.textContent).toContain("Save draft?");
      await answer("Cancel");
      expect(paneTabs(1)).toContain(draftId);
      expect(editor.state.doc.toString()).toBe("only in memory");

      // Save hands the typed text to the save dialog's file, also when the
      // close came from the keyboard and the draft's pane is still inactive.
      const answerInvoke = invoke.getMockImplementation()!;
      invoke.mockImplementation(async (command, args) =>
        command === "save_file_dialog" ? `${workspace}/draft.md` : answerInvoke(command, args));
      await press(document.querySelector<HTMLElement>('[data-pane-index="0"]')!, 0);
      tabIn(1, draftId).querySelector<HTMLElement>(".tab-bar-item-close")!.click();
      await settleApp();
      expect(activePanes()).toEqual(["0"]);
      await answer("Save");
      expect(calls("write_file")).toContainEqual(expect.objectContaining({ path: `${workspace}/draft.md`, content: "only in memory" }));
    }, APP_TIMEOUT);

    it("the close button pressed without a mouse closes in its own pane", async () => {
      // Enter on the focused button fires `click` with no `mousedown`.
      await mountSplit(["alpha.md", "beta.md"], ["alpha.md", "beta.md"], 0);
      tabIn(1, alphaId).querySelector<HTMLElement>(".tab-bar-item-close")!.click();
      await settleApp();
      expect(paneTabs(0)).toEqual([alphaId, betaId]);
      expect(paneTabs(1)).toEqual([betaId]);
    }, APP_TIMEOUT);

    it("Ctrl+W keeps closing the active tab of the active pane", async () => {
      await mountSplit(["alpha.md", "beta.md"], ["alpha.md", "beta.md"], 1);
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "w", ctrlKey: true, bubbles: true, cancelable: true }));
      await settleApp();
      expect(paneTabs(0)).toEqual([alphaId, betaId]);
      expect(paneTabs(1)).toEqual([betaId]);
    }, APP_TIMEOUT);
  });

  /** Lets the reads and conversions end, far below the autosave delay. */
  async function loadedApp() {
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(5);
      await settleApp(4);
    }
  }
  const pressKey = async (key: string, init: KeyboardEventInit = {}) => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key, ctrlKey: true, bubbles: true, cancelable: true, ...init }));
    await loadedApp();
  };

  // MRK-151 — Enter on the focused × fires `click` with no `mousedown`, so the
  // pane of the draft is not the active one while the dialogs are up.
  describe("saving a draft of the inactive pane (MRK-151)", () => {
    beforeEach(() => { workerAnswers = true; });
    afterEach(() => { workerAnswers = false; });

    const savedId = `${workspace}::draft.md`;

    // The disk: a file is there once it is written, and in the tree of the app
    // once the app reads the folder again. No watcher tells of it here.
    let onDisk: Map<string, string>;
    const listing = (folder: string): FSEntry[] => {
      const entries: FSEntry[] = [];
      for (const path of onDisk.keys()) {
        if (!path.startsWith(`${folder}/`)) continue;
        let level = entries;
        const names = path.slice(folder.length + 1).split("/");
        names.forEach((name, index) => {
          const inside = names.slice(0, index + 1).join("/");
          if (index === names.length - 1) return void level.push({ kind: "file", name, path: inside });
          let directory = level.find((entry) => entry.path === inside);
          if (!directory) level.push(directory = { kind: "directory", name, path: inside, children: [] });
          level = directory.children!;
        });
      }
      return entries;
    };
    const saveTo = (path: string): AppAnswer => (command) => command === "save_file_dialog" ? Promise.resolve(path) : undefined;
    const openFolders = () => Array.from(document.querySelectorAll(".tree-item[data-root-id]"), (el) => el.getAttribute("data-root-id"))
      .filter((id, index, all) => all.indexOf(id) === index);

    /** Closes a typed draft of pane `owner` by its ×, with the other pane active:
     *  the question of the close is on the screen. `first` answers a command
     *  before the defaults do. */
    async function closeDraftOfPane(owner: 0 | 1, first?: AppAnswer) {
      onDisk = new Map([workspace, otherRoot].flatMap((root) => ["alpha.md", "beta.md"].map((name) => [`${root}/${name}`, "# content"])));
      const answer: AppAnswer = (command, args) => {
        const answered = first?.(command, args);
        if (answered) return answered;
        const path = String(args.path);
        if (command === "save_file_dialog") return Promise.resolve(`${workspace}/draft.md`);
        if (command === "read_dir") return Promise.resolve(listing(path));
        if (command === "write_file") onDisk.set(path, String(args.content));
        if (command === "read_file" && onDisk.has(path)) return Promise.resolve(onDisk.get(path));
      };
      const other = owner === 1 ? 0 : 1;
      await mountSplit(["alpha.md"], ["beta.md"], owner, answer);
      const before = paneTabs(owner);
      await pressKey("p", { shiftKey: true });
      const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
        .find((el) => /new scratch.*markdown/i.test(el.textContent ?? ""));
      await press(option!, 0);
      const draftId = paneTabs(owner).find((id) => !before.includes(id))!;
      editorIn(owner).dispatch({ changes: { from: 0, insert: "only in memory" } });
      flush();
      await press(document.querySelector<HTMLElement>(`[data-pane-index="${other}"]`)!, 0);
      expect(activePanes()).toEqual([String(other)]);
      tabIn(owner, draftId).querySelector<HTMLElement>(".tab-bar-item-close")!.click();
      await settleApp();
      return { before, draftId, other };
    }

    it.each([1, 0] as const)("Save opens the file in pane %i, where the draft was, and leaves the other pane alone", async (owner) => {
      const { before, other } = await closeDraftOfPane(owner);
      const untouched = paneTabs(other);
      await answer("Save");
      await loadedApp();

      expect(paneTabs(owner)).toEqual([...before, savedId]);
      expect(paneTabs(other)).toEqual(untouched);
      expect(activePanes()).toEqual([String(owner)]);
      expect(tabIn(owner, savedId).className).toContain("tab-bar-item-active");
      expect(calls("write_file")).toContainEqual(expect.objectContaining({ path: `${workspace}/draft.md`, content: "only in memory" }));
    }, APP_TIMEOUT);

    const inTree = async (path: string, rootId = workspace) => {
      document.querySelector<HTMLElement>(`.tree-item[data-path="${path}"][data-root-id="${rootId}"]`)!.click();
      await loadedApp();
    };

    it("the saved file is a fixed tab: the next click in the tree leaves it", async () => {
      await closeDraftOfPane(1);
      await answer("Save");
      await loadedApp();
      await inTree("alpha.md");
      expect(paneTabs(1)).toEqual([betaId, savedId, alphaId]);
    }, APP_TIMEOUT);

    it("so is one saved with Ctrl+S", async () => {
      const { draftId } = await closeDraftOfPane(1);
      await answer("Cancel");
      await press(tabIn(1, draftId), 0);
      expect(activePanes()).toEqual(["1"]);
      await pressKey("s");
      expect(paneTabs(1)).toEqual([betaId, savedId]);
      await inTree("alpha.md");
      expect(paneTabs(1)).toEqual([betaId, savedId, alphaId]);
    }, APP_TIMEOUT);

    it("the split closed during the save dialog: the file opens in the pane that is left (F2)", async () => {
      const pick = Promise.withResolvers<string>();
      await closeDraftOfPane(1, (command) => command === "save_file_dialog" ? pick.promise : undefined);
      await answer("Save");
      await pressKey("\\");
      expect(document.querySelectorAll("[data-pane-index]")).toHaveLength(1);
      pick.resolve(`${workspace}/draft.md`);
      await loadedApp();
      expect(activeTabId()).toBe(savedId);
    }, APP_TIMEOUT);

    it("the split closed while the folder of the file is read: the same (F4)", async () => {
      const read = Promise.withResolvers<FSEntry[]>();
      await closeDraftOfPane(1, (command, args) => {
        if (command === "save_file_dialog") return Promise.resolve(`${otherRoot}/draft.md`);
        if (command === "read_dir" && args.path === otherRoot) return read.promise;
      });
      await answer("Save");
      await pressKey("\\");
      expect(document.querySelectorAll("[data-pane-index]")).toHaveLength(1);
      read.resolve([{ kind: "file", name: "draft.md", path: "draft.md" }]);
      await loadedApp();
      expect(activeTabId()).toBe(`${otherRoot}::draft.md`);
    }, APP_TIMEOUT);

    it("the other pane keeps the folder it had selected in the tree (F5)", async () => {
      // Both folders have a beta.md: the marked row tells which one is selected.
      setOpenRoots([workspace, otherRoot].map((path) => ({ id: path, path })));
      await closeDraftOfPane(1, saveTo(`${otherRoot}/draft.md`));
      await answer("Save");
      await loadedApp();
      expect(tabIn(1, `${otherRoot}::draft.md`)).not.toBeNull();
      await press(document.querySelector<HTMLElement>('[data-pane-index="0"]')!, 0);
      const marked = document.querySelector<HTMLElement>(".tree-item.focused");
      expect([marked?.dataset.path, marked?.dataset.rootId]).toEqual(["alpha.md", workspace]);
    }, APP_TIMEOUT);

    it("a draft saved in a subfolder of an open workspace opens inside that workspace", async () => {
      await closeDraftOfPane(1, saveTo(`${workspace}/docs/deep/draft.md`));
      await answer("Save");
      await loadedApp();
      expect(paneTabs(1)).toEqual([betaId, `${workspace}::docs/deep/draft.md`]);
      expect(editorTextIn(1)).toBe("only in memory");
      expect(openFolders()).toEqual([workspace]);
    }, APP_TIMEOUT);

    it("with a workspace inside another, it opens in the inner one", async () => {
      const inner = `${workspace}/docs`;
      setOpenRoots([workspace, inner].map((path) => ({ id: path, path })));
      await closeDraftOfPane(1, saveTo(`${inner}/draft.md`));
      await answer("Save");
      await loadedApp();
      expect(paneTabs(1)).toEqual([betaId, `${inner}::draft.md`]);
    }, APP_TIMEOUT);

    it("a folder whose name only starts like the workspace is another one", async () => {
      await closeDraftOfPane(1, saveTo(`${workspace}-more/draft.md`));
      await answer("Save");
      await loadedApp();
      expect(paneTabs(1)).toEqual([betaId, `${workspace}-more::draft.md`]);
      expect(openFolders()).toEqual([workspace, `${workspace}-more`]);
    }, APP_TIMEOUT);

    it("a subfolder the workspace does not list opens on its own, as before", async () => {
      const ignored = `${workspace}/ignored`;
      await closeDraftOfPane(1, (command, args) => {
        if (command === "save_file_dialog") return Promise.resolve(`${ignored}/draft.md`);
        if (command === "read_dir" && args.path === workspace) return Promise.resolve([alpha, beta]);
      });
      await answer("Save");
      await loadedApp();
      expect(paneTabs(1)).toEqual([betaId, `${ignored}::draft.md`]);
    }, APP_TIMEOUT);

    it("saved over a file that is open, the tab shows the text that was saved", async () => {
      const { before } = await closeDraftOfPane(1, saveTo(`${workspace}/beta.md`));
      await answer("Save");
      await loadedApp();
      expect(paneTabs(1)).toEqual(before);
      expect(editorTextIn(1)).toBe("only in memory");
    }, APP_TIMEOUT);

    it("a drawing opens too", async () => {
      await closeDraftOfPane(1, saveTo(`${workspace}/draft.excalidraw`));
      await answer("Save");
      await loadedApp();
      expect(paneTabs(1)).toEqual([betaId, `${workspace}::draft.excalidraw`]);
    }, APP_TIMEOUT);

    describe("the draft stays on the screen when the saved file does not open", () => {
      async function expectDraftStays(first: AppAnswer) {
        const { before, draftId } = await closeDraftOfPane(1, first);
        await answer("Save");
        await loadedApp();
        expect(paneTabs(1)).toEqual([...before, draftId]);
        expect(tabIn(1, draftId).className).toContain("tab-bar-item-active");
        expect(editorTextIn(1)).toBe("only in memory");
      }

      it("a type the app does not show, with \"Show All Files\" off", async () => {
        localStorage.setItem("markdraw-file-tree-show-all-files", "false");
        await expectDraftStays(saveTo(`${workspace}/draft.txt`));
        expect(onDisk.get(`${workspace}/draft.txt`)).toBe("only in memory");
      }, APP_TIMEOUT);

      it("a file the workspace does not list, such as a hidden one", async () => {
        await expectDraftStays((command, args) => {
          if (command === "save_file_dialog") return Promise.resolve(`${workspace}/.draft.md`);
          if (command === "read_dir" && args.path === workspace) return Promise.resolve([alpha, beta]);
        });
      }, APP_TIMEOUT);

      it("a folder that cannot be opened", async () => {
        await expectDraftStays((command, args) => {
          if (command === "save_file_dialog") return Promise.resolve(`${otherRoot}/draft.md`);
          if (command === "read_dir" && args.path === otherRoot) return Promise.reject("Permission denied (os error 13)");
        });
      }, APP_TIMEOUT);

      it("a file that cannot be read back", async () => {
        await expectDraftStays((command, args) => {
          if (command === "save_file_dialog") return Promise.resolve(`${workspace}/draft.md`);
          if (command === "read_file" && args.path === `${workspace}/draft.md`) return Promise.reject("Input/output error (os error 5)");
        });
      }, APP_TIMEOUT);
    });

    it("saved over an open file that cannot be read back, the draft stays on the screen beside it", async () => {
      let saved = false;
      const { before, draftId } = await closeDraftOfPane(1, (command, args) => {
        if (command === "save_file_dialog") {
          saved = true;
          return Promise.resolve(`${workspace}/beta.md`);
        }
        if (saved && command === "read_file" && args.path === `${workspace}/beta.md`) return Promise.reject("Input/output error (os error 5)");
      });
      await answer("Save");
      await loadedApp();
      expect(paneTabs(1)).toEqual([...before, draftId]);
      expect(tabIn(1, draftId).className).toContain("tab-bar-item-active");
      expect(editorTextIn(1)).toBe("only in memory");
    }, APP_TIMEOUT);

    it("a cancelled save dialog moves nothing", async () => {
      const { before, draftId, other } = await closeDraftOfPane(1);
      const inner = invoke.getMockImplementation()!;
      invoke.mockImplementation(async (command, args) => command === "save_file_dialog" ? null : inner(command, args));
      await answer("Save");
      await loadedApp();
      expect(paneTabs(1)).toEqual([...before, draftId]);
      expect(activePanes()).toEqual([String(other)]);
    }, APP_TIMEOUT);
  });

  // MRK-261 — the real shortcuts, panes, loader, editor and preview.
  describe("a closed tab comes back where it was (MRK-261)", () => {
    const LINES = 1_000;
    const text = (lines: number) => Array.from({ length: lines }, (_, index) => `line ${index}`).join("\n");
    let onDisk: Record<string, string>;
    const disk: AppAnswer = (command, args) => {
      if (command !== "read_file") return undefined;
      const found = onDisk[String(args.path).slice(workspace.length + 1)];
      return found === undefined ? undefined : Promise.resolve(found);
    };

    beforeEach(() => {
      workerAnswers = true;
      workerHtml = Array.from({ length: 50 }, (_, index) => `<p>block ${index}</p>`).join("");
      onDisk = { "alpha.md": text(LINES), "beta.md": text(LINES) };
      // happy-dom has no layout: every block of the preview is 200px tall, and
      // every line of the editor 14px.
      const isContent = (el: Element) => el.classList.contains("content");
      const nativeHeight = Object.getOwnPropertyDescriptor(Element.prototype, "scrollHeight")!.get!;
      vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) {
        if (this.classList.contains("cm-scroller")) return 100_000;
        return isContent(this) ? this.querySelectorAll(".doc-body > *").length * 200 : nativeHeight.call(this);
      });
      // CodeMirror scrolls only an editor that has a height.
      vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
        return this.classList.contains("cm-scroller") ? 500 : 0;
      });
      const nativeRect = Element.prototype.getBoundingClientRect;
      vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
        if (this.classList.contains("cm-line")) return { top: 0, bottom: 14, height: 14, left: 0, right: 100, width: 100, x: 0, y: 0 } as DOMRect;
        const article = this.parentElement;
        const content = article?.classList.contains("doc-body") ? article.closest(".content") : null;
        if (!content) return nativeRect.call(this);
        const top = Array.from(article!.children).indexOf(this) * 200 - content.scrollTop;
        return { top, bottom: top + 200, height: 200, left: 0, right: 100, width: 100, x: 0, y: top } as DOMRect;
      });
    });
    afterEach(() => {
      workerAnswers = false;
      workerHtml = "<p>content</p>";
    });

    /** The first line on the screen. Not pixels: CodeMirror guesses the height
     *  of the lines it never drew, and guesses again as it draws; in happy-dom
     *  that also moves the edge between two lines, so one line is the margin. */
    const topLine = (index = 0) => {
      const view = editorIn(index);
      const block = view.lineBlockAtHeight(view.scrollDOM.scrollTop);
      return view.state.doc.lineAt(block.from).number;
    };
    const expectTopLine = (line: number, index = 0) =>
      expect(Math.abs(topLine(index) - line), `line ${topLine(index)} is at the top, not ${line}`).toBeLessThanOrEqual(1);
    /** Scrolls the editor as a person does, and tells the line it stops at. */
    const scrollEditor = async (top: number) => {
      const { scrollDOM } = editorIn(0);
      scrollDOM.scrollTop = top;
      scrollDOM.dispatchEvent(new Event("scroll"));
      await loadedApp();
      expect(topLine()).toBeGreaterThan(20);
      return topLine();
    };
    const content = () => document.querySelector<HTMLElement>('[data-pane-index="0"] .preview-panel .content')!;
    const setMode = async (label: string) => {
      Array.from(document.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
        .find((el) => (el.getAttribute("aria-label") ?? el.textContent)?.trim() === label)!.click();
      await loadedApp();
    };
    const reopen = () => pressKey("T", { shiftKey: true });

    async function mountTabs(mode: "Edit" | "Preview") {
      setOpenRoots([{ id: workspace, path: workspace }]);
      setTabSession({ tabs: ["alpha.md", "beta.md"].map((name) => persistedTab(workspace, name)), activeTabId: alphaId }, sessionKey);
      await mountApp({ answer: disk });
      await loadedApp();
      await setMode(mode);
      expect(activeTabId()).toBe(alphaId);
    }

    it("in Edit", async () => {
      await mountTabs("Edit");
      const line = await scrollEditor(4_207);
      await pressKey("w");
      expect(tabIds()).toEqual([betaId]);
      await reopen();
      expect(activeTabId()).toBe(alphaId);
      expect(editorIn(0).state.doc.lines).toBe(LINES);
      expectTopLine(line);
    }, APP_TIMEOUT);

    it("in Preview", async () => {
      await mountTabs("Preview");
      content().scrollTop = 3_450;
      await pressKey("w");
      expect(tabIds()).toEqual([betaId]);
      await reopen();
      expect(activeTabId()).toBe(alphaId);
      expect(content().scrollTop).toBe(3_450);
    }, APP_TIMEOUT);

    it("two tabs in a row, each at its own place", async () => {
      await mountTabs("Edit");
      const alphaLine = await scrollEditor(4_207);
      await pressKey("w");
      await setMode("Edit");
      const betaLine = await scrollEditor(1_015);
      expect(Math.abs(betaLine - alphaLine)).toBeGreaterThan(20);
      await pressKey("w");
      expect(tabIds()).toEqual([]);
      for (let i = 0; i < 2; i++) {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "T", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
        flush();
      }
      await loadedApp();
      expect(activeTabId()).toBe(alphaId);
      expectTopLine(alphaLine);
      await press(tabIn(0, betaId), 0);
      tabIn(0, betaId).click();
      await loadedApp();
      expect(activeTabId()).toBe(betaId);
      expectTopLine(betaLine);
    }, APP_TIMEOUT);

    /** Leaves alpha.md on the screen and comes back to it. */
    const ways = {
      "changing tabs": async () => {
        for (const id of [betaId, alphaId]) {
          tabIn(0, id).click();
          await loadedApp();
        }
      },
      "closing and reopening": async () => {
        await pressKey("w");
        await reopen();
      },
    };

    describe.each(Object.keys(ways) as (keyof typeof ways)[])("%s after a change of mode (F1)", (way) => {
      it("left in Preview, Edit is where the person last saw it", async () => {
        await mountTabs("Edit");
        const old = await scrollEditor(4_207);
        await ways["changing tabs"]();
        const last = await scrollEditor(1_015);
        expect(Math.abs(old - last)).toBeGreaterThan(20);
        await setMode("Preview");
        await ways[way]();
        expect(activeTabId()).toBe(alphaId);
        await setMode("Edit");
        expectTopLine(last);
      }, APP_TIMEOUT);

      it("left in Edit, Preview is where the person last saw it", async () => {
        await mountTabs("Preview");
        content().scrollTop = 3_450;
        await ways["changing tabs"]();
        content().scrollTop = 1_250;
        const removed = content();
        await setMode("Edit");
        removed.scrollTop = 0;
        await ways[way]();
        expect(activeTabId()).toBe(alphaId);
        await setMode("Preview");
        expect(content().scrollTop).toBe(1_250);
      }, APP_TIMEOUT);
    });

    it("Preview, Edit and Preview again in one visit shows the last place (F1)", async () => {
      await mountTabs("Preview");
      content().scrollTop = 3_450;
      await ways["changing tabs"]();
      content().scrollTop = 1_250;
      const removed = content();
      await setMode("Edit");
      removed.scrollTop = 0;
      await setMode("Preview");
      expect(content().scrollTop).toBe(1_250);
    }, APP_TIMEOUT);

    it("moved to the other pane, and back when the split closes, in Preview (F1)", async () => {
      await mountTabs("Edit");
      const line = await scrollEditor(4_207);
      await setMode("Preview");
      tabIn(0, alphaId).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }));
      await loadedApp();
      Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'))
        .find((el) => /split pane|other pane/i.test(el.textContent ?? ""))!.click();
      await loadedApp();
      expect(paneTabs(1)).toEqual([alphaId]);
      await setMode("Edit");
      expectTopLine(line, 1);
      await setMode("Preview");
      await pressKey("\\");
      expect(document.querySelectorAll("[data-pane-index]")).toHaveLength(1);
      tabIn(0, alphaId).click();
      await loadedApp();
      await setMode("Edit");
      expectTopLine(line);
    }, APP_TIMEOUT);

    it("a closed tab gives nothing to the same file opened from the tree (F1)", async () => {
      await mountTabs("Edit");
      tabIn(0, betaId).click();
      await loadedApp();
      await setMode("Preview");
      tabIn(0, alphaId).click();
      await loadedApp();
      await scrollEditor(4_207);
      await setMode("Preview");
      await pressKey("w");
      expect(activeTabId()).toBe(betaId);
      document.querySelector<HTMLElement>('.tree-item[data-path="alpha.md"]')!.click();
      await loadedApp();
      await ways["changing tabs"]();
      await setMode("Edit");
      expect(topLine()).toBe(1);
    }, APP_TIMEOUT);

    it("a tab left before the next frame keeps its place (F5)", async () => {
      await mountTabs("Edit");
      const line = await scrollEditor(4_207);
      tabIn(0, betaId).click();
      await loadedApp();
      await setMode("Edit");
      // No timer and no frame runs between the two clicks.
      for (const id of [alphaId, betaId]) {
        tabIn(0, id).click();
        flush();
        for (let i = 0; i < 5; i++) await Promise.resolve();
      }
      await loadedApp();
      expect(activeTabId()).toBe(betaId);
      tabIn(0, alphaId).click();
      await loadedApp();
      expectTopLine(line);
    }, APP_TIMEOUT);

    it("closed in Edit, the place it had in Preview is still there", async () => {
      await mountTabs("Preview");
      content().scrollTop = 3_450;
      for (const id of [betaId, alphaId]) {
        tabIn(0, id).click();
        await loadedApp();
      }
      const removed = content();
      await setMode("Edit");
      expect(removed.isConnected).toBe(false);
      // A browser forgets the scroll of an element it removed; happy-dom keeps it.
      removed.scrollTop = 0;
      await pressKey("w");
      await reopen();
      await setMode("Preview");
      expect(activeTabId()).toBe(alphaId);
      expect(content().scrollTop).toBe(3_450);
    }, APP_TIMEOUT);

    it("a file that became shorter opens at its end, with no error", async () => {
      await mountTabs("Edit");
      await scrollEditor(4_207);
      await pressKey("w");
      onDisk["alpha.md"] = text(20);
      await reopen();
      expect(editorIn(0).state.doc.lines).toBe(20);
      const last = editorIn(0).lineBlockAt(editorIn(0).state.doc.length);
      expect(last.top).toBeGreaterThan(200);
      expect(topLine()).toBeGreaterThanOrEqual(19);
      expect(document.querySelector(".error")).toBeNull();
    }, APP_TIMEOUT);

    it("a shorter preview opens at its end", async () => {
      await mountTabs("Preview");
      content().scrollTop = 3_450;
      await pressKey("w");
      workerHtml = "<p>one</p><p>two</p>";
      onDisk["alpha.md"] = text(2);
      await reopen();
      expect(content().scrollTop).toBe(400);
    }, APP_TIMEOUT);

    it("a file that is gone reopens its tab and shows no text of it", async () => {
      await mountTabs("Edit");
      await scrollEditor(4_207);
      await pressKey("w");
      const inner = invoke.getMockImplementation()!;
      invoke.mockImplementation(async (command, args) => {
        if (command === "read_file" && args.path === `${workspace}/alpha.md`) throw missing;
        return inner(command, args);
      });
      await reopen();
      expect(activeTabId()).toBe(alphaId);
      expect(document.querySelector('[data-pane-index="0"] .cm-editor')).toBeNull();
      await pressKey("w");
      expect(activeTabId()).toBe(betaId);
    }, APP_TIMEOUT);

    it("a tab moved to the other pane opens there at the same place", async () => {
      await mountTabs("Edit");
      const line = await scrollEditor(4_207);
      tabIn(0, alphaId).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }));
      await loadedApp();
      const item = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'))
        .find((el) => /split pane|other pane/i.test(el.textContent ?? ""));
      expect(item).toBeDefined();
      item!.click();
      await loadedApp();
      expect(paneTabs(1)).toEqual([alphaId]);
      expectTopLine(line, 1);
    }, APP_TIMEOUT);
  });

  // MRK-74 — the same real path for the bar's activation and its "+" button:
  // DOM event → TabBar → PaneView → AppShell → app.tsx → pane store.
  describe("a tab bar acts on its own pane (MRK-74)", () => {
    const names = ["alpha.md", "beta.md", "gamma.md", "delta.md"];
    const id = (name: string) => `${workspace}::${name}`;
    const onDisk = (name: string) => `text of ${name}\n`;
    let holds: Map<string, Promise<void>>;

    beforeEach(() => { workerAnswers = true; holds = new Map(); });
    afterEach(() => { workerAnswers = false; });

    const disk: AppAnswer = (command, args) => {
      if (command === "read_dir") {
        return Promise.resolve(names.map((name): FSEntry => ({ kind: "file", name, path: name })));
      }
      if (command !== "read_file") return undefined;
      const name = names.find((candidate) => args.path === `${workspace}/${candidate}`);
      return name && (holds.get(name) ?? Promise.resolve()).then(() => onDisk(name));
    };

    /** Holds the next reads of `name` until the returned function is called. */
    function holdRead(name: string) {
      const held = Promise.withResolvers<void>();
      holds.set(name, held.promise);
      return async () => {
        held.resolve();
        await loaded();
      };
    }

    /** Lets the reads and conversions that can finish do so; stays far below
     *  the autosave delay, so unsaved text stays unsaved. */
    async function loaded() {
      for (let i = 0; i < 4; i++) {
        await vi.advanceTimersByTimeAsync(5);
        await settleApp(4);
      }
    }

    async function mountPanes(left: string[], right: string[], active: 0 | 1) {
      await mountSplit(left, right, active, disk);
      await loaded();
      const shown = [left, right].map((paths) => (paths[0] ? { tab: id(paths[0]), text: onDisk(paths[0]) } : EMPTY));
      expect([screenOf(0), screenOf(1)]).toEqual(shown);
    }

    const EMPTY = { tab: null, text: null };
    /** What a pane shows: its selected tab and the text of its editor. */
    const screenOf = (index: number) => {
      const root = document.querySelector<HTMLElement>(`[data-pane-index="${index}"]`)!;
      const editor = root.querySelector<HTMLElement>(".cm-editor");
      return {
        tab: root.querySelector(".tab-bar-item-active")?.closest("[data-tab-id]")?.getAttribute("data-tab-id") ?? null,
        text: editor ? EditorView.findFromDOM(editor)!.state.doc.toString() : null,
      };
    };

    const mouse = (target: HTMLElement, type: string) =>
      target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 }));
    const key = (target: EventTarget, init: KeyboardEventInit) =>
      target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));

    /** Every way to use a tab or the "+": the pointer sends the whole sequence. */
    const gestures = {
      // The browser gives each event of a click its own task.
      click: async (target: HTMLElement) => {
        mouse(target, "mousedown");
        await settleApp(2);
        mouse(target, "mouseup");
        mouse(target, "click");
        await loaded();
      },
      // A driver sends them in one task: nothing is published in between.
      "click in one task": async (target: HTMLElement) => {
        for (const type of ["mousedown", "mouseup", "click"]) mouse(target, type);
        await loaded();
      },
      Enter: async (target: HTMLElement) => {
        target.focus();
        // A focused `<button>` turns Enter into a click with no mousedown.
        if (target.tagName === "BUTTON") mouse(target, "click");
        else key(target, { key: "Enter" });
        await loaded();
      },
      Space: async (target: HTMLElement) => {
        target.focus();
        if (target.tagName === "BUTTON") mouse(target, "click");
        else key(target, { key: " " });
        await loaded();
      },
    };
    const ways = Object.keys(gestures) as (keyof typeof gestures)[];
    const directions = [{ target: 0, other: 1 }, { target: 1, other: 0 }] as const;
    const cases = ways.flatMap((way) => directions.map((direction) => ({ way, ...direction })));

    /** Unsaved text, caret and scroll in the pane that must not change. */
    function edit(index: number) {
      const editor = editorIn(index);
      editor.dispatch({ changes: { from: 0, insert: "unsaved " }, selection: { anchor: 3 } });
      editor.scrollDOM.scrollTop = 17;
      flush();
      const text = editor.state.doc.toString();
      return {
        expectUntouched(tab: string) {
          expect(screenOf(index)).toEqual({ tab, text });
          expect(editorIn(index), "the editor was not mounted again").toBe(editor);
          expect(editor.state.selection.main.anchor).toBe(3);
          expect(editor.scrollDOM.scrollTop).toBe(17);
          // One step back is the edit itself, and there is nothing before it.
          expect(undo(editor)).toBe(true);
          expect(editor.state.doc.toString()).toBe(text.replace("unsaved ", ""));
          expect(undo(editor)).toBe(false);
        },
      };
    }

    it.each(cases)("$way on a tab of inactive pane $target shows it there and leaves pane $other as it was", async ({ way, target, other }) => {
      const tabs = { [target]: ["alpha.md", "beta.md"], [other]: ["gamma.md", "delta.md"] };
      await mountPanes(tabs[0]!, tabs[1]!, other);
      const untouched = edit(other);

      await gestures[way](tabIn(target, id("beta.md")));

      expect(screenOf(target)).toEqual({ tab: id("beta.md"), text: onDisk("beta.md") });
      expect(activePanes()).toEqual([String(target)]);
      expect(storedLayout()).toEqual({ paneCount: 2, activePaneIndex: target });
      // The file watcher follows the document of the pane that is active now.
      expect(calls("watch_paths").at(-1)).toEqual({ paths: [`${workspace}/beta.md`] });
      untouched.expectUntouched(id("gamma.md"));
    }, APP_TIMEOUT);

    it.each(cases)("$way on a file open in both panes changes only pane $target", async ({ way, target, other }) => {
      // Pane `other` holds the same file twice over: on screen with edits
      // (beta) and in the background (alpha).
      const tabs = { [target]: ["alpha.md", "beta.md"], [other]: ["beta.md", "alpha.md"] };
      await mountPanes(tabs[0]!, tabs[1]!, other);
      const untouched = edit(other);

      await gestures[way](tabIn(target, id("beta.md")));
      expect(screenOf(target)).toEqual({ tab: id("beta.md"), text: onDisk("beta.md") });

      await press(document.querySelector<HTMLElement>(`[data-pane-index="${other}"]`)!, 0);
      expect(activePanes()).toEqual([String(other)]);
      await gestures[way](tabIn(target, id("alpha.md")));
      expect(screenOf(target)).toEqual({ tab: id("alpha.md"), text: onDisk("alpha.md") });
      expect(activePanes()).toEqual([String(target)]);
      untouched.expectUntouched(id("beta.md"));
    }, APP_TIMEOUT);

    it.each(cases)("$way on the tab already on screen in pane $target only makes the pane active", async ({ way, target, other }) => {
      const tabs = { [target]: ["alpha.md", "beta.md"], [other]: ["gamma.md"] };
      await mountPanes(tabs[0]!, tabs[1]!, target);
      const clicked = edit(target);
      await press(document.querySelector<HTMLElement>(`[data-pane-index="${other}"]`)!, 0);
      expect(activePanes()).toEqual([String(other)]);
      const reads = calls("read_file").length;

      await gestures[way](tabIn(target, id("alpha.md")));

      expect(activePanes()).toEqual([String(target)]);
      expect(calls("read_file")).toHaveLength(reads);
      expect(screenOf(other)).toEqual({ tab: id("gamma.md"), text: onDisk("gamma.md") });
      clicked.expectUntouched(id("alpha.md"));
    }, APP_TIMEOUT);

    const newTabIn = (index: number) =>
      document.querySelector<HTMLElement>(`[data-pane-index="${index}"] .tab-bar-new`)!;
    const tabNames = (index: number) => Array.from(
      document.querySelectorAll(`[data-pane-index="${index}"] .tab-bar-item-name`), (el) => el.textContent);

    it.each(cases)("$way on the + of empty pane $target opens the tab there", async ({ way, target, other }) => {
      const tabs = { [target]: [] as string[], [other]: ["gamma.md", "delta.md"] };
      await mountPanesWithEmpty(tabs[0]!, tabs[1]!, other);
      const untouched = edit(other);

      await gestures[way](newTabIn(target));

      expect(tabNames(target)).toEqual(["New Tab"]);
      expect(tabNames(other)).toEqual(["gamma.md", "delta.md"]);
      expect(activePanes()).toEqual([String(target)]);
      untouched.expectUntouched(id("gamma.md"));
    }, APP_TIMEOUT);

    it.each(cases)("$way on the + of pane $target keeps the unsaved text of the tab it covers", async ({ way, target, other }) => {
      const tabs = { [target]: ["alpha.md"], [other]: ["gamma.md"] };
      await mountPanes(tabs[0]!, tabs[1]!, target);
      const editor = editorIn(target);
      editor.dispatch({ changes: { from: 0, insert: "unsaved " } });
      flush();
      await press(document.querySelector<HTMLElement>(`[data-pane-index="${other}"]`)!, 0);

      await gestures[way](newTabIn(target));

      expect(tabNames(target)).toEqual(["alpha.md", "New Tab"]);
      expect(screenOf(target).text).toBeNull();
      expect(screenOf(other)).toEqual({ tab: id("gamma.md"), text: onDisk("gamma.md") });
      expect(tabNames(other)).toEqual(["gamma.md"]);
      await gestures.click(tabIn(target, id("alpha.md")));
      expect(screenOf(target)).toEqual({ tab: id("alpha.md"), text: `unsaved ${onDisk("alpha.md")}` });
    }, APP_TIMEOUT);

    /** Focuses the pane with its shortcut, as a person does without the mouse. */
    async function focusPane(index: 0 | 1) {
      key(document, { key: String(index + 1), ctrlKey: true });
      await loaded();
      expect(activePanes()).toEqual([String(index)]);
    }

    it.each(directions)("+ of pane $target opens the tab in the folder of that pane", async ({ target, other }) => {
      const mine = persistedTab(otherRoot, "beta.md");
      const theirs = persistedTab(workspace, "gamma.md");
      localStorage.setItem(layoutKey, JSON.stringify({ paneCount: 2, activePaneIndex: other }));
      setOpenRoots([workspace, otherRoot].map((path) => ({ id: path, path })));
      const keys = [sessionKey, rightKey];
      setTabSession({ tabs: [mine], activeTabId: mine.id }, keys[target]!);
      setTabSession({ tabs: [theirs], activeTabId: theirs.id }, keys[other]!);
      await mountApp({
        answer: (command, args) => disk(command, { ...args, path: String(args.path ?? "").replace(otherRoot, workspace) }),
      });
      await loaded();

      await gestures.Enter(newTabIn(target));

      const added = paneTabs(target).filter((tab) => tab !== mine.id);
      expect(added).toHaveLength(1);
      expect(added[0]).toMatch(new RegExp(`^${otherRoot}::`));
    }, APP_TIMEOUT);

    it.each(directions)("+ of pane $target leaves the other pane in edit mode, and the new tab has nothing unsaved", async ({ target, other }) => {
      const tabs = { [target]: ["alpha.md"], [other]: ["gamma.md"] };
      await mountPanes(tabs[0]!, tabs[1]!, target);
      const pane = (index: number) => document.querySelector<HTMLElement>(`[data-pane-index="${index}"]`)!;
      editorIn(target).dispatch({ changes: { from: 0, insert: "unsaved " } });
      flush();
      await focusPane(other);
      key(document, { key: "p", ctrlKey: true, shiftKey: true });
      await settleApp();
      const editMode = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
        .find((option) => /edit(or)? mode|mode: edit|edit only|editor only/i.test(option.textContent ?? ""));
      await press(editMode!, 0);
      await loaded();
      expect(pane(other).querySelector<HTMLElement>(".editor-panel")!.hidden).toBe(false);

      await gestures.Enter(newTabIn(target));

      expect(pane(other).querySelector<HTMLElement>(".editor-panel")!.hidden).toBe(false);
      const added = Array.from(pane(target).querySelectorAll(".tab-bar-item")).find((tab) => tab.textContent?.includes("New Tab"))!;
      expect(added.querySelector(".tab-bar-item-dirty")).toBeNull();
    }, APP_TIMEOUT);

    /** `mountPanes` for a pane whose saved session has no tab. */
    async function mountPanesWithEmpty(left: string[], right: string[], active: 0 | 1) {
      const saved = [left, right].map((paths) => paths.map((path) => persistedTab(workspace, path)));
      localStorage.setItem(layoutKey, JSON.stringify({ paneCount: 2, activePaneIndex: active }));
      setOpenRoots([{ id: workspace, path: workspace }]);
      [sessionKey, rightKey].forEach((storageKey, index) => {
        const tabs = saved[index]!;
        if (tabs.length > 0) setTabSession({ tabs, activeTabId: tabs[0]!.id }, storageKey);
      });
      await mountApp({ answer: disk });
      await loaded();
      expect([tabNames(0), tabNames(1)]).toEqual([left, right]);
      expect(activePanes()).toEqual([String(active)]);
    }

    describe("while a read is pending in each pane", () => {
      const orders = directions.flatMap((direction) =>
        (["click", "Enter"] as const).flatMap((way) =>
          (["target", "other"] as const).map((first) => ({ way, first, ...direction }))));

      it.each(orders)("$way in pane $target, the $first read ends first", async ({ way, first, target, other }) => {
        const tabs = { [target]: ["alpha.md", "beta.md"], [other]: ["gamma.md", "delta.md"] };
        await mountPanes(tabs[0]!, tabs[1]!, other);
        const release = { target: holdRead("beta.md"), other: holdRead("delta.md") };
        await gestures[way](tabIn(other, id("delta.md")));
        await gestures[way](tabIn(target, id("beta.md")));
        // Both reads are waiting: neither document is on screen yet.
        expect([screenOf(target).tab, screenOf(other).tab]).toEqual([id("beta.md"), id("delta.md")]);
        expect([screenOf(target).text, screenOf(other).text]).toEqual([null, null]);

        await release[first]();
        const second = first === "target" ? "other" : "target";
        const [ready, waiting] = first === "target" ? [target, other] : [other, target];
        const file = { [target]: "beta.md", [other]: "delta.md" } as Record<number, string>;
        expect(screenOf(ready)).toEqual({ tab: id(file[ready]!), text: onDisk(file[ready]!) });
        expect(screenOf(waiting)).toEqual({ tab: id(file[waiting]!), text: null });

        await release[second]();
        expect(screenOf(target)).toEqual({ tab: id("beta.md"), text: onDisk("beta.md") });
        expect(screenOf(other)).toEqual({ tab: id("delta.md"), text: onDisk("delta.md") });
        expect(activePanes()).toEqual([String(target)]);
        expect(calls("watch_paths").at(-1)).toEqual({ paths: [`${workspace}/beta.md`] });
      }, APP_TIMEOUT);

      it.each(["click", "Enter"] as const)("%s on another tab of the pane drops the read it replaces, in both orders", async (way) => {
        for (const late of ["beta.md", "gamma.md"]) {
          await mountPanes(["alpha.md", "beta.md", "gamma.md"], ["delta.md"], 1);
          const release = { "beta.md": holdRead("beta.md"), "gamma.md": holdRead("gamma.md") };
          await gestures[way](tabIn(0, id("beta.md")));
          await press(document.querySelector<HTMLElement>('[data-pane-index="1"]')!, 0);
          await gestures[way](tabIn(0, id("gamma.md")));

          const early = late === "beta.md" ? "gamma.md" : "beta.md";
          await release[early]();
          await release[late as "beta.md"]();

          expect(screenOf(0)).toEqual({ tab: id("gamma.md"), text: onDisk("gamma.md") });
          expect(screenOf(1)).toEqual({ tab: id("delta.md"), text: onDisk("delta.md") });
          cleanup();
          holds.clear();
          localStorage.clear();
        }
      }, APP_TIMEOUT);
    });

    describe("the shortcuts keep acting on the active pane", () => {
      it.each(directions)("next tab, New Tab and close tab with pane $target active", async ({ target, other }) => {
        const tabs = { [target]: ["alpha.md", "beta.md"], [other]: ["alpha.md", "beta.md"] };
        await mountPanes(tabs[0]!, tabs[1]!, other);
        // The focus stays on a tab of the other pane: only the active pane counts.
        await gestures.click(tabIn(other, id("alpha.md")));
        tabIn(other, id("alpha.md")).focus();
        key(document, { key: target === 0 ? "1" : "2", ctrlKey: true });
        await loaded();
        expect(activePanes()).toEqual([String(target)]);

        key(document, { key: "Tab", ctrlKey: true });
        await loaded();
        expect(screenOf(target)).toEqual({ tab: id("beta.md"), text: onDisk("beta.md") });

        key(document, { key: "t", ctrlKey: true });
        await loaded();
        expect(tabNames(target)).toEqual(["alpha.md", "beta.md", "New Tab"]);

        key(document, { key: "w", ctrlKey: true });
        await loaded();
        expect(tabNames(target)).toEqual(["alpha.md", "beta.md"]);

        expect(activePanes()).toEqual([String(target)]);
        expect(tabNames(other)).toEqual(["alpha.md", "beta.md"]);
        expect(screenOf(other)).toEqual({ tab: id("alpha.md"), text: onDisk("alpha.md") });
      }, APP_TIMEOUT);

      it("the palette's Close Tab closes in the active pane", async () => {
        await mountPanes(["alpha.md", "beta.md"], ["alpha.md", "beta.md"], 1);
        key(document, { key: "p", ctrlKey: true, shiftKey: true });
        await settleApp();
        const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
          .find((el) => /close tab/i.test(el.textContent ?? ""));
        expect(option, "the palette lists Close Tab").toBeDefined();
        await press(option!, 0);
        await loaded();
        expect(tabNames(0)).toEqual(["alpha.md", "beta.md"]);
        expect(tabNames(1)).toEqual(["beta.md"]);
      }, APP_TIMEOUT);
    });
  });

  // MRK-234 and MRK-262: the recent files, and the searches with nothing to look
  // in. Every step is the gesture of the person; the oracle is what is stored and
  // what the window shows.
  describe("the recent files follow what the person opens (MRK-234)", () => {
    const names = ["alpha.md", "beta.md", "gamma.md", "photo.png"];
    let files: Map<string, string>;
    /** Reads that wait: the path, and what lets it go. */
    let slow: Map<string, Promise<void>>;
    let writes: Promise<void>;
    /** Files whose read fails. */
    let refused: Set<string>;
    const broken = "broken.md";

    const answer: AppAnswer = (command, args) => {
      const arg = args as Record<string, string>;
      const run = (action: () => unknown) => (async () => action())();
      switch (command) {
        case "read_dir": return run(() => {
          if (files.has(arg.path!)) throw "Not a directory (os error 20)";
          const inside = [...files.keys()].filter((path) => path.startsWith(`${arg.path}/`)).map((path) => path.slice(arg.path!.length + 1));
          const entry = (path: string): FSEntry => ({ kind: "file", name: path.slice(path.lastIndexOf("/") + 1), path });
          const folders = ["sub", ...new Set(inside.filter((path) => path.includes("/")).map((path) => path.split("/")[0]!))];
          return [
            ...[...new Set(folders)].map((name) => ({
              kind: "directory", name, path: name, children: inside.filter((path) => path.startsWith(`${name}/`)).map(entry),
            })),
            ...inside.filter((path) => !path.includes("/")).map(entry),
          ];
        });
        case "read_file": return files.has(arg.path!) ? run(async () => {
          await slow.get(arg.path!);
          if (refused.has(arg.path!.slice(arg.path!.lastIndexOf("/") + 1))) throw "Permission denied (os error 13)";
          return files.get(arg.path!);
        }) : undefined;
        case "write_file": return run(async () => {
          await writes;
          files.set(arg.path!, arg.content!);
        });
        case "rename_file": return run(() => {
          const from = `${arg.root}/${arg.oldRelative}`;
          for (const [path, text] of [...files]) {
            if (path !== from && !path.startsWith(`${from}/`)) continue;
            files.delete(path);
            files.set(`${arg.root}/${arg.newRelative}${path.slice(from.length)}`, text);
          }
        });
        case "move_path": return run(() => {
          files.set(`${arg.dstRoot}/${arg.dstRelative}`, files.get(`${arg.srcRoot}/${arg.srcRelative}`)!);
          files.delete(`${arg.srcRoot}/${arg.srcRelative}`);
        });
        case "trash_path": return run(() => {
          const gone = `${arg.root}/${arg.relative}`;
          for (const path of [...files.keys()]) if (path === gone || path.startsWith(`${gone}/`)) files.delete(path);
        });
        case "save_file_dialog": return Promise.resolve(`${workspace}/draft.md`);
        case "window_capabilities": return Promise.resolve({ minimize: true, maximize: true });
        case "open_directory_dialog": return Promise.resolve(workspace);
      }
      return undefined;
    };

    beforeEach(() => {
      workerAnswers = true;
      vi.spyOn(console, "error").mockImplementation(() => {});
      files = new Map([...names, broken, "sub/deep.md"].map((name) => [`${workspace}/${name}`, "# content"]));
      slow = new Map();
      writes = Promise.resolve();
      refused = new Set([broken]);
    });
    afterEach(() => { workerAnswers = false; });

    const recents = () => (JSON.parse(localStorage.getItem("markdraw-recent-files-v2") ?? "[]") as { path: string }[]).map(({ path }) => path);
    const item = (path: string) => document.querySelector<HTMLElement>(`.tree-item[data-path="${path}"]`)!;
    const click = async (path: string) => {
      item(path).click();
      await loadedApp();
    };
    const middleClick = async (path: string) => {
      item(path).dispatchEvent(new MouseEvent("mousedown", { button: 1, bubbles: true, cancelable: true }));
      await loadedApp();
    };
    const doubleClick = async (path: string) => {
      item(path).click();
      item(path).click();
      item(path).dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
      await loadedApp();
    };
    const pickInQuickOpen = async (path: string) => {
      await pressKey("p");
      const input = document.querySelector<HTMLInputElement>(".quick-open-input")!;
      input.value = path;
      input.dispatchEvent(new InputEvent("input", { bubbles: true }));
      flush();
      await inPalette("Enter");
    };
    const drop = async (path: string) => {
      const event = new Event("drop", { bubbles: true, cancelable: true });
      Object.assign(event, { dataTransfer: { types: ["Files", "text/uri-list"], files: [], getData: () => `file://${workspace}/${path}` } });
      window.dispatchEvent(event);
      await loadedApp();
      await loadedApp();
    };
    const imageLoads = async () => {
      document.querySelector(".preview-panel img")!.dispatchEvent(new Event("load"));
      await loadedApp();
    };
    const moveTab = async (path: string, from: number) => {
      (window as unknown as { __DEV__: { moveTab: (id: string, from: number) => void } }).__DEV__.moveTab(`${workspace}::${path}`, from);
      await loadedApp();
    };
    /** Holds the read of each file until its function is called. */
    const hold = (...paths: string[]) => Object.fromEntries(paths.map((path) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      slow.set(`${workspace}/${path}`, promise);
      return [path, async () => { resolve(); slow.delete(`${workspace}/${path}`); await loadedApp(); }];
    }));
    const options = () => Array.from(document.querySelectorAll('[role="option"] .quick-open-row-name'), (el) => el.textContent);
    const inPalette = async (key: string) => {
      document.querySelector<HTMLInputElement>(".quick-open-input")!
        .dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      await loadedApp();
    };

    async function openApp(tabs: string[] = [], active = tabs[0]) {
      setOpenRoots([{ id: workspace, path: workspace }]);
      if (tabs.length) {
        setTabSession({ tabs: tabs.map((name) => persistedTab(workspace, name)), activeTabId: `${workspace}::${active}` }, sessionKey);
      }
      await mountApp({ answer });
      // What an image asks for its address.
      (globalThis as unknown as { __TAURI_INTERNALS__: Record<string, unknown> }).__TAURI_INTERNALS__.convertFileSrc = (path: string) => `asset:${path}`;
      await loadedApp();
    }

    it("single clicks record nothing, and each way to fix a tab records its file first", async () => {
      await openApp();
      for (const name of ["alpha.md", "beta.md", "gamma.md"]) await click(name);
      expect([tabIds().length, recents()]).toEqual([1, []]);

      await doubleClick("alpha.md");
      expect(recents()).toEqual(["alpha.md"]);
      item("beta.md").dispatchEvent(new MouseEvent("mousedown", { button: 1, bubbles: true, cancelable: true }));
      await loadedApp();
      expect(recents()).toEqual(["beta.md", "alpha.md"]);
      // The tab bar pins a temporary tab.
      await click("gamma.md");
      expect(recents()).toEqual(["beta.md", "alpha.md"]);
      document.querySelector('[data-tab-id$="gamma.md"] .tab-bar-item')!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      await loadedApp();
      expect(recents()).toEqual(["gamma.md", "beta.md", "alpha.md"]);
    }, APP_TIMEOUT);

    it("text typed in the temporary tab records its file", async () => {
      await openApp();
      await click("beta.md");
      Array.from(document.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find((el) => el.textContent?.trim() === "Edit")!.click();
      await loadedApp();
      expect(recents()).toEqual([]);
      editorIn(0).dispatch({ changes: { from: 0, insert: "typed " } });
      await loadedApp();
      expect(recents()).toEqual(["beta.md"]);
    }, APP_TIMEOUT);

    it("an image enters when its tab is fixed, a draft only when it is saved", async () => {
      await openApp();
      await click("photo.png");
      expect(recents()).toEqual([]);
      await doubleClick("photo.png");
      expect(recents()).toEqual(["photo.png"]);

      await pressKey("p", { shiftKey: true });
      await press(Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
        .find((el) => /new scratch.*markdown/i.test(el.textContent ?? ""))!, 0);
      editorIn(0).dispatch({ changes: { from: 0, insert: "a draft" } });
      await loadedApp();
      expect(recents()).toEqual(["photo.png"]);
      await pressKey("s");
      expect(files.get(`${workspace}/draft.md`)).toBe("a draft");
      expect(recents()).toEqual(["draft.md", "photo.png"]);
    }, APP_TIMEOUT);

    it("a closed tab that comes back is recorded, and a tab moved to the other pane only when that fixes it", async () => {
      await openApp();
      await doubleClick("alpha.md");
      await doubleClick("beta.md");
      tabIn(0, alphaId).click();
      await loadedApp();
      await pressKey("w");
      await pressKey("T", { shiftKey: true });
      expect(recents()).toEqual(["alpha.md", "beta.md"]);

      await moveTab("beta.md", 0);
      expect(paneTabs(1)).toEqual([betaId]);
      expect(recents()).toEqual(["alpha.md", "beta.md"]);
      await press(document.querySelector<HTMLElement>('[data-pane-index="0"]')!, 0);
      await click("gamma.md");
      expect(recents()).toEqual(["alpha.md", "beta.md"]);
      await moveTab("gamma.md", 0);
      expect(recents()).toEqual(["gamma.md", "alpha.md", "beta.md"]);
    }, APP_TIMEOUT);

    it("a click in a tab of + records its file, because that tab stays", async () => {
      await openApp();
      await pressKey("t");
      await click("alpha.md");
      expect(recents()).toEqual(["alpha.md"]);
    }, APP_TIMEOUT);

    it("restored tabs, and a tab brought to the front, leave the list alone", async () => {
      localStorage.setItem("markdraw-recent-files-v2", JSON.stringify(
        ["gamma.md", "beta.md"].map((name) => ({ name, path: name, rootName: "workspace", rootPath: workspace })),
      ));
      await openApp(["alpha.md", "beta.md"]);
      expect(activeTabId()).toBe(alphaId);
      expect(recents()).toEqual(["gamma.md", "beta.md"]);
      tabIn(0, betaId).click();
      await loadedApp();
      expect(activeTabId()).toBe(betaId);
      tabIn(0, alphaId).click();
      await loadedApp();
      expect(recents()).toEqual(["gamma.md", "beta.md"]);
    }, APP_TIMEOUT);

    it("a file is recorded at the gesture, and taken out when its read fails", async () => {
      const reads = hold("alpha.md", broken);
      await openApp();
      await doubleClick("alpha.md");
      expect(recents()).toEqual(["alpha.md"]);
      await reads["alpha.md"]!();
      expect(recents()).toEqual(["alpha.md"]);
      await doubleClick(broken);
      expect(activeTabId()).toBe(`${workspace}::${broken}`);
      await reads[broken]!();
      expect(recents()).toEqual(["alpha.md"]);
      await pickInQuickOpen(broken);
      expect(activeTabId()).toBe(`${workspace}::${broken}`);
      expect(recents()).toEqual(["alpha.md"]);
    }, APP_TIMEOUT);

    const gestures = [
      ["double clicks", () => doubleClick],
      ["middle clicks", () => middleClick],
      ["Ctrl+P", () => pickInQuickOpen],
      ["drops", () => drop],
    ] as const;
    describe.each(gestures)("three files in a row by %s, with the reads still running", (_name, gesture) => {
      const three = ["alpha.md", "beta.md", "gamma.md"];
      const last = [...three].reverse();
      const openThree = async () => {
        vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
        const reads = hold(...three);
        await openApp();
        for (const path of three) await gesture()(path);
        return reads;
      };

      it("keep the order of the gestures, whatever read ends first", async () => {
        const reads = await openThree();
        expect(recents()).toEqual(last);
        for (const path of ["gamma.md", "alpha.md", "beta.md"]) await reads[path]!();
        await loadedApp();
        expect(recents()).toEqual(last);
        // A tab shown again changes nothing, though its read ends only now.
        for (const id of tabIds()) {
          document.querySelector<HTMLElement>(`[data-tab-id="${id}"] .tab-bar-item`)!.click();
          await loadedApp();
        }
        expect(recents()).toEqual(last);
      }, APP_TIMEOUT);

      it.each(three)("only the one that fails is out: %s", async (failing) => {
        refused.add(failing);
        const reads = await openThree();
        for (const path of ["beta.md", "gamma.md", "alpha.md"]) await reads[path]!();
        await loadedApp();
        expect(recents()).toEqual(last.filter((path) => path !== failing));
      }, APP_TIMEOUT);
    });

    it("files of the list of recents keep the order of the gestures, and the one that fails leaves", async () => {
      localStorage.setItem("markdraw-recent-files-v2", JSON.stringify(
        ["gamma.md", "beta.md", "alpha.md"].map((name) => ({ name, path: name, rootName: "notes", rootPath: workspace })),
      ));
      await mountApp({ answer });
      const reads = hold("alpha.md", "beta.md");
      refused.add("beta.md");
      const row = (name: string) => Array.from(document.querySelectorAll<HTMLElement>(".recent-item-main")).find((el) => el.textContent?.includes(name))!;
      row("alpha.md").click();
      flush();
      row("beta.md").click();
      await loadedApp();
      expect(recents()).toEqual(["beta.md", "alpha.md", "gamma.md"]);
      await reads["beta.md"]!();
      await reads["alpha.md"]!();
      expect(recents()).toEqual(["alpha.md", "gamma.md"]);
      expect(localStorage.getItem("markdraw-recent-files-v2")).not.toContain('"rootName":"workspace"');
    }, APP_TIMEOUT);

    it("an old read that fails after a newer one worked does not take the file out", async () => {
      const reads = hold("alpha.md");
      refused.add("alpha.md");
      await openApp();
      await doubleClick("alpha.md");
      await doubleClick("beta.md");
      const old = reads["alpha.md"]!;
      slow.delete(`${workspace}/alpha.md`);
      refused.delete("alpha.md");
      tabIn(0, alphaId).click();
      await loadedApp();
      expect(tabIn(0, alphaId).className).toContain("tab-bar-item-active");
      refused.add("alpha.md");
      await old();
      expect(recents()).toEqual(["beta.md", "alpha.md"]);
    }, APP_TIMEOUT);

    it("a tab closed, renamed or moved to the other pane during its read keeps its file in the list", async () => {
      const reads = hold("alpha.md", "beta.md", "gamma.md");
      await openApp();
      await doubleClick("alpha.md");
      await pressKey("w");
      expect(tabIds()).toEqual([]);
      await doubleClick("beta.md");
      item("beta.md").dispatchEvent(new Event("tree-rename"));
      await settleApp();
      const label = item("beta.md").querySelector<HTMLElement>(".tree-name")!;
      label.textContent = "renamed.md";
      label.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await loadedApp();
      // The old name has no file any more: that read fails, and says nothing.
      refused.add("beta.md");
      await doubleClick("gamma.md");
      await moveTab("gamma.md", 0);
      expect(paneTabs(1)).toEqual([`${workspace}::gamma.md`]);
      for (const path of ["alpha.md", "beta.md", "gamma.md"]) await reads[path]!();
      expect(recents()).toEqual(["gamma.md", "renamed.md", "alpha.md"]);
    }, APP_TIMEOUT);

    describe("a fixed tab whose file did not open", () => {
      const openBroken = async () => {
        await openApp();
        await doubleClick("alpha.md");
        await doubleClick(broken);
        expect(recents()).toEqual(["alpha.md"]);
      };
      const show = async (pane: number, path: string) => {
        tabIn(pane, `${workspace}::${path}`).click();
        await loadedApp();
      };

      it("records it when the tab is shown and the file opens", async () => {
        await openBroken();
        await show(0, "alpha.md");
        refused.clear();
        await show(0, broken);
        expect(recents()).toEqual([broken, "alpha.md"]);
      }, APP_TIMEOUT);

      it("also from the other pane", async () => {
        await openBroken();
        // The other pane reads it again: until that ends, it did not open.
        const reads = hold(broken);
        await moveTab(broken, 0);
        expect(recents()).toEqual(["alpha.md"]);
        await reads[broken]!();
        expect([paneTabs(1), recents()]).toEqual([[`${workspace}::${broken}`], ["alpha.md"]]);
        await doubleClick("beta.md");
        refused.clear();
        await show(1, broken);
        // At the place of its gesture, before the one of beta.md.
        expect(recents()).toEqual(["beta.md", broken, "alpha.md"]);
      }, APP_TIMEOUT);

      it("also after the split closed", async () => {
        await openApp();
        await doubleClick("alpha.md");
        await pressKey("\\");
        await doubleClick(broken);
        await pressKey("\\");
        expect(tabIds()).toEqual([alphaId, `${workspace}::${broken}`]);
        expect(recents()).toEqual(["alpha.md"]);
        refused.clear();
        await show(0, broken);
        expect(recents()).toEqual([broken, "alpha.md"]);
      }, APP_TIMEOUT);

      it("asked for again, takes the place of that gesture and not of its read", async () => {
        await openBroken();
        refused.clear();
        const reads = hold(broken);
        await doubleClick(broken);
        await doubleClick("beta.md");
        expect(recents()).toEqual(["beta.md", broken, "alpha.md"]);
        await reads[broken]!();
        await show(0, broken);
        expect(recents()).toEqual(["beta.md", broken, "alpha.md"]);
      }, APP_TIMEOUT);
    });

    it("an image that the viewer cannot show leaves the list, and comes back when it can", async () => {
      await openApp();
      await doubleClick("alpha.md");
      await doubleClick("photo.png");
      expect(recents()).toEqual(["photo.png", "alpha.md"]);
      const fail = async () => {
        document.querySelector(".preview-panel img")!.dispatchEvent(new Event("error"));
        await loadedApp();
      };
      await fail();
      expect(recents()).toEqual(["alpha.md"]);
      // To leave the image is not to open it.
      await doubleClick("beta.md");
      expect(recents()).toEqual(["beta.md", "alpha.md"]);
      await doubleClick("photo.png");
      expect(recents()).toEqual(["photo.png", "beta.md", "alpha.md"]);
      await fail();
      expect(recents()).toEqual(["beta.md", "alpha.md"]);
      await click("photo.png");
      expect(recents()).toEqual(["beta.md", "alpha.md"]);
      await imageLoads();
      expect(recents()).toEqual(["photo.png", "beta.md", "alpha.md"]);
    }, APP_TIMEOUT);

    it("an image that already failed in a temporary tab is not recorded when the tab bar fixes it", async () => {
      await openApp();
      await click("photo.png");
      document.querySelector(".preview-panel img")!.dispatchEvent(new Event("error"));
      await loadedApp();
      tabIn(0, `${workspace}::photo.png`).dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      await loadedApp();
      expect(document.querySelector('[data-tab-id$="photo.png"] [data-preview]')).toBeNull();
      expect(recents()).toEqual([]);
    }, APP_TIMEOUT);

    // The rule: the person asked to keep the file, and the last try to show it did
    // not fail; its place is the one of the last time the person asked.
    describe("each gesture with each outcome", () => {
      const trash = async (path: string) => {
        item(path).dispatchEvent(new Event("tree-trash"));
        await settleApp();
        await answerDialog("Move to Trash");
        await loadedApp();
      };
      const rename = async (path: string, name: string) => {
        item(path).dispatchEvent(new Event("tree-rename"));
        await settleApp();
        const label = item(path).querySelector<HTMLElement>(".tree-name")!;
        label.textContent = name;
        label.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        await loadedApp();
      };
      const barDoubleClick = async (path: string) => {
        tabIn(0, `${workspace}::${path}`).dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
        await loadedApp();
      };
      const type = async (path: string) => {
        await click(path);
        Array.from(document.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find((el) => el.textContent?.trim() === "Edit")!.click();
        await loadedApp();
        editorIn(0).dispatch({ changes: { from: 0, insert: "typed " } });
        await loadedApp();
      };
      const file = "beta.md";
      const gestures: Record<string, (path: string) => Promise<void>> = {
        "a double click": doubleClick,
        "a middle click": middleClick,
        "Ctrl+P": pickInQuickOpen,
        "a drop": drop,
        "a click in a tab of +": async (path) => { await pressKey("t"); await click(path); },
        "a double click in the tab bar": async (path) => { await click(path); await barDoubleClick(path); },
        "the list of recents": async (path) => {
          Array.from(document.querySelectorAll<HTMLElement>(".recent-item-main")).find((el) => el.textContent?.includes(path))!.click();
          await loadedApp();
        },
        "Ctrl+Shift+T": async (path) => { await click(path); await pressKey("w"); await pressKey("T", { shiftKey: true }); },
        "an edit": type,
        "a single click": click,
      };
      const asks = Object.keys(gestures).filter((name) => name !== "a single click");
      /** The app before the gesture: the list has alpha.md, or both for its own rows. */
      const start = async (gesture: string) => {
        vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
        if (gesture !== "the list of recents") {
          await openApp();
          await doubleClick("alpha.md");
          return;
        }
        localStorage.setItem("markdraw-recent-files-v2", JSON.stringify(["alpha.md", file].map((name) => (
          { name, path: name, rootName: "workspace", rootPath: workspace }))));
        await mountApp({ answer });
      };
      const openFolderAgain = async () => {
        await (window as unknown as { __DEV__: { openFolder: (path: string) => Promise<unknown> } }).__DEV__.openFolder(workspace);
        await loadedApp();
      };
      const closeFolder = async () => {
        document.querySelector(".file-tree-list")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        await loadedApp();
        const close = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((el) => el.textContent?.includes("Close All Workspaces"))!;
        for (const type of ["pointerdown", "pointerup"]) close.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, pointerType: "mouse" }));
        close.click();
        await loadedApp();
        await answerDialog("Close All");
      };
      const tabs = () => document.querySelector(`[data-tab-id="${workspace}::${file}"]`);
      const showAgain = async () => {
        if (tabs()) tabIn(0, `${workspace}::${file}`).click();
        else await click(file);
        await loadedApp();
      };

      it.each([
        ...asks.map((gesture) => [gesture, ["gamma.md", file, "alpha.md"]] as const),
        ["a single click", ["gamma.md", "alpha.md"]] as const,
      ])("%s, shown", async (gesture, list) => {
        await start(gesture);
        await gestures[gesture]!(file);
        expect(recents()).toEqual(list.slice(1));
        await doubleClick("gamma.md");
        await showAgain();
        expect(recents()).toEqual(list);
      }, APP_TIMEOUT);

      // A file that did not open has no text to edit.
      it.each([...asks.filter((name) => name !== "an edit"), "a single click"])("%s, failed, and then shown", async (gesture) => {
        await start(gesture);
        refused.add(file);
        await gestures[gesture]!(file);
        expect(recents()).toEqual(["alpha.md"]);
        await doubleClick("gamma.md");
        await showAgain();
        expect(recents()).toEqual(["gamma.md", "alpha.md"]);
        refused.delete(file);
        await click("alpha.md");
        await showAgain();
        // Back at the place of its gesture, not at the top.
        expect(recents()).toEqual(gesture === "a single click" ? ["gamma.md", "alpha.md"] : ["gamma.md", file, "alpha.md"]);
      }, APP_TIMEOUT);

      it.each([...asks, "a single click"])("%s, shown and then gone", async (gesture) => {
        await start(gesture);
        await gestures[gesture]!(file);
        await trash(file);
        expect(recents()).toEqual(["alpha.md"]);
        // Asked for again, but there is no file to show.
        if (tabs()) await barDoubleClick(file);
        expect(recents()).toEqual(["alpha.md"]);
        await pressKey("T", { shiftKey: true });
        expect(recents()).toEqual(["alpha.md"]);
      }, APP_TIMEOUT);

      it.each([...asks.filter((name) => name !== "an edit"), "a single click"])("%s, left before its end", async (gesture) => {
        await start(gesture);
        const reads = hold(file);
        await gestures[gesture]!(file);
        await doubleClick("gamma.md");
        await reads[file]!();
        // The drop opens one file at a time: it takes the screen back, not the place.
        expect(recents()).toEqual(gesture === "a single click" ? ["gamma.md", "alpha.md"] : ["gamma.md", file, "alpha.md"]);
      }, APP_TIMEOUT);

      it.each(["a double click", "a middle click", "Ctrl+P", "a double click in the tab bar", "a click in a tab of +"])("an image: %s, failed, and then shown", async (gesture) => {
        await openApp();
        await doubleClick("alpha.md");
        await gestures[gesture]!("photo.png");
        document.querySelector(".preview-panel img")!.dispatchEvent(new Event("error"));
        await loadedApp();
        expect(recents()).toEqual(["alpha.md"]);
        await doubleClick("beta.md");
        tabIn(0, `${workspace}::photo.png`).click();
        await loadedApp();
        expect(recents()).toEqual(["beta.md", "alpha.md"]);
        await imageLoads();
        expect(recents()).toEqual(["beta.md", "photo.png", "alpha.md"]);
      }, APP_TIMEOUT);

      it("an image that failed in a temporary tab, was shown, and is then fixed", async () => {
        await openApp();
        await doubleClick("alpha.md");
        await click("photo.png");
        document.querySelector(".preview-panel img")!.dispatchEvent(new Event("error"));
        await loadedApp();
        tabIn(0, alphaId).click();
        await loadedApp();
        tabIn(0, `${workspace}::photo.png`).click();
        await loadedApp();
        await imageLoads();
        expect(recents()).toEqual(["alpha.md"]);
        await barDoubleClick("photo.png");
        expect(recents()).toEqual(["photo.png", "alpha.md"]);
      }, APP_TIMEOUT);

      it("a file deleted outside the app leaves the list, and comes back to its place with the file", async () => {
        await openApp();
        const callbacks: ((event: unknown) => void)[] = [];
        (globalThis as unknown as { __TAURI_INTERNALS__: Record<string, unknown> }).__TAURI_INTERNALS__
          .transformCallback = (callback: (event: unknown) => void) => callbacks.push(callback);
        for (const path of ["alpha.md", file, "gamma.md"]) await doubleClick(path);
        await showAgain();
        const text = files.get(`${workspace}/${file}`)!;
        const changed = async () => {
          for (const [, args] of invoke.mock.calls.filter(([command, args]) => command === "plugin:event|listen" && (args as { event: string }).event === "fs-change")) {
            callbacks[((args as { handler: number }).handler) - 1]!({ event: "fs-change", id: 1, payload: { paths: [`${workspace}/${file}`] } });
          }
          await loadedApp();
          await vi.advanceTimersByTimeAsync(1_000);
          await loadedApp();
        };
        refused.add(file);
        await changed();
        expect(recents()).toEqual(["gamma.md", "alpha.md"]);
        refused.delete(file);
        files.set(`${workspace}/${file}`, `${text} again`);
        await changed();
        expect(recents()).toEqual(["gamma.md", file, "alpha.md"]);
      }, APP_TIMEOUT);

      it("a tab reopened after its folder closed is not a recent file until the folder is back", async () => {
        await openApp();
        for (const path of ["alpha.md", file]) await doubleClick(path);
        await closeFolder();
        expect([tabIds(), recents()]).toEqual([[], [file, "alpha.md"]]);
        await pressKey("T", { shiftKey: true });
        await pressKey("T", { shiftKey: true });
        expect([tabIds(), recents()]).toEqual([[betaId, alphaId], []]);
        await openFolderAgain();
        for (const id of [alphaId, betaId]) {
          tabIn(0, id).click();
          await loadedApp();
        }
        // In the order they were asked for again.
        expect(recents()).toEqual(["alpha.md", file]);
      }, APP_TIMEOUT);

      it("a file that the tree does not have for a while, with its text still in the tab", async () => {
        await openApp();
        for (const path of [file, "alpha.md"]) await doubleClick(path);
        const refreshTree = async () => {
          (window as unknown as { __DEV__: { toggleShowHidden: () => void } }).__DEV__.toggleShowHidden();
          await loadedApp();
        };
        const text = files.get(`${workspace}/${file}`)!;
        files.delete(`${workspace}/${file}`);
        await refreshTree();
        expect(item(file)).toBeNull();
        await showAgain();
        expect(recents()).toEqual(["alpha.md"]);
        tabIn(0, alphaId).click();
        await loadedApp();
        files.set(`${workspace}/${file}`, text);
        await refreshTree();
        await showAgain();
        expect(recents()).toEqual(["alpha.md", file]);
      }, APP_TIMEOUT);

      it.each([
        ["shown by its tab", async () => { tabIn(0, `${workspace}::renamed.md`).click(); await loadedApp(); }, ["gamma.md", "renamed.md", "alpha.md"]],
        ["only fixed again", () => barDoubleClick("renamed.md"), ["gamma.md", "alpha.md"]],
      ])("a file that failed and was then renamed, %s", async (_what, then, list) => {
        await openApp();
        await doubleClick("alpha.md");
        refused.add(file);
        await doubleClick(file);
        await doubleClick("gamma.md");
        expect(recents()).toEqual(["gamma.md", "alpha.md"]);
        await rename(file, "renamed.md");
        refused.delete(file);
        await then();
        expect(recents()).toEqual(list);
      }, APP_TIMEOUT);

      it("a file of the last session that fails comes back to its place in the saved list", async () => {
        localStorage.setItem("markdraw-recent-files-v2", JSON.stringify(["gamma.md", file, "alpha.md"].map((name) => (
          { name, path: name, rootName: "workspace", rootPath: workspace }))));
        refused.add(file);
        await openApp(["alpha.md", file]);
        await showAgain();
        expect(recents()).toEqual(["gamma.md", "alpha.md"]);
        refused.delete(file);
        tabIn(0, alphaId).click();
        await loadedApp();
        await showAgain();
        expect(recents()).toEqual(["gamma.md", file, "alpha.md"]);
      }, APP_TIMEOUT);

      it("a list that the person cleared stays empty when its files are shown again", async () => {
        await openApp();
        await doubleClick(file);
        await closeFolder();
        Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((el) => el.textContent?.trim() === "Clear")!.click();
        await loadedApp();
        expect(recents()).toEqual([]);
        await openFolderAgain();
        await click(file);
        expect(recents()).toEqual([]);
      }, APP_TIMEOUT);

      it.each([
        ["whose folder does not open", { name: "lost.md", path: "lost.md", rootName: "gone", rootPath: "/gone" }],
        ["that is not in its folder any more", { name: "lost.md", path: "lost.md", rootName: "workspace", rootPath: workspace }],
      ])("a file of the list of recents %s leaves the list", async (_what, lost) => {
        const kept = { name: "alpha.md", path: "alpha.md", rootName: "workspace", rootPath: workspace };
        localStorage.setItem("markdraw-recent-files-v2", JSON.stringify([kept, lost]));
        await mountApp({ answer: (command, args) => (
          (args as { path?: string } | undefined)?.path?.startsWith("/gone") ? Promise.reject(missing) : answer(command, args)) });
        Array.from(document.querySelectorAll<HTMLElement>(".recent-item-main")).find((el) => el.textContent?.includes("lost.md"))!.click();
        await loadedApp();
        expect([tabIds(), JSON.parse(localStorage.getItem("markdraw-recent-files-v2")!)]).toEqual([[], [kept]]);
      }, APP_TIMEOUT);

      describe("a folder that went to the Trash", () => {
        const openInFolder = async (path: string) => {
          files.set(`${workspace}/sub2/deep.md`, "# content");
          await openApp();
          await doubleClick("alpha.md");
          item(path.split("/")[0]!).dispatchEvent(new Event("tree-expand"));
          await loadedApp();
          await click(path);
          expect([tabIds(), recents()]).toEqual([[alphaId, `${workspace}::${path}`], ["alpha.md"]]);
        };
        const trashFolder = async () => {
          await trash("sub");
          expect([files.has(`${workspace}/sub/deep.md`), files.has(`${workspace}/sub2/deep.md`)]).toEqual([false, true]);
        };

        it("keeps out a file that was in it, also when the person goes on typing in its tab", async () => {
          await openInFolder("sub/deep.md");
          Array.from(document.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find((el) => el.textContent?.trim() === "Edit")!.click();
          await loadedApp();
          // The disk does not take the text, so the tab stays when the file goes.
          writes = Promise.reject("No space left on device (os error 28)");
          writes.catch(() => {});
          editorIn(0).dispatch({ changes: { from: 0, insert: "typed " } });
          await loadedApp();
          expect(recents()).toEqual(["sub/deep.md", "alpha.md"]);
          await trashFolder();
          expect([tabIds(), recents()]).toEqual([[alphaId, `${workspace}::sub/deep.md`], ["alpha.md"]]);
          editorIn(0).dispatch({ changes: { from: 0, insert: "more " } });
          await settleApp();
          expect(editorIn(0).state.doc.toString()).toContain("more typed");
          expect(recents()).toEqual(["alpha.md"]);
        }, APP_TIMEOUT);

        it("says nothing of a file in a folder whose name only starts like it", async () => {
          await openInFolder("sub2/deep.md");
          await trashFolder();
          await barDoubleClick("sub2/deep.md");
          expect(recents()).toEqual(["sub2/deep.md", "alpha.md"]);
        }, APP_TIMEOUT);
      });

      it("typing in a file writes the list once, and not at all when the file is already first", async () => {
        await openApp();
        for (const path of [file, "alpha.md"]) await doubleClick(path);
        await showAgain();
        Array.from(document.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find((el) => el.textContent?.trim() === "Edit")!.click();
        await loadedApp();
        const storage = localStorage;
        let writes = 0;
        vi.stubGlobal("localStorage", new Proxy(storage, {
          get: (target, name) => name === "setItem"
            ? (key: string, value: string) => { if (key === "markdraw-recent-files-v2") writes += 1; target.setItem(key, value); }
            : typeof Reflect.get(target, name) === "function" ? Reflect.get(target, name).bind(target) : Reflect.get(target, name),
        }));
        onTestFinished(() => { vi.stubGlobal("localStorage", storage); });
        const typeLetters = async () => {
          for (let letter = 0; letter < 20; letter += 1) {
            editorIn(0).dispatch({ changes: { from: 0, insert: "a" } });
            await settleApp();
          }
        };
        expect(recents()).toEqual(["alpha.md", file]);
        await typeLetters();
        expect([writes, recents()]).toEqual([1, [file, "alpha.md"]]);
        await typeLetters();
        expect([writes, recents()]).toEqual([1, [file, "alpha.md"]]);
        expect(editorIn(0).state.doc.toString()).toContain("a".repeat(40));
      }, APP_TIMEOUT);

      it("what the person takes out of the list stays out until it is asked for again", async () => {
        await openApp();
        for (const path of ["alpha.md", file, "gamma.md"]) await doubleClick(path);
        await closeFolder();
        const row = Array.from(document.querySelectorAll<HTMLElement>(".recent-item")).find((el) => el.textContent?.includes(file))!;
        row.querySelector<HTMLElement>(".recent-item-remove")!.click();
        await loadedApp();
        expect(recents()).toEqual(["gamma.md", "alpha.md"]);
        await openFolderAgain();
        await click(file);
        expect(recents()).toEqual(["gamma.md", "alpha.md"]);
        await barDoubleClick(file);
        expect(recents()).toEqual([file, "gamma.md", "alpha.md"]);
      }, APP_TIMEOUT);
    });

    it("a file moved to another open folder is in the list with that folder", async () => {
      setOpenRoots([workspace, otherRoot].map((path) => ({ id: path, path })));
      files.set(`${otherRoot}/other.md`, "# other");
      await mountApp({ answer });
      await loadedApp();
      const inRoot = (path: string, root: string) => document.querySelector<HTMLElement>(`.tree-item[data-path="${path}"][data-root-id="${root}"]`)!;
      await doubleClick("alpha.md");
      inRoot("alpha.md", workspace).dispatchEvent(new Event("tree-cut"));
      await settleApp();
      inRoot("sub", otherRoot).dispatchEvent(new Event("tree-paste"));
      await loadedApp();
      expect(files.has(`${otherRoot}/sub/alpha.md`)).toBe(true);
      expect(JSON.parse(localStorage.getItem("markdraw-recent-files-v2")!)).toEqual(
        [{ name: "alpha.md", path: "sub/alpha.md", rootName: "workspace-two", rootPath: otherRoot }],
      );
    }, APP_TIMEOUT);

    it("Ctrl+P lists the last opened first, at the first try, and records a file that is already fixed", async () => {
      await openApp();
      for (const name of ["beta.md", "gamma.md", "alpha.md"]) await doubleClick(name);
      await pressKey("p");
      expect(options().slice(0, 3)).toEqual(["alpha.md", "gamma.md", "beta.md"]);
      await inPalette("ArrowDown");
      await inPalette("ArrowDown");
      await inPalette("Enter");
      expect(activeTabId()).toBe(betaId);
      expect(recents()).toEqual(["beta.md", "alpha.md", "gamma.md"]);
      await pressKey("p");
      expect(options().slice(0, 3)).toEqual(["beta.md", "alpha.md", "gamma.md"]);
    }, APP_TIMEOUT);

    it("a file of the start screen goes back to the top, in a temporary tab", async () => {
      localStorage.setItem("markdraw-recent-files-v2", JSON.stringify(
        ["gamma.md", "beta.md"].map((name) => ({ name, path: name, rootName: "workspace", rootPath: workspace })),
      ));
      await mountApp({ answer });
      Array.from(document.querySelectorAll<HTMLElement>(".recent-item-main")).find((el) => el.textContent?.includes("beta.md"))!.click();
      await loadedApp();
      expect(activeTabId()).toBe(betaId);
      expect(recents()).toEqual(["beta.md", "gamma.md"]);
    }, APP_TIMEOUT);

    it("the same file fixed in two panes is there once, and closing the split changes nothing", async () => {
      await openApp();
      await doubleClick("alpha.md");
      await doubleClick("beta.md");
      await pressKey("\\");
      await doubleClick("alpha.md");
      expect([paneTabs(0), paneTabs(1)]).toEqual([[alphaId, betaId], [alphaId]]);
      expect(recents()).toEqual(["alpha.md", "beta.md"]);
      await press(document.querySelector<HTMLElement>('[data-pane-index="1"]')!, 0);
      await click("photo.png");
      await pressKey("\\");
      expect(document.querySelectorAll("[data-pane-index]")).toHaveLength(1);
      expect(tabIds()).toContain(`${workspace}::photo.png`);
      expect(recents()).toEqual(["alpha.md", "beta.md"]);
    }, APP_TIMEOUT);

    it("an edit that the collapse of the split moves to a temporary tab does not change the order", async () => {
      await openApp();
      await click("beta.md");
      await pressKey("\\");
      await click("beta.md");
      // The disk never answers, so the text is still unsaved at the collapse.
      writes = new Promise(() => {});
      Array.from(document.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find((el) => el.textContent?.trim() === "Edit")!.click();
      await loadedApp();
      editorIn(1).dispatch({ changes: { from: 0, insert: "typed " } });
      await loadedApp();
      await doubleClick("gamma.md");
      expect(recents()).toEqual(["gamma.md", "beta.md"]);
      await pressKey("\\");
      expect(document.querySelectorAll("[data-pane-index]")).toHaveLength(1);
      // Fixed now, with the text of the other pane.
      expect(document.querySelector('[data-tab-id$="beta.md"] [data-preview]')).toBeNull();
      expect(recents()).toEqual(["gamma.md", "beta.md"]);
    }, APP_TIMEOUT);

    it("a rename and a move keep the place in the list, and the Trash takes the file out", async () => {
      await openApp();
      for (const name of ["alpha.md", "beta.md", "gamma.md"]) await doubleClick(name);
      item("beta.md").dispatchEvent(new Event("tree-rename"));
      await settleApp();
      const label = item("beta.md").querySelector<HTMLElement>(".tree-name")!;
      label.textContent = "renamed.md";
      label.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await loadedApp();
      expect(recents()).toEqual(["gamma.md", "renamed.md", "alpha.md"]);

      item("renamed.md").dispatchEvent(new Event("tree-cut"));
      await settleApp();
      item("sub").dispatchEvent(new Event("tree-paste"));
      await loadedApp();
      expect(recents()).toEqual(["gamma.md", "sub/renamed.md", "alpha.md"]);

      item("gamma.md").dispatchEvent(new Event("tree-trash"));
      await settleApp();
      await answerDialog("Move to Trash");
      expect(recents()).toEqual(["sub/renamed.md", "alpha.md"]);
    }, APP_TIMEOUT);
    const answerDialog = async (label: string) => {
      Array.from(dialog()!.querySelectorAll("button")).find((el) => el.textContent?.trim() === label)!.click();
      await loadedApp();
    };

    describe("the searches with nothing to look in (MRK-262)", () => {
      const NEEDS_FOLDER = "Open a folder to search its files.";
      const NEEDS_DOCUMENT = "Open a document to see its symbols.";
      const panel = () => document.querySelector<HTMLElement>('.quick-open-backdrop [role="dialog"]');
      const field = () => panel()?.querySelector<HTMLInputElement>(".quick-open-input") ?? null;
      const notice = () => panel()?.querySelector(".quick-open-empty span")?.textContent ?? null;
      const button = () => Array.from(panel()?.querySelectorAll("button") ?? []).find((el) => el.textContent?.trim() === "Open Folder");
      const searches: [string, string, KeyboardEventInit, string][] = [
        ["Ctrl+P", "p", {}, NEEDS_FOLDER],
        ["Ctrl+Shift+F", "f", { shiftKey: true }, NEEDS_FOLDER],
        ["Ctrl+Alt+O", "o", { altKey: true }, NEEDS_FOLDER],
        ["Ctrl+Shift+O", "o", { shiftKey: true }, NEEDS_DOCUMENT],
      ];

      it.each(searches)("%s says what is missing, and Escape gives the focus back", async (_keys, key, init, text) => {
        await mountApp({ answer });
        const before = document.querySelector<HTMLElement>(".empty-shortcuts-hint")!;
        before.focus();
        await pressKey(key, init);
        expect([notice(), document.activeElement === field(), field() !== null]).toEqual([text, true, true]);
        expect(button()).toBeDefined();
        await inPalette("Escape");
        expect(panel()).toBeNull();
        expect(document.activeElement).toBe(before);
      }, APP_TIMEOUT);

      it.each(searches.slice(0, 3))("%s stays while the folder opens, and then looks in it", async (_keys, key, init) => {
        await mountApp({ answer });
        await pressKey(key, init);
        field()!.value = "content";
        field()!.dispatchEvent(new InputEvent("input", { bubbles: true }));
        button()!.focus();
        button()!.click();
        await loadedApp();
        expect(calls("open_directory_dialog")).toHaveLength(1);
        expect(item("alpha.md")).not.toBeNull();
        expect([notice(), button(), document.activeElement === field(), field()?.value]).toEqual([null, undefined, true, "content"]);
      }, APP_TIMEOUT);

      it("Ctrl+P shows the files of the folder that its button opened", async () => {
        await mountApp({ answer });
        await pressKey("p");
        button()!.click();
        await loadedApp();
        expect(options()).toContain("alpha.md");
      }, APP_TIMEOUT);

      it("Ctrl+Shift+O closes when its button opens a folder", async () => {
        await mountApp({ answer });
        await pressKey("o", { shiftKey: true });
        button()!.click();
        await loadedApp();
        expect(item("alpha.md")).not.toBeNull();
        expect(panel()).toBeNull();
      }, APP_TIMEOUT);

      it("Ctrl+Shift+O with a folder and no document has the sentence alone, and with one lists its headings", async () => {
        await openApp();
        await pressKey("o", { shiftKey: true });
        expect([notice(), button()]).toEqual([NEEDS_DOCUMENT, undefined]);
        await inPalette("Escape");
        await click("alpha.md");
        await pressKey("o", { shiftKey: true });
        expect(notice()).toBeNull();
        expect(options()).toEqual(["# content"]);
      }, APP_TIMEOUT);

      it("the command palette opens the symbols of the workspace too", async () => {
        await mountApp({ answer });
        await pressKey("p", { shiftKey: true });
        await press(Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
          .find((el) => el.textContent?.includes("Go to Symbol in Workspace"))!, 0);
        await loadedApp();
        expect([notice(), button() !== undefined]).toEqual([NEEDS_FOLDER, true]);
      }, APP_TIMEOUT);
    });
  });

  // MRK-185: the lines of `app.tsx` that hand an open drawing to the file queue.
  // Every step is the user's gesture (tree, keyboard, dialog, window) or the
  // assistant's tool. The disk is in memory, and the test plays the drawing page.
  describe("an open drawing keeps its changes", () => {
    type Shapes = { id: string; type?: string; x?: number; y?: number; width?: number; height?: number }[];
    interface Guest extends HTMLElement {
      drawingData?: { elements: Shapes };
      save: (scene: { elements: Shapes }) => Promise<unknown>;
    }
    const DRAWING = `${workspace}/one.excalidraw`;
    const drawingId = `${workspace}::one.excalidraw`;
    const alphaId = `${workspace}::alpha.md`;
    const box = (id: string) => ({ id, type: "rectangle", x: 0, y: 0, width: 10, height: 10 });
    const content = (...ids: string[]) => JSON.stringify({ type: "excalidraw", elements: ids.map(box) });
    const change = (...ids: string[]) => ({ elements: ids.map(box) });
    let disk: Map<string, string>;
    /** Paths whose next writes the disk refuses, with how many. */
    let refusals: number;

    const onDisk = (path = DRAWING) => {
      const text = disk.get(path);
      return text === undefined ? null : (JSON.parse(text) as { elements: Shapes }).elements.map(({ id }) => id);
    };
    const names = () => [...disk.keys()].filter((path) => path.endsWith(".excalidraw"));
    const guest = (pane = 0) => document.querySelector(`[data-pane-index="${pane}"] z-frame`) as unknown as Guest;
    const paneTabs = (pane: number) => Array.from(
      document.querySelectorAll(`[data-pane-index="${pane}"] [data-tab-id]`), (el) => el.getAttribute("data-tab-id"));
    const treeItem = (name: string) => Array.from(document.querySelectorAll<HTMLElement>(".tree-name"))
      .find((el) => el.textContent === name)!.closest<HTMLElement>(".tree-item")!;
    /** Longer than the write delay and its retry. */
    const written = async () => {
      await vi.advanceTimersByTimeAsync(1_500);
      await settleApp();
    };

    function moveOnDisk(from: string, to: string) {
      if (!disk.has(from)) throw missing;
      disk.set(to, disk.get(from)!);
      disk.delete(from);
    }

    function diskAnswer(command: string, args: Record<string, unknown>): Promise<unknown> | undefined {
      const arg = args as Record<string, string>;
      const at = (path: string | undefined) => `${arg.root}/${path}`;
      const run = (action: () => unknown) => (async () => action())();
      switch (command) {
        case "read_dir": return run(() => {
          const inside = [...disk.keys()].map((path) => path.slice(arg.path!.length + 1));
          const entry = (path: string): FSEntry => ({ kind: "file", name: path.slice(path.lastIndexOf("/") + 1), path });
          return [
            { kind: "directory", name: "sub", path: "sub", children: inside.filter((path) => path.startsWith("sub/")).map(entry) },
            ...inside.filter((path) => !path.includes("/")).map(entry),
          ];
        });
        case "read_file": return disk.has(arg.path!) ? run(() => disk.get(arg.path!)) : undefined;
        case "read_file_relative": return run(() => {
          if (!disk.has(at(arg.relativePath))) throw missing;
          return disk.get(at(arg.relativePath));
        });
        case "write_file": return run(() => {
          if (arg.path!.endsWith(".excalidraw") && refusals > 0) { refusals -= 1; throw "locked"; }
          disk.set(arg.path!, arg.content!);
        });
        case "rename_file": return run(() => moveOnDisk(at(arg.oldRelative), at(arg.newRelative)));
        case "trash_path": return run(() => { disk.delete(at(arg.relative)); });
      }
      return undefined;
    }

    /** The app with `one.excalidraw` open in pane 0 (and in `alsoIn` 1). */
    async function mountDrawing(alsoIn?: 1) {
      const drawing = persistedTab(workspace, "one.excalidraw");
      const text = persistedTab(workspace, "alpha.md");
      setOpenRoots([{ id: workspace, path: workspace }]);
      setTabSession({ tabs: [drawing, text], activeTabId: drawing.id }, sessionKey);
      if (alsoIn) {
        localStorage.setItem(layoutKey, JSON.stringify({ paneCount: 2, activePaneIndex: 0 }));
        setTabSession({ tabs: [drawing, text], activeTabId: drawing.id }, "markdraw-tab-session-pane-1");
      }
      await mountApp({ answer: diskAnswer });
      await vi.advanceTimersByTimeAsync(20);
      await settleApp();
    }

    async function callTool(name: string, args: Record<string, unknown>) {
      const tool = (await mounted.config!.getAITools!()).find((candidate) => candidate.name === name)!;
      let result: Record<string, unknown> | undefined;
      void Promise.resolve(tool.execute(args)).then((value) => { result = value as Record<string, unknown>; });
      return {
        /** The answer, or undefined when it did not come within `ms`. */
        async within(ms: number) {
          for (let passed = 0; passed < ms && !result; passed += 50) {
            await vi.advanceTimersByTimeAsync(50);
            flush();
          }
          return result;
        },
      };
    }
    const spec = { nodes: [{ id: "a", lane: "left", title: "Generated" }], edges: [] };
    const generate = (mode: "append" | "replace-all") =>
      callTool("app__excalidraw_generate", { spec, path: "one.excalidraw", mode });
    /** The page of the canvas answers, as after the handshake. */
    const answerScene = () => Object.assign(guest(), { getScene: async () => ({ elements: guest().drawingData?.elements ?? [] }) });

    beforeEach(() => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      refusals = 0;
      disk = new Map([[DRAWING, content("one")], [`${workspace}/alpha.md`, "# content"]]);
    });

    // Whether a question is open is kept by its module, which the next test shares.
    afterEach(async () => {
      document.querySelector<HTMLElement>('[role="alertdialog"] button')?.click();
      await settleApp();
    });

    it("closing the window writes the last change before the process ends", async () => {
      const callbacks: ((event: unknown) => void)[] = [];
      await mountDrawing();
      const internals = (globalThis as unknown as { __TAURI_INTERNALS__: { transformCallback: unknown } }).__TAURI_INTERNALS__;
      internals.transformCallback = (callback: (event: unknown) => void) => callbacks.push(callback);
      // The app registers its listener while it mounts, so mount again to catch it.
      cleanup();
      invoke.mockClear();
      const { App } = await import("../../../../apps/desktop/src/app.tsx");
      render(() => createComponent(App, {}));
      await settleApp();
      await vi.advanceTimersByTimeAsync(20);
      await settleApp();
      const listener = calls("plugin:event|listen").find((args) => args.event === "tauri://close-requested")!;
      await guest().save(change("one", "last"));
      callbacks[(listener.handler as number) - 1]!({ event: "tauri://close-requested", id: 1, payload: null });
      await vi.advanceTimersByTimeAsync(300);
      expect(onDisk()).toEqual(["one", "last"]);
      const order = invoke.mock.calls.map(([command]) => command);
      expect(order.filter((command) => command === "plugin:process|exit")).toHaveLength(1);
      expect(order.lastIndexOf("write_file")).toBeLessThan(order.indexOf("plugin:process|exit"));
    }, APP_TIMEOUT);

    it("Save writes the change at once, also after the disk refused it", async () => {
      await mountDrawing();
      const save = async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true, cancelable: true }));
        await settleApp();
      };
      await guest().save(change("one", "drawn"));
      expect(onDisk()).toEqual(["one"]);
      await save();
      expect(onDisk()).toEqual(["one", "drawn"]);

      refusals = 2;
      await guest().save(change("one", "drawn", "again"));
      await written();
      expect(refusals).toBe(0);
      expect(onDisk()).toEqual(["one", "drawn"]);
      const alert = document.querySelector('[role="alertdialog"]')!;
      expect(alert.textContent).toContain("locked");
      Array.from(alert.querySelectorAll("button")).find((el) => el.textContent?.trim() === "OK")!.click();
      await settleApp();
      await save();
      expect(onDisk()).toEqual(["one", "drawn", "again"]);
    }, APP_TIMEOUT);

    describe("a drawing in a temporary tab (MRK-282)", () => {
      const recents = () => (JSON.parse(localStorage.getItem("markdraw-recent-files-v2") ?? "[]") as { path: string }[]).map(({ path }) => path);
      const isTemporary = () => document.querySelector(`[data-tab-id="${drawingId}"] [data-preview]`) !== null;
      const openTemporary = async () => {
        setOpenRoots([{ id: workspace, path: workspace }]);
        await mountApp({ answer: diskAnswer });
        treeItem("one.excalidraw").click();
        await loadedApp();
        expect([isTemporary(), guest() !== null]).toEqual([true, true]);
      };
      const moved = { elements: [{ ...box("one"), x: 40 }] };

      it.each([
        ["a new shape", change("one", "two")],
        ["a shape in another place", moved],
        ["a shape that is gone", change()],
      ])("the person makes %s: the tab stays and the file is recorded", async (_what, scene) => {
        await openTemporary();
        await guest().save(scene);
        await settleApp();
        expect([isTemporary(), recents()]).toEqual([false, ["one.excalidraw"]]);
        // At once another file: the drawing keeps its tab.
        treeItem("alpha.md").click();
        await loadedApp();
        expect(tabIds()).toEqual([drawingId, alphaId]);
        expect(recents()).toEqual(["one.excalidraw"]);
      }, APP_TIMEOUT);

      it("a file that is not a drawing is not a recent file", async () => {
        disk.set(DRAWING, "{ not a drawing");
        setOpenRoots([{ id: workspace, path: workspace }]);
        await mountApp({ answer: diskAnswer });
        treeItem("one.excalidraw").click();
        await loadedApp();
        expect(document.querySelector(".media-message")?.textContent).toContain("not");
        tabIn(0, drawingId).dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
        await loadedApp();
        expect([isTemporary(), recents()]).toEqual([false, []]);
        // Repaired, and shown again by its tab.
        treeItem("alpha.md").dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
        await loadedApp();
        disk.set(DRAWING, JSON.stringify({ type: "excalidraw", elements: [box("one")] }));
        tabIn(0, drawingId).click();
        await loadedApp();
        expect(recents()).toEqual(["alpha.md", "one.excalidraw"]);
      }, APP_TIMEOUT);

      it("the load, the theme and the view change nothing", async () => {
        await openTemporary();
        // What the canvas completes when it opens a file.
        const opened = { ...box("one"), index: "a0", version: 2, versionNonce: 7, updated: 1, strokeColor: "#1e1e1e", boundElements: [] };
        const save = guest().save as (scene: unknown) => Promise<unknown>;
        await save({ elements: [opened], appState: { viewBackgroundColor: "#ffffff" } });
        await save({ elements: [{ ...opened, version: 3 }], appState: { viewBackgroundColor: "#121212", scrollX: 90, zoom: { value: 2 } } });
        await settleApp();
        expect([isTemporary(), recents()]).toEqual([true, []]);
        await save({ elements: [{ ...opened, strokeColor: "#e03131" }] });
        await settleApp();
        expect([isTemporary(), recents()]).toEqual([false, ["one.excalidraw"]]);
      }, APP_TIMEOUT);

      it("the assistant writes, and the tab stays temporary until the person draws", async () => {
        await openTemporary();
        const drawn = change("one", "shape");
        answerScene();
        // As the page does: it reports the write before it answers, and once more after.
        Object.assign(guest(), { applyMermaid: async () => { await guest().save(drawn); return { ok: true, mode: "append", added: 1, removed: 0 }; } });
        const result = await (await callTool("app__excalidraw_write", { mermaid: "graph TD", path: "one.excalidraw" })).within(1_000);
        expect(result).toMatchObject({ ok: true });
        await guest().save(drawn);
        await written();
        expect([onDisk(), isTemporary(), recents()]).toEqual([["one", "shape"], true, []]);
        await guest().save(change("one", "shape", "mine"));
        await settleApp();
        expect([isTemporary(), recents()]).toEqual([false, ["one.excalidraw"]]);
      }, APP_TIMEOUT);

      it("text that the assistant changes fixes the tab and records nothing, until the person types", async () => {
        workerAnswers = true;
        onTestFinished(() => { workerAnswers = false; });
        setOpenRoots([{ id: workspace, path: workspace }]);
        await mountApp({ answer: diskAnswer });
        treeItem("alpha.md").click();
        await loadedApp();
        Array.from(document.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find((el) => el.textContent?.trim() === "Edit")!.click();
        await loadedApp();
        const text = editorIn(0).state.doc.toString();
        await (await callTool("app__propose_edit", { find: text, replace: `${text} and more` })).within(1_000);
        await settleApp();
        expect(editorIn(0).state.doc.toString()).toContain("and more");
        expect([document.querySelector("[data-preview]"), recents()]).toEqual([null, []]);
        editorIn(0).dispatch({ changes: { from: 0, insert: "mine " } });
        await settleApp();
        expect(recents()).toEqual(["alpha.md"]);
      }, APP_TIMEOUT);

      it("a drawing written again on the disk is not a change of the person", async () => {
        await openTemporary();
        answerScene();
        expect(await (await generate("replace-all")).within(3_000)).toMatchObject({ ok: true });
        await settleApp();
        const now = guest().drawingData!.elements;
        expect(now.length).toBeGreaterThan(1);
        await guest().save({ elements: now });
        await settleApp();
        expect([isTemporary(), recents()]).toEqual([true, []]);
      }, APP_TIMEOUT);

      it.each([
        ["app__excalidraw_write", { mermaid: "graph TD", path: "one.excalidraw" }],
        ["app__excalidraw_generate", { spec, path: "one.excalidraw", mode: "append" }],
      ])("%s opens the drawing in a tab of +, and records nothing", async (tool, args) => {
        setOpenRoots([{ id: workspace, path: workspace }]);
        await mountApp({ answer: diskAnswer });
        await pressKey("t");
        const call = await callTool(tool, args);
        await call.within(100);
        expect([activeTabId(), isTemporary()]).toEqual([drawingId, false]);
        expect(recents()).toEqual([]);
        answerScene();
        await call.within(20_000);
        await written();
        expect(recents()).toEqual([]);
        // The first change of the person, or a double click on the tab, asks for it.
        if (tool.endsWith("write")) tabIn(0, drawingId).dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
        else await guest().save({ elements: [...guest().drawingData!.elements, box("mine")] });
        await settleApp();
        expect(recents()).toEqual(["one.excalidraw"]);
      }, APP_TIMEOUT);
    });

    it("a rename in the tree takes the last change along and leaves one file", async () => {
      await mountDrawing();
      await guest().save(change("one", "last"));
      const item = treeItem("one.excalidraw");
      item.dispatchEvent(new Event("tree-rename"));
      await settleApp();
      const label = item.querySelector<HTMLElement>(".tree-name")!;
      label.textContent = "new.excalidraw";
      label.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await settleApp();
      await written();
      expect(calls("rename_file")).toHaveLength(1);
      expect([names(), onDisk(`${workspace}/new.excalidraw`)]).toEqual([[`${workspace}/new.excalidraw`], ["one", "last"]]);
    }, APP_TIMEOUT);

    it("a cut and paste in the tree takes the last change along and leaves one file", async () => {
      await mountDrawing();
      await guest().save(change("one", "last"));
      treeItem("one.excalidraw").dispatchEvent(new Event("tree-cut"));
      await settleApp();
      treeItem("sub").dispatchEvent(new Event("tree-paste"));
      await settleApp();
      await written();
      expect(calls("rename_file")).toHaveLength(1);
      expect([names(), onDisk(`${workspace}/sub/one.excalidraw`)]).toEqual([[`${workspace}/sub/one.excalidraw`], ["one", "last"]]);
    }, APP_TIMEOUT);

    it("a delete closes the drawing in both panes, keeps the other tabs, and the file does not come back", async () => {
      await mountDrawing(1);
      const pages = [guest(0), guest(1)].map((page) => page.save);
      await pages[0]!(change("one", "last"));
      treeItem("one.excalidraw").dispatchEvent(new Event("tree-trash"));
      await settleApp();
      Array.from(document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'))
        .find((el) => el.textContent?.trim() === "Move to Trash")!.click();
      await settleApp();
      expect(calls("trash_path")).toHaveLength(1);
      expect([paneTabs(0), paneTabs(1)]).toEqual([[alphaId], [alphaId]]);
      for (const save of pages) await save(change("ghost"));
      await written();
      expect(names()).toEqual([]);
    }, APP_TIMEOUT);

    it("the assistant adds below the change that was still on its way", async () => {
      await mountDrawing();
      answerScene();
      await guest().save(change("one", "last"));
      const result = await (await generate("append")).within(3_000);
      expect(result).toMatchObject({ ok: true });
      await written();
      expect(onDisk()!.slice(0, 2)).toEqual(["one", "last"]);
      expect(onDisk()!.length).toBeGreaterThan(2);
      expect(guest().drawingData!.elements.map(({ id }) => id)).toEqual(onDisk());
    }, APP_TIMEOUT);

    it.each([
      ["the disk takes it again", 2],
      ["the disk refuses it again", 4],
    ])("the assistant adds below a change the disk refused, when %s", async (_when, count) => {
      await mountDrawing();
      answerScene();
      refusals = count;
      await guest().save(change("one", "kept"));
      await written();
      expect(onDisk()).toEqual(["one"]);
      const result = await (await generate("append")).within(5_000);
      expect([result?.ok, refusals]).toEqual([true, 0]);
      const generated = onDisk()!;
      expect(generated.slice(0, 2)).toEqual(["one", "kept"]);
      expect(generated.length).toBeGreaterThan(2);
      expect(guest().drawingData!.elements.map(({ id }) => id)).toEqual(generated);
      // The old change is gone from memory: closing the tab does not write it.
      document.querySelector<HTMLElement>(`[data-tab-id="${drawingId}"] .tab-bar-item-close`)!.click();
      await settleApp();
      await written();
      expect(onDisk()).toEqual(generated);
    }, APP_TIMEOUT);

    it("a change the disk refused is still written on close after the assistant failed too", async () => {
      await mountDrawing();
      answerScene();
      refusals = 5;
      await guest().save(change("one", "kept"));
      await written();
      const result = await (await generate("append")).within(5_000);
      expect([result?.ok, refusals, onDisk()]).toEqual([false, 0, ["one"]]);
      document.querySelector<HTMLElement>(`[data-tab-id="${drawingId}"] .tab-bar-item-close`)!.click();
      await settleApp();
      await written();
      expect(onDisk()).toEqual(["one", "kept"]);
    }, APP_TIMEOUT);

    describe("the assistant generates into a drawing of the person (MRK-293)", () => {
      const picture = (id: string, bytes = "iVBORw0KGgo=") => ({ id, mimeType: "image/png", dataURL: `data:image/png;base64,${bytes}`, created: 1, lastRetrieved: 2 });
      const image = (id: string, fileId: string) => ({ ...box(id), type: "image", fileId, status: "saved", scale: [1, 1], fromAnotherApp: { note: id } });
      const APP_STATE = { viewBackgroundColor: "#fff9db", gridSize: 40, gridStep: 5, gridModeEnabled: true, theme: "dark", fromAnotherApp: [1, null] };
      const ROOT = { author: { name: "somebody" }, tags: ["x", null] };
      const FILES = { one: picture("one"), twice: picture("twice", "AAAA"), unused: picture("unused", "BBBB") };
      const SHAPES = [image("a", "one"), image("b", "twice"), image("c", "twice")];
      const drawing = (over: Record<string, unknown> = {}) =>
        ({ ...ROOT, type: "excalidraw", version: 2, source: "https://excalidraw.com", elements: SHAPES, appState: APP_STATE, files: FILES, ...over });
      type SavedDrawing = Record<string, unknown> & { elements: Shapes; files: Record<string, unknown> };
      const saved = () => JSON.parse(disk.get(DRAWING)!) as SavedDrawing;
      const generated = async (mode: "append" | "replace-all") => {
        expect(await (await generate(mode)).within(5_000)).toMatchObject({ ok: true });
        await written();
        return saved();
      };
      /** The file is the one of the person, with the new shapes below. */
      const expectAppended = (file: SavedDrawing, before: ReturnType<typeof drawing>) => {
        const { elements, ...rest } = file;
        const mine = before.elements as Shapes;
        // The text, not only the value: a picture is the same byte for byte.
        expect(JSON.stringify(elements.slice(0, mine.length))).toBe(JSON.stringify(mine));
        expect(JSON.stringify(rest.files)).toBe(JSON.stringify(before.files));
        expect(rest).toEqual({
          ...ROOT, type: "excalidraw", version: 2, source: "markdraw", appState: before.appState, files: before.files,
        });
        const added = elements.slice(mine.length);
        expect(added.map(({ type }) => type)).toContain("rectangle");
        const bottom = Math.max(...mine.map((shape) => shape.y! + shape.height!));
        for (const shape of added) expect(shape.y).toBeGreaterThan(bottom);
      };

      it.each<[string, Record<string, unknown>]>([
        ["a picture, one used twice and one that no shape uses", {}],
        ["a file of an older version", { version: 1, source: "https://www.excalidraw.com" }],
        ["no pictures", { elements: [box("a")], files: {} }],
        ["20 MB of pictures", { files: { ...FILES, one: picture("one", "QUJD".repeat(5 * 1024 * 1024)) } }],
      ])("append keeps every field of a closed drawing: %s", async (_what, over) => {
        const before = drawing(over);
        disk.set(DRAWING, JSON.stringify(before, null, 2));
        setOpenRoots([{ id: workspace, path: workspace }]);
        await mountApp({ answer: diskAnswer });
        const call = await generate("append");
        await call.within(100);
        answerScene();
        expect(await call.within(20_000)).toMatchObject({ ok: true });
        await written();
        expectAppended(saved(), before);
      }, APP_TIMEOUT);

      it("append keeps every field of the drawing on the screen, in both panes, twice in a row", async () => {
        disk.set(DRAWING, JSON.stringify(drawing()));
        await mountDrawing(1);
        for (const pane of [0, 1]) Object.assign(guest(pane), { getScene: async () => ({ elements: [] }) });
        const first = await generated("append");
        expectAppended(first, drawing());
        for (const pane of [0, 1]) expect(guest(pane).drawingData).toEqual({ elements: first.elements, appState: APP_STATE, files: FILES });
        expectAppended(await generated("append"), drawing({ elements: first.elements }));
      }, APP_TIMEOUT);

      it("append keeps the pictures of a change that was not saved", async () => {
        disk.set(DRAWING, JSON.stringify(drawing()));
        await mountDrawing();
        answerScene();
        const pasted = { ...FILES, pasted: picture("pasted", "CCCC") };
        const shapes = [...SHAPES, image("d", "pasted")];
        await guest().save({ elements: shapes, files: pasted, appState: { viewBackgroundColor: "#ffc9c9" } } as never);
        expect(saved().files).not.toHaveProperty("pasted");
        const file = await generated("append");
        expect(JSON.stringify(file.files)).toBe(JSON.stringify(pasted));
        expect(JSON.stringify(file.elements.slice(0, 4))).toBe(JSON.stringify(shapes));
        expect(file.elements.length).toBeGreaterThan(4);
        expect(file.appState).toMatchObject({ viewBackgroundColor: "#ffc9c9" });
      }, APP_TIMEOUT);

      it("append keeps what somebody else wrote in the file while it is on the screen", async () => {
        disk.set(DRAWING, JSON.stringify(drawing({ files: {} })));
        await mountDrawing();
        answerScene();
        const theirs = drawing({ elements: [image("theirs", "new")], files: { new: picture("new", "DDDD") }, appState: { gridSize: 10 } });
        disk.set(DRAWING, JSON.stringify(theirs));
        expectAppended(await generated("append"), theirs);
      }, APP_TIMEOUT);

      it("nothing is written when the change on the screen meets one of somebody else", async () => {
        disk.set(DRAWING, JSON.stringify(drawing()));
        await mountDrawing();
        answerScene();
        await guest().save({ elements: [box("mine")], files: FILES } as never);
        const theirs = JSON.stringify(drawing({ files: { new: picture("new") } }));
        disk.set(DRAWING, theirs);
        expect(await (await generate("append")).within(5_000)).toMatchObject({ ok: false });
        await written();
        expect(disk.get(DRAWING)).toBe(theirs);
        // The queue is shared with the next test: its change lands once the file is back.
        disk.set(DRAWING, JSON.stringify(drawing()));
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true, cancelable: true }));
        await written();
        expect(onDisk()).toEqual(["mine"]);
      }, APP_TIMEOUT);

      it("replace-all takes the shapes and their pictures away, and keeps the preferences and the unknown fields", async () => {
        disk.set(DRAWING, JSON.stringify(drawing()));
        await mountDrawing();
        answerScene();
        const { elements, ...rest } = await generated("replace-all");
        expect(rest).toEqual({ ...ROOT, type: "excalidraw", version: 2, source: "markdraw", appState: APP_STATE, files: {} });
        expect(elements.length).toBeGreaterThan(0);
        expect(elements.filter(({ id }) => ["a", "b", "c"].includes(id))).toEqual([]);
      }, APP_TIMEOUT);

      it.each([["a blank file", ""], ["a new file", undefined]])("%s starts with a white background and no grid", async (_what, text) => {
        if (text === undefined) disk.delete(DRAWING);
        else disk.set(DRAWING, text);
        setOpenRoots([{ id: workspace, path: workspace }]);
        await mountApp({
          answer: (command, args) => command === "create_file"
            ? (async () => { disk.set(`${args.root}/${args.relative}`, ""); })()
            : diskAnswer(command, args),
        });
        const call = await generate("append");
        await call.within(100);
        answerScene();
        expect(await call.within(20_000)).toMatchObject({ ok: true });
        const { elements, ...rest } = saved();
        expect(elements.length).toBeGreaterThan(0);
        expect(rest).toEqual({
          type: "excalidraw", version: 2, source: "markdraw", files: {}, appState: { gridSize: null, viewBackgroundColor: "#ffffff" },
        });
      }, APP_TIMEOUT);
    });

    it("the assistant hears at once why a file could not be opened", async () => {
      disk.set(DRAWING, "{ not a drawing");
      await mountDrawing();
      const call = await callTool("app__excalidraw_write", { mermaid: "graph TD", path: "one.excalidraw" });
      const result = await call.within(1_000);
      expect(result).toMatchObject({ ok: false });
      expect(result!.error).toContain("could not be opened as a drawing");
      expect(disk.get(DRAWING)).toBe("{ not a drawing");
    }, APP_TIMEOUT);
  });

  // MRK-160: every way out of the app asks about drafts and writes the last
  // change. The app is mounted as in a release (tray included); the test plays
  // the system: it calls the handlers the app registered with it.
  describe("leaving the app", () => {
    const NOTES = `${workspace}/alpha.md`;
    const OTHER = `${workspace}/beta.md`;
    const DRAWING = `${workspace}/one.excalidraw`;
    const box = (id: string) => ({ id, type: "rectangle", x: 0, y: 0, width: 10, height: 10 });
    const QUESTION = "Unsaved drafts";
    const FILES = "Unsaved changes";
    const filesText = (list: string) =>
      `These files have changes that were not saved and will be lost if you quit: ${list}. Quit anyway?`;
    type Way = "close button" | "tray" | "menu";
    const ways: Way[] = ["close button", "tray", "menu"];

    let disk: Map<string, string>;
    /** What the system was asked, in order; reads are left out. */
    let log: string[];
    let callbacks: ((message: unknown) => void)[];
    let messages: Map<number, number>;
    let items: { id?: string; text?: string; accelerator?: string; item?: unknown; handler: number }[];
    let windowVisible: boolean;
    /** The server has a newer version. */
    let offered: boolean;
    /** Holds a command until the test lets it go. */
    let held: Map<string, Promise<unknown>>;
    let download: PromiseWithResolvers<number>;
    let install: PromiseWithResolvers<void>;

    beforeEach(() => {
      workerAnswers = true;
      vi.stubEnv("DEV", false);
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(console, "warn").mockImplementation(() => {});
      localStorage.setItem("markdraw-window-close-behavior", "quit");
      disk = new Map([
        [NOTES, "alpha"], [OTHER, "beta"],
        [DRAWING, JSON.stringify({ type: "excalidraw", elements: [box("one")] })],
      ]);
      log = [];
      callbacks = [];
      messages = new Map();
      items = [];
      windowVisible = true;
      offered = false;
      held = new Map();
      download = Promise.withResolvers();
      install = Promise.withResolvers();
    });
    afterEach(async () => {
      // The question and the update live in modules the next test shares.
      held.clear();
      download.resolve(91);
      install.resolve();
      await vi.advanceTimersByTimeAsync(3_000);
      await settleApp();
      for (const title of [QUESTION, FILES]) if (dialogs(title).length > 0) await press(title, "Cancel");
      // The queue of the drawings is one for all the tests of this file.
      for (const { path } of drawingFiles.unsavedChanges()) drawingFiles.replaced(path);
      _devSetDownloadProgress(null);
      _devSetPendingUpdate(null);
      workerAnswers = false;
      vi.unstubAllEnvs();
      delete (window as unknown as { __markdraw_updating?: boolean }).__markdraw_updating;
    });

    function answerSystem(command: string, args: Record<string, unknown>): Promise<unknown> | undefined {
      const arg = args as Record<string, any>;
      const run = async (action: () => unknown) => { await held.get(command); return action(); };
      switch (command) {
        case "read_dir":
          return run(() => [...disk.keys()].map((path) => path.slice(workspace.length + 1))
            .map((path) => ({ kind: "file", name: path, path })));
        case "read_file": return run(() => {
          if (!disk.has(arg.path)) throw "No such file or directory (os error 2)";
          return disk.get(arg.path);
        });
        case "trash_path": return run(() => { disk.delete(`${arg.root}/${arg.relative}`); });
        case "rename_file": return run(() => {
          const from = `${arg.root}/${arg.oldRelative}`;
          disk.set(`${arg.root}/${arg.newRelative}`, disk.get(from)!);
          disk.delete(from);
        });
        case "write_file":
          return run(async () => {
            await held.get(`write ${arg.path}`);
            disk.set(arg.path, arg.content);
            log.push(`write ${arg.path}`);
          });
        case "plugin:menu|new":
          items.push({ ...arg.options, handler: arg.handler.id });
          return run(() => [items.length, arg.options?.id ?? `item-${items.length}`]);
        case "plugin:image|new":
        case "plugin:image|from_bytes": return run(() => 1);
        case "plugin:tray|new": return run(() => [1, "markdraw-tray"]);
        case "plugin:path|resolve_directory": return run(() => "/run");
        case "window_capabilities": return run(() => ({ minimize: true, maximize: true }));
        case "plugin:window|is_visible": return run(() => windowVisible);
        case "show_main_window": return run(() => { windowVisible = true; log.push("show"); });
        case "plugin:window|set_focus": return run(() => { log.push("focus"); });
        case "plugin:window|destroy": return run(() => { log.push("destroy"); });
        case "plugin:process|exit": return run(() => { log.push(`exit ${arg.code}`); });
        case "plugin:process|restart": return run(() => { log.push("restart"); });
        case "plugin:updater|check":
          return run(() => offered && ({ rid: 90, version: "9.9.9", currentVersion: "1.0.0", body: "" }));
        case "plugin:updater|download":
          log.push("download");
          return download.promise;
        case "plugin:updater|install":
          log.push("install");
          return install.promise;
        case "plugin:updater|download_and_install":
          log.push("download", "install");
          return download.promise;
      }
      return undefined;
    }

    /** The tray and the menu load their modules in real time, which a busy
     *  computer stretches. */
    async function systemReady() {
      await vi.waitFor(() => {
        expect(items.some((item) => item.id === "tray-quit")).toBe(true);
        expect(items.some((item) => item.id === "quit")).toBe(true);
      }, { timeout: APP_TIMEOUT });
      await settleApp();
      log.length = 0;
    }

    /** Two panes: alpha.md on the left, `right` on the right, left active. */
    async function mount(right = "beta.md") {
      const [left, other] = [persistedTab(workspace, "alpha.md"), persistedTab(workspace, right)];
      localStorage.setItem(layoutKey, JSON.stringify({ paneCount: 2, activePaneIndex: 0 }));
      setOpenRoots([{ id: workspace, path: workspace }]);
      setTabSession({ tabs: [left], activeTabId: left.id }, sessionKey);
      setTabSession({ tabs: [other], activeTabId: other.id }, "markdraw-tab-session-pane-1");
      await mountApp({
        answer: answerSystem,
        transformCallback: (callback) => callbacks.push(callback),
      });
      await vi.advanceTimersByTimeAsync(20);
      await settleApp();
      await systemReady();
    }

    /** The system calls a menu item: `text` for the app menu, an id for the tray. */
    async function pick(match: (item: (typeof items)[number]) => boolean) {
      const item = items.find(match);
      expect(item, "the app registered the item").toBeDefined();
      const index = messages.get(item!.handler) ?? 0;
      messages.set(item!.handler, index + 1);
      callbacks[item!.handler - 1]!({ index, message: item!.id });
      await settleApp();
    }

    async function leave(way: Way) {
      if (way === "tray") return pick((item) => item.id === "tray-quit");
      if (way === "menu") return pick((item) => /quit|exit/i.test(item.text ?? "") && item.id !== "tray-quit");
      const listener = calls("plugin:event|listen").findLast((args) => args.event === "tauri://close-requested")!;
      callbacks[(listener.handler as number) - 1]!({ event: "tauri://close-requested", id: 1, payload: null });
      await settleApp();
    }

    const editorOf = (pane: number) =>
      EditorView.findFromDOM(document.querySelector<HTMLElement>(`[data-pane-index="${pane}"] .cm-editor`)!)!;
    function type(pane: number, text: string) {
      editorOf(pane).dispatch({ changes: { from: 0, insert: text } });
      flush();
    }
    async function focusPane(index: number) {
      document.querySelector<HTMLElement>(`[data-pane-index="${index}"]`)!
        .dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
      await settleApp();
    }

    async function openTreeFile(pane: number, name: string) {
      await focusPane(pane);
      Array.from(document.querySelectorAll<HTMLElement>(".tree-name")).find((el) => el.textContent === name)!.click();
      await vi.advanceTimersByTimeAsync(300);
      await settleApp();
    }
    async function showTab(pane: number, path: string) {
      document.querySelector<HTMLElement>(
        `[data-pane-index="${pane}"] [data-tab-id="${persistedTab(workspace, path).id}"] .tab-bar-item`)!.click();
      await settleApp();
    }

    /** The system tells the app that `path` changed on the disk. */
    async function treeEvent(path: string) {
      const listener = calls("plugin:event|listen").findLast((args) => args.event === "fs-tree-change")!;
      callbacks[(listener.handler as number) - 1]!({ event: "fs-tree-change", id: 1, payload: { paths: [path] } });
      await vi.advanceTimersByTimeAsync(500);
      await settleApp();
    }

    /** Opens a draft in the active pane through the palette, with `text`. */
    async function openDraft(pane: number, text: string, kind = /new scratch.*markdown/i) {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "p", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
      await settleApp();
      const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
        .find((el) => kind.test(el.textContent ?? ""))!;
      option.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
      await settleApp();
      if (text) type(pane, text);
    }

    const dialogs = (title: string) => Array.from(document.querySelectorAll<HTMLElement>('[role="alertdialog"]'))
      .filter((el) => el.textContent?.includes(title));
    async function press(title: string, label: string) {
      const button = Array.from(dialogs(title)[0]!.querySelectorAll("button")).find((el) => el.textContent?.trim() === label);
      expect(button, `"${title}" has a "${label}" button`).toBeDefined();
      button!.click();
      await settleApp();
    }

    describe.each(ways)("by the %s", (way) => {
      it("asks about a draft: Cancelar keeps the app, Sair ends it once", async () => {
        await mount();
        await openDraft(0, "only in memory");
        await leave(way);
        expect(dialogs(QUESTION)).toHaveLength(1);
        expect(dialogs(QUESTION)[0]!.textContent).toContain("You have unsaved drafts that will be lost if you quit. Quit anyway?");
        expect(log).not.toContain("exit 0");

        await press(QUESTION, "Cancel");
        await vi.advanceTimersByTimeAsync(3_000);
        expect(dialogs(QUESTION)).toHaveLength(0);
        expect(log.filter((step) => /exit|destroy/.test(step))).toEqual([]);
        expect(editorOf(0).state.doc.toString()).toBe("only in memory");

        await leave(way);
        await press(QUESTION, "Quit");
        await vi.advanceTimersByTimeAsync(3_000);
        expect(log.filter((step) => /exit|destroy/.test(step))).toEqual(["exit 0"]);
      }, APP_TIMEOUT);

      it("asks nothing and leaves the window alone without a draft with content", async () => {
        await mount();
        await openDraft(0, "");
        windowVisible = false;
        log.length = 0;
        await leave(way);
        await vi.advanceTimersByTimeAsync(3_000);
        expect(dialogs(QUESTION)).toHaveLength(0);
        expect(log).toEqual(["exit 0"]);
        expect(windowVisible).toBe(false);
      }, APP_TIMEOUT);

      it("shows and focuses a hidden window before it asks, and Cancelar leaves it shown", async () => {
        await mount();
        await openDraft(0, "only in memory");
        windowVisible = false;
        log.length = 0;
        const showing = Promise.withResolvers<void>();
        held.set("show_main_window", showing.promise);
        await leave(way);
        expect(dialogs(QUESTION)).toHaveLength(0);
        showing.resolve();
        await settleApp();
        expect(log).toEqual(["show", "focus"]);
        expect(dialogs(QUESTION)).toHaveLength(1);
        await press(QUESTION, "Cancel");
        await vi.advanceTimersByTimeAsync(3_000);
        expect(log).toEqual(["show", "focus"]);
        expect(windowVisible).toBe(true);
      }, APP_TIMEOUT);

      it("does not open a second question nor quit while the first is open", async () => {
        await mount();
        await openDraft(0, "only in memory");
        await leave("tray");
        await leave(way);
        await vi.advanceTimersByTimeAsync(3_000);
        expect(dialogs(QUESTION)).toHaveLength(1);
        expect(log.filter((step) => /exit|destroy/.test(step))).toEqual([]);
        // The open question is still the one that answers.
        await press(QUESTION, "Quit");
        await vi.advanceTimersByTimeAsync(3_000);
        expect(log.filter((step) => /exit|destroy/.test(step))).toEqual(["exit 0"]);
      }, APP_TIMEOUT);

      it("writes the text typed just before, in the active pane and in the one left a moment ago", async () => {
        await mount();
        type(0, "left ");
        await focusPane(1);
        type(1, "right ");
        await vi.advanceTimersByTimeAsync(200);
        expect(log).not.toContain(`write ${NOTES}`);
        await leave(way);
        await vi.advanceTimersByTimeAsync(300);
        expect([disk.get(NOTES), disk.get(OTHER)]).toEqual(["left alpha", "right beta"]);
        expect(log.at(-1)).toBe("exit 0");
        expect(log.filter((step) => step === "exit 0")).toHaveLength(1);
      }, APP_TIMEOUT);

      it("writes the last change of an open drawing", async () => {
        await mount("one.excalidraw");
        const guest = document.querySelector('[data-pane-index="1"] z-frame') as unknown as { save: (scene: unknown) => Promise<unknown> };
        await guest.save({ elements: [box("one"), box("last")] });
        await leave(way);
        await vi.advanceTimersByTimeAsync(300);
        expect(log).toEqual([`write ${DRAWING}`, "exit 0"]);
        expect(JSON.parse(disk.get(DRAWING)!).elements.map(({ id }: { id: string }) => id)).toEqual(["one", "last"]);
      }, APP_TIMEOUT);

      it("asks after two seconds about a write that hangs, and Sair ends the app without another write", async () => {
        await mount();
        type(0, "stuck ");
        held.set("write_file", new Promise(() => {}));
        await leave(way);
        await vi.advanceTimersByTimeAsync(1_900);
        expect([dialogs(FILES).length, log]).toEqual([0, []]);
        await vi.advanceTimersByTimeAsync(150);
        await settleApp();
        expect(dialogs(FILES)[0]!.textContent).toContain(filesText("alpha.md"));
        expect(log).toEqual(["show", "focus"]);
        await press(FILES, "Quit");
        await vi.advanceTimersByTimeAsync(100);
        expect(log).toEqual(["show", "focus", "exit 0"]);
        expect(calls("write_file")).toHaveLength(1);
      }, APP_TIMEOUT);

      it("asks about a write that failed: Cancelar keeps the text, and the next Quit writes it", async () => {
        await mount();
        type(0, "refused ");
        const refused = Promise.reject(new Error("locked"));
        refused.catch(() => {});
        held.set("write_file", refused);
        await leave(way);
        expect(dialogs(FILES)[0]!.textContent).toContain(filesText("alpha.md"));
        await press(FILES, "Cancel");
        await vi.advanceTimersByTimeAsync(3_000);
        expect(log).toEqual(["show", "focus"]);
        expect([disk.get(NOTES), editorOf(0).state.doc.toString()]).toEqual(["alpha", "refused alpha"]);
        held.delete("write_file");
        await leave(way);
        expect(log).toEqual(["show", "focus", `write ${NOTES}`, "exit 0"]);
        expect(disk.get(NOTES)).toBe("refused alpha");
      }, APP_TIMEOUT);

      it("frees the next Quit after an exit that failed", async () => {
        await mount();
        const refused = Promise.reject(new Error("no exit"));
        refused.catch(() => {});
        held.set("plugin:process|exit", refused);
        await leave(way);
        expect(calls("plugin:process|exit")).toHaveLength(1);
        expect(log).toEqual([]);
        held.delete("plugin:process|exit");
        await leave(way);
        expect(log).toEqual(["exit 0"]);
      }, APP_TIMEOUT);
    });

    // The text is saved a second after the last key, wherever the person is then
    // (MRK-250). The disk may move on before that.
    describe("with text typed over an older version of the file", () => {
      const NEWER = "newer, from another program";
      const leaves: Record<string, () => Promise<void>> = {
        "in the active document": async () => {},
        "in the pane that was left": () => focusPane(1),
        "in the tab that was left": () => openDraft(0, ""),
      };
      const changes: Record<string, () => Promise<void>> = {
        "changed by another program": async () => { disk.set(NOTES, NEWER); await treeEvent(NOTES); },
        "changed with nobody told": async () => { disk.set(NOTES, NEWER); },
        "deleted by another program": async () => { disk.delete(NOTES); await treeEvent(NOTES); },
        "unreadable": async () => {
          const refused = Promise.reject("Permission denied (os error 13)");
          refused.catch(() => {});
          held.set("read_file", refused);
        },
      };
      const cases = Object.keys(leaves).flatMap((left) => Object.keys(changes).map((change) => ({ left, change })));

      it.each(cases)("$left, file $change: asks, writes nothing, and Cancelar keeps the text", async ({ left, change }) => {
        await mount();
        type(0, "old ");
        await leaves[left]!();
        await vi.advanceTimersByTimeAsync(100);
        expect(disk.get(NOTES)).toBe("alpha");
        await changes[change]!();
        const before = disk.get(NOTES);
        log.length = 0;
        await leave("tray");
        expect(dialogs(FILES)).toHaveLength(1);
        expect(dialogs(FILES)[0]!.textContent).toContain(filesText("alpha.md"));
        await press(FILES, "Cancel");
        await vi.advanceTimersByTimeAsync(500);
        expect(log).toEqual(["show", "focus"]);
        await vi.advanceTimersByTimeAsync(2_500);
        // The person stays, and the text gets its second again: a file that
        // another program deleted is made again, as by any save.
        if (change === "deleted by another program") {
          expect([log, disk.get(NOTES)]).toEqual([["show", "focus", `write ${NOTES}`], "old alpha"]);
          return;
        }
        expect(log).toEqual(["show", "focus"]);
        expect([disk.has(NOTES), disk.get(NOTES)]).toEqual([before !== undefined, before]);
        if (left === "in the tab that was left") {
          document.querySelector<HTMLElement>(`[data-pane-index="0"] [data-tab-id="${persistedTab(workspace, "alpha.md").id}"] .tab-bar-item`)!.click();
          await settleApp();
        }
        expect(editorOf(0).state.doc.toString()).toBe("old alpha");

        await leave("tray");
        await press(FILES, "Quit");
        await vi.advanceTimersByTimeAsync(3_000);
        expect(log).toEqual(["show", "focus", "show", "focus", "exit 0"]);
        expect([disk.has(NOTES), disk.get(NOTES)]).toEqual([before !== undefined, before]);
      }, APP_TIMEOUT);

      it.each(cases)("$left, file $change: an update asks before the download and writes nothing", async ({ left, change }) => {
        await mount();
        type(0, "old ");
        await leaves[left]!();
        await changes[change]!();
        const before = disk.get(NOTES);
        offered = true;
        await pick((item) => item.id === "check-updates");
        await press("Update available", "Install and restart");
        expect(dialogs(FILES)[0]!.textContent).toContain(filesText("alpha.md"));
        expect(log.filter((step) => /download|write/.test(step))).toEqual([]);
        await press(FILES, "Quit");
        download.resolve(91);
        install.resolve();
        await settleApp();
        await vi.advanceTimersByTimeAsync(3_000);
        expect(log.filter((step) => /download|write|install|restart/.test(step))).toEqual(["download", "install", "restart"]);
        expect(disk.get(NOTES)).toBe(before);
      }, APP_TIMEOUT);

      it("does not create a folder that is gone again", async () => {
        disk.set(`${workspace}/sub/note.md`, "note");
        await mount("sub/note.md");
        type(1, "old ");
        disk.delete(`${workspace}/sub/note.md`);
        await leave("tray");
        expect(dialogs(FILES)[0]!.textContent).toContain(filesText("sub/note.md"));
        await press(FILES, "Quit");
        await vi.advanceTimersByTimeAsync(3_000);
        expect(log.at(-1)).toBe("exit 0");
        expect(calls("write_file")).toEqual([]);
      }, APP_TIMEOUT);

      it("does not create a file again that was moved to the trash in the app's own tree", async () => {
        await mount();
        type(0, "old ");
        await focusPane(1);
        const row = Array.from(document.querySelectorAll<HTMLElement>(".tree-name"))
          .find((el) => el.textContent === "alpha.md")!.closest<HTMLElement>(".tree-item")!;
        row.dispatchEvent(new Event("tree-trash"));
        await settleApp();
        await press("alpha.md", "Move to Trash");
        await vi.advanceTimersByTimeAsync(1_000);
        expect(disk.has(NOTES)).toBe(false);
        await leave("tray");
        expect(dialogs(FILES)[0]!.textContent).toContain(filesText("alpha.md"));
        await press(FILES, "Quit");
        await vi.advanceTimersByTimeAsync(3_000);
        expect(log.at(-1)).toBe("exit 0");
        expect(disk.has(NOTES)).toBe(false);
      }, APP_TIMEOUT);

      it.each([["Discard", []], ["Cancel", ["typed alpha"]]] as const)(
        "the tab closes and the question stays open longer than the autosave: %s",
        async (answer, texts) => {
          await mount();
          type(0, "typed ");
          document.querySelector<HTMLElement>('[data-pane-index="0"] .tab-bar-item-active .tab-bar-item-close')!.click();
          await settleApp();
          await vi.advanceTimersByTimeAsync(3_000);
          expect(dialogs("alpha.md")).toHaveLength(1);
          expect(calls("write_file")).toEqual([]);
          await press("alpha.md", answer);
          await vi.advanceTimersByTimeAsync(3_000);
          expect(calls("write_file").map(({ content }) => content)).toEqual(texts);
        }, APP_TIMEOUT);

      it.each([["with text that is not saved", "typed ", true], ["with nothing unsaved", "", false]])(
        "the file of the active document goes to the Trash %s",
        async (_what, text, stays) => {
          await mount();
          if (text) type(0, text);
          const row = Array.from(document.querySelectorAll<HTMLElement>(".tree-name"))
            .find((el) => el.textContent === "alpha.md")!.closest<HTMLElement>(".tree-item")!;
          row.dispatchEvent(new Event("tree-trash"));
          await settleApp();
          await press("alpha.md", "Move to Trash");
          await treeEvent(NOTES);
          await vi.advanceTimersByTimeAsync(3_000);
          await settleApp();
          expect([disk.has(NOTES), calls("write_file")]).toEqual([false, []]);
          expect(tabIds().includes(persistedTab(workspace, "alpha.md").id)).toBe(stays);
          const notice = document.querySelector<HTMLElement>('[data-pane-index="0"] [data-slot="pane-notice"]');
          expect(notice?.querySelector("p")!.textContent ?? null).toBe(
            stays ? "“alpha.md” was moved to the Trash. What you type is not being saved." : null);
          if (!stays) return;
          expect(editorOf(0).state.doc.toString()).toBe("typed alpha");
          Array.from(notice!.querySelectorAll("button")).find((el) => el.textContent === "Save it again")!.click();
          await settleApp();
          expect(disk.get(NOTES)).toBe("typed alpha");
          expect(document.querySelector('[data-pane-index="0"] [data-slot="pane-notice"]')).toBeNull();
        }, APP_TIMEOUT);

      // No screen turns auto-refresh off yet: the state does.
      it("asks with auto-refresh off too", async () => {
        const { state, paneManager, loader, folder } = fixture();
        const pane = paneManager.activePane();
        openDocument(pane, alpha, "alpha");
        pane.setEditorContent("old alpha");
        state.setAutoRefresh(false);
        flush();
        invoke.mockImplementation(async (command) => (command === "read_file" ? NEWER : undefined));
        await loader.handleWatcherChange([NOTES], "recursive");
        const ask = vi.fn(async (_losses: Losses) => true);
        const exit = vi.fn(async () => {});
        const { quit } = createQuit({
          panes: () => state.paneManager.panes(), activePane: () => paneManager.activePane(),
          scratchHasContent: () => false, rootPathOf: (rootId) => rootId, rootNameOf: (rootId) => rootId, disk: folder.documentDisk,
          ask, isDialogOpen: () => false, showWindow: async () => {}, isInstalling: () => false, exit,
        });
        await quit();
        expect(ask.mock.calls.map(([{ files }]) => files.map(({ content }) => content))).toEqual([["old alpha"]]);
        expect(calls("write_file")).toEqual([]);
        expect(exit).toHaveBeenCalledTimes(1);
      }, APP_TIMEOUT);

      it("does not replace the text that the other pane saved later", async () => {
        await mount("alpha.md");
        for (const index of [1, 0]) {
          await focusPane(index);
          await pick((item) => item.id === "mode-split");
        }
        type(0, "old ");
        await focusPane(1);
        type(1, "new ");
        await vi.advanceTimersByTimeAsync(5_000);
        expect(disk.get(NOTES)).toBe("new alpha");
        log.length = 0;
        await leave("tray");
        expect(dialogs(FILES)[0]!.textContent).toContain(filesText("alpha.md"));
        await press(FILES, "Quit");
        await vi.advanceTimersByTimeAsync(3_000);
        expect(log).toEqual(["show", "focus", "exit 0"]);
        expect(disk.get(NOTES)).toBe("new alpha");
      }, APP_TIMEOUT);

      it.each([
        ["answered late", 5_000],
        ["answered before the autosave is due", 100],
      ])("the autosave does not write over the newer file behind the question, %s", async (_when, wait) => {
        await mount();
        await pick((item) => item.id === "mode-split");
        await vi.advanceTimersByTimeAsync(1_500);
        type(0, "old ");
        disk.set(NOTES, NEWER);
        await leave("tray");
        expect(dialogs(FILES)).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(wait);
        expect(disk.get(NOTES)).toBe(NEWER);
        await press(FILES, "Cancel");
        await vi.advanceTimersByTimeAsync(5_000);
        expect(calls("write_file")).toEqual([]);
        expect(editorOf(0).state.doc.toString()).toBe("old alpha");
        // The next key does not replace the newer file either: the notice asks (MRK-198).
        type(0, "more ");
        await vi.advanceTimersByTimeAsync(1_500);
        expect(calls("write_file")).toEqual([]);
        expect(disk.get(NOTES)).toBe(NEWER);
        const keep = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-slot="pane-notice"] button'))
          .find((button) => button.textContent === "Keep my text")!;
        keep.click();
        await vi.advanceTimersByTimeAsync(100);
        expect(calls("write_file").map(({ content }) => content)).toEqual(["more old alpha"]);
      }, APP_TIMEOUT);

      it("the autosave does not write while the exit still reads the file", async () => {
        await mount();
        await pick((item) => item.id === "mode-split");
        await vi.advanceTimersByTimeAsync(1_500);
        type(0, "old ");
        disk.set(NOTES, NEWER);
        held.set("read_file", new Promise(() => {}));
        await leave("tray");
        await vi.advanceTimersByTimeAsync(1_500);
        expect(calls("write_file")).toEqual([]);
        await vi.advanceTimersByTimeAsync(600);
        await settleApp();
        expect(dialogs(FILES)).toHaveLength(1);
      }, APP_TIMEOUT);

      it("asks nothing when the disk already has the same text", async () => {
        await mount();
        type(0, "same ");
        disk.set(NOTES, "same alpha");
        await leave("tray");
        expect(log).toEqual(["exit 0"]);
      }, APP_TIMEOUT);
    });

    describe("the look for an update at the start", () => {
      const checks = () => calls("plugin:updater|check").length;

      it.each([[true, 0], [false, 1]])("development or test build %s: %s look, and the command looks", async (dev, looks) => {
        vi.stubEnv("DEV", dev);
        // Not `mount`: a development build has no icon in the tray to wait for.
        await mountApp({ answer: answerSystem });
        await vi.advanceTimersByTimeAsync(10_000);
        await settleApp();
        expect(checks()).toBe(looks);
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "p", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
        await settleApp();
        Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find((el) => /check for updates/i.test(el.textContent ?? ""))!
          .dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
        await settleApp();
        expect(checks()).toBe(looks + 1);
      }, APP_TIMEOUT);
    });

    it("compares line endings and a BOM as they are in the file", async () => {
      disk.set(NOTES, "\uFEFFalpha\r\nline\r\n");
      disk.set(OTHER, "beta\r\nline\r\n");
      await mount();
      type(0, "typed ");
      await leave("tray");
      expect(dialogs(FILES)).toHaveLength(0);
      // beta.md was only opened: it is not written.
      expect(log).toEqual([`write ${NOTES}`, "exit 0"]);
      expect(disk.get(NOTES)).toContain("typed ");
    }, APP_TIMEOUT);

    it("names the drafts and every file in one question", async () => {
      await mount();
      type(0, "one ");
      type(1, "two ");
      await focusPane(0);
      await openDraft(0, "only in memory");
      disk.set(NOTES, "newer one");
      disk.set(OTHER, "newer two");
      await leave("tray");
      expect(document.querySelectorAll('[role="alertdialog"]')).toHaveLength(1);
      expect(dialogs(FILES)[0]!.textContent).toContain(
        "You have unsaved drafts, and these files have changes that were not saved: alpha.md, beta.md. All of this will be lost if you quit. Quit anyway?");
      await press(FILES, "Quit");
      await vi.advanceTimersByTimeAsync(3_000);
      expect(log).toEqual(["show", "focus", "exit 0"]);
    }, APP_TIMEOUT);

    it("writes the safe file before it asks about the other one", async () => {
      await mount();
      type(0, "one ");
      type(1, "two ");
      disk.set(NOTES, "newer one");
      await leave("tray");
      expect(log).toEqual([`write ${OTHER}`, "show", "focus"]);
      expect(dialogs(FILES)[0]!.textContent).toContain(filesText("alpha.md"));
    }, APP_TIMEOUT);

    it("asks after two seconds about a read that hangs, and never writes when it ends late", async () => {
      await mount();
      type(0, "typed ");
      const reading = Promise.withResolvers<void>();
      held.set("read_file", reading.promise);
      await leave("tray");
      await vi.advanceTimersByTimeAsync(1_900);
      expect(dialogs(FILES)).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(150);
      await settleApp();
      expect(dialogs(FILES)[0]!.textContent).toContain(filesText("alpha.md"));
      await press(FILES, "Cancel");
      reading.resolve();
      await vi.advanceTimersByTimeAsync(800);
      expect(disk.get(NOTES)).toBe("alpha");
      expect(log).toEqual(["show", "focus"]);
      // The person stays: the autosave writes it, in its own time.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(log).toEqual(["show", "focus", `write ${NOTES}`]);
    }, APP_TIMEOUT);

    it("writes what the person types during a write, and quits once for two Quits", async () => {
      await mount();
      type(0, "first ");
      const write = Promise.withResolvers<void>();
      held.set("write_file", write.promise);
      await leave("tray");
      type(0, "second ");
      type(1, "other ");
      await leave("menu");
      write.resolve();
      await settleApp();
      await vi.advanceTimersByTimeAsync(300);
      expect(log).toEqual([`write ${NOTES}`, `write ${NOTES}`, `write ${OTHER}`, "exit 0"]);
      expect([disk.get(NOTES), disk.get(OTHER)]).toEqual(["second first alpha", "other beta"]);
    }, APP_TIMEOUT);

    it("does not start a second write beside one that still hangs from an earlier Quit", async () => {
      await mount();
      type(0, "first ");
      const write = Promise.withResolvers<void>();
      held.set("write_file", write.promise);
      await leave("tray");
      await vi.advanceTimersByTimeAsync(2_050);
      await settleApp();
      await press(FILES, "Cancel");
      type(0, "second ");
      await leave("tray");
      await vi.advanceTimersByTimeAsync(500);
      expect(calls("write_file")).toHaveLength(1);
      write.resolve();
      await settleApp();
      await vi.advanceTimersByTimeAsync(300);
      expect(calls("write_file").map(({ content }) => content)).toEqual(["first alpha", "second first alpha"]);
      expect(disk.get(NOTES)).toBe("second first alpha");
      expect(log.at(-1)).toBe("exit 0");
    }, APP_TIMEOUT);

    it("writes text that changed while the question was open, without another question", async () => {
      await mount();
      await openDraft(0, "only in memory");
      await leave("tray");
      type(1, "meanwhile ");
      await press(QUESTION, "Quit");
      await vi.advanceTimersByTimeAsync(3_000);
      expect(log).toEqual(["show", "focus", `write ${OTHER}`, "exit 0"]);
      expect(disk.get(OTHER)).toBe("meanwhile beta");
    }, APP_TIMEOUT);

    it("asks again about a draft that changed while the question was open", async () => {
      await mount();
      await openDraft(0, "only in memory");
      await leave("tray");
      type(0, "more, ");
      await press(QUESTION, "Quit");
      await vi.advanceTimersByTimeAsync(3_000);
      expect(dialogs(QUESTION)).toHaveLength(1);
      expect(log).not.toContain("exit 0");
      await press(QUESTION, "Quit");
      await vi.advanceTimersByTimeAsync(3_000);
      expect(log.at(-1)).toBe("exit 0");
    }, APP_TIMEOUT);

    /** The page of the drawing in a pane tells what is drawn. */
    const draw = (pane: number, ids: string[], appState = {}) =>
      (document.querySelector(`[data-pane-index="${pane}"] z-frame`) as unknown as { save: (scene: unknown) => Promise<unknown> })
        .save({ elements: ids.map(box), appState, files: {} });
    const drawn = () => JSON.parse(disk.get(DRAWING)!).elements.map(({ id }: { id: string }) => id);
    const FAILED = "The drawing could not be saved";
    const isStep = (step: string) => /^(write|exit|download|install|restart)/.test(step);
    /** The disk refuses the writes of `path` until `held` loses them. */
    function refuse(path: string) {
      const refused = Promise.reject("Permission denied (os error 13)");
      refused.catch(() => {});
      held.set(`write ${path}`, refused);
    }
    const allDialogs = () => document.querySelectorAll('[role="alertdialog"]').length;
    const pass = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await settleApp(); };
    /** Longer than the wait for the page and the retry of a write. */
    const tried = () => pass(700);

    describe("with a drawing that could not be saved (MRK-199)", () => {
      it.each(ways)("asks about one the disk refuses, by its name and in no other message, and Sair ends the app: %s", async (way) => {
        await mount("one.excalidraw");
        refuse(DRAWING);
        await draw(1, ["one", "last"]);
        await leave(way);
        await tried();
        expect([allDialogs(), log]).toEqual([1, ["show", "focus"]]);
        expect(dialogs(FILES)[0]!.textContent).toContain(filesText("one.excalidraw"));
        const writes = calls("write_file").length;
        held.clear();
        await press(FILES, "Quit");
        await pass(3_000);
        expect(log).toEqual(["show", "focus", "exit 0"]);
        expect([calls("write_file").length, drawn()]).toEqual([writes, ["one"]]);
      }, APP_TIMEOUT);

      it("asks about a write that hangs after two seconds; Sair leaves at once", async () => {
        await mount("one.excalidraw");
        held.set(`write ${DRAWING}`, new Promise(() => {}));
        await draw(1, ["one", "last"]);
        await leave("tray");
        await pass(1_900);
        expect([allDialogs(), log]).toEqual([0, []]);
        await pass(150);
        expect(dialogs(FILES)[0]!.textContent).toContain(filesText("one.excalidraw"));
        await press(FILES, "Quit");
        await pass(200);
        expect(log).toEqual(["show", "focus", "exit 0"]);
        expect(calls("write_file")).toHaveLength(1);
      }, APP_TIMEOUT);

      it.each(["Quit", "Cancel"])("a write that lands while the question is open loses nothing: %s", async (answer) => {
        await mount("one.excalidraw");
        const write = Promise.withResolvers<void>();
        held.set(`write ${DRAWING}`, write.promise);
        await draw(1, ["one", "last"]);
        await leave("tray");
        await pass(2_100);
        write.resolve();
        await settleApp();
        await press(FILES, answer);
        await pass(3_000);
        expect([drawn(), log.includes("exit 0")]).toEqual([["one", "last"], answer === "Quit"]);
        if (answer === "Quit") return;
        // Nothing is left to ask about, nor to write.
        await leave("tray");
        await pass(300);
        expect([allDialogs(), log.at(-1), calls("write_file").length]).toEqual([0, "exit 0", 1]);
      }, APP_TIMEOUT);

      it.each(["refused", "hanging"])("asks once about it and a text file, both %s", async (how) => {
        await mount("one.excalidraw");
        for (const path of [NOTES, DRAWING]) {
          if (how === "refused") refuse(path);
          else held.set(`write ${path}`, new Promise(() => {}));
        }
        type(0, "typed ");
        await draw(1, ["one", "last"]);
        await leave("tray");
        await pass(2_100);
        expect(allDialogs()).toBe(1);
        expect(dialogs(FILES)[0]!.textContent).toContain(filesText("alpha.md, one.excalidraw"));
        await press(FILES, "Quit");
        await pass(3_000);
        expect(log).toEqual(["show", "focus", "exit 0"]);
      }, APP_TIMEOUT);

      it("after Cancelar it says why once, and saves the drawing without another stroke when the disk works again", async () => {
        await mount("one.excalidraw");
        refuse(DRAWING);
        await draw(1, ["one", "last"]);
        await leave("tray");
        await tried();
        await press(FILES, "Cancel");
        await tried();
        expect(dialogs(FAILED)[0]!.textContent).toContain("Permission denied (os error 13)");
        await press(FAILED, "OK");
        await pass(20_000);
        expect([allDialogs(), drawn()]).toEqual([0, ["one"]]);
        held.clear();
        await pass(6_000);
        expect(drawn()).toEqual(["one", "last"]);
        const writes = calls("write_file").length;
        await pass(20_000);
        expect([calls("write_file").length, log.includes("exit 0")]).toEqual([writes, false]);
      }, APP_TIMEOUT);

      it("a stroke made while a text is written is saved too, with no question", async () => {
        await mount("one.excalidraw");
        const write = Promise.withResolvers<void>();
        held.set(`write ${NOTES}`, write.promise);
        type(0, "typed ");
        await leave("tray");
        await pass(600);
        await draw(1, ["one", "last"]);
        write.resolve();
        await pass(300);
        expect([allDialogs(), drawn(), log.at(-1)]).toEqual([0, ["one", "last"], "exit 0"]);
      }, APP_TIMEOUT);
    });

    // The review of MRK-199: a change that is not on the disk stays in the queue
    // until it lands, or the person gives it up by name.
    describe("a drawing that is not on the disk stays until the person gives it up (MRK-199)", () => {
      const TWO = `${workspace}/two.excalidraw`;
      const NEW = `${workspace}/new.excalidraw`;
      const CLOSE = "Save and close";
      const DENIED = "The file or its folder is read-only, or you do not have permission to write there.";
      const SILENT = "The disk did not answer.";
      const CHANGED = "The file was changed somewhere else after the last save.";
      const TAB_STAYED = "Could not save one.excalidraw — the tab stayed open.";
      const FOLDER_STAYED = "Could not save one.excalidraw — the workspace stayed open.";

      let releases: (() => void)[] = [];
      /** The writes of `path` do not end until the test lets them. */
      function hang(path: string) {
        const write = Promise.withResolvers<void>();
        releases.push(write.resolve);
        held.set(`write ${path}`, write.promise);
        return write;
      }
      // The queue and the messages are shared by all the tests of this file.
      afterEach(async () => {
        held.clear();
        for (const release of releases) release();
        releases = [];
        await pass(1_000);
        while (dialogs(FAILED).length > 0) await press(FAILED, "OK");
        toast.dismiss();
        await settleApp();
      });

      const toasts = () => document.querySelector('[aria-label="Notifications"]')?.textContent ?? "";
      const questions = () => Array.from(document.querySelectorAll<HTMLElement>('[role="alertdialog"]'), (el) =>
        el.querySelector("h2")?.textContent ?? el.textContent);
      const waiting = () => drawingFiles.unsavedChanges().map(({ path }) => path.slice(workspace.length + 1));
      const names = (pane: number) => Array.from(document.querySelectorAll(`[data-pane-index="${pane}"] [data-tab-id]`), (el) =>
        el.getAttribute("data-tab-id")!.split("::")[1]!);
      const shown = (pane: number) =>
        (document.querySelector(`[data-pane-index="${pane}"] z-frame`) as unknown as { drawingData?: { elements: { id: string }[] } } | null)
          ?.drawingData?.elements.map(({ id }) => id);
      const closeTab = async (pane = 1, name = "one.excalidraw") => {
        document.querySelector<HTMLElement>(`[data-pane-index="${pane}"] [data-tab-id$="${name}"] .tab-bar-item-close`)!.click();
        await settleApp();
      };
      const clickOn = async (el: HTMLElement) => {
        for (const type of ["pointerdown", "pointerup", "click"]) el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 }));
        await pass(50);
      };
      const closeFolder = async () => {
        await clickOn(document.querySelector<HTMLElement>('[aria-label="Workspace actions"]')!);
        await clickOn(Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((el) => el.textContent?.trim() === "Close Workspace")!);
      };
      const close = { tab: () => closeTab(), folder: closeFolder };
      const treeRow = () => Array.from(document.querySelectorAll<HTMLElement>(".tree-name"))
        .find((el) => el.textContent === "one.excalidraw")!.closest<HTMLElement>(".tree-item")!;
      const save = async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true, cancelable: true }));
        await settleApp();
      };
      const rename = async () => {
        const row = treeRow();
        row.dispatchEvent(new Event("tree-rename"));
        await settleApp();
        const label = row.querySelector<HTMLElement>(".tree-name")!;
        label.textContent = "new.excalidraw";
        label.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        await settleApp();
      };
      /** Longer than the wait for a write and its second try. */
      const failed = () => pass(1_000);
      /** The message about the first failure of a file. */
      const readFailure = async () => {
        await failed();
        expect(dialogs(FAILED)[0]!.textContent).toContain("Permission denied (os error 13)");
        await press(FAILED, "OK");
      };
      async function refusedDrawing() {
        await mount("one.excalidraw");
        refuse(DRAWING);
        await draw(1, ["one", "last"]);
        await readFailure();
      }
      /** Two drawings on the screen: `two` on the left, `one` on the right. */
      async function mountBoth() {
        await mount("one.excalidraw");
        disk.set(TWO, disk.get(DRAWING)!);
        await treeEvent(TWO);
        await openTreeFile(0, "two.excalidraw");
        await pass(300);
      }
      /** The page before ended with a stroke in `one`, whose tab nobody opened yet. */
      async function mountCameBack() {
        // This page has drawn nothing yet, whatever the tests before did.
        drawingFiles.replaced(DRAWING);
        const [left, beta, one] = ["alpha.md", "beta.md", "one.excalidraw"].map((name) => persistedTab(workspace, name));
        const place = {
          kind: "drawing", pane: 1, index: 1, active: false, mode: "preview", tabId: one!.id,
          rootId: workspace, rootPath: workspace, path: "one.excalidraw", name: "one.excalidraw", held: false,
        };
        const content = { text: JSON.stringify({ type: "excalidraw", elements: [box("one"), box("last")] }), base: JSON.stringify({ type: "excalidraw", elements: [box("one")] }) };
        localStorage.setItem(layoutKey, JSON.stringify({ paneCount: 2, activePaneIndex: 0 }));
        setOpenRoots([{ id: workspace, path: workspace }]);
        setTabSession({ tabs: [left!], activeTabId: left!.id }, sessionKey);
        setTabSession({ tabs: [beta!, one!], activeTabId: beta!.id }, "markdraw-tab-session-pane-1");
        await mountApp({
          answer: (command, args) => command === "unsaved_text_read"
            ? Promise.resolve({ page: 2, cameBack: true, tabs: [{ key: 1, place, content }] })
            : answerSystem(command, args),
          transformCallback: (callback) => callbacks.push(callback),
        });
        await pass(50);
        await systemReady();
        await pass(1_000);
        toast.dismiss();
        await settleApp();
        expect([waiting(), names(1)]).toEqual([["one.excalidraw"], ["beta.md", "one.excalidraw"]]);
      }

      // F1, F8.
      describe.each([["tab", TAB_STAYED], ["folder", FOLDER_STAYED]] as const)("the close of the %s says why it stays open", (what, title) => {
        it("the disk refuses it, also when the stroke came just before", async () => {
          await mount("one.excalidraw");
          refuse(DRAWING);
          await draw(1, ["one", "last"]);
          await close[what]();
          await tried();
          await press(FILES, CLOSE);
          await tried();
          expect(toasts()).toContain(title + DENIED);
          expect([questions(), names(1), waiting()]).toEqual([[], ["one.excalidraw"], ["one.excalidraw"]]);
          // The person read the reason: the next try does not tell it again.
          await pass(12_000);
          expect(questions()).toEqual([]);
          held.clear();
          await pass(5_500);
          expect([drawn(), waiting()]).toEqual([["one", "last"], []]);
        }, APP_TIMEOUT);

        it("its write hangs, and the tab stays until the disk answers", async () => {
          await mount("one.excalidraw");
          const write = hang(DRAWING);
          await draw(1, ["one", "last"]);
          await close[what]();
          await pass(2_100);
          await press(FILES, CLOSE);
          await pass(1_800);
          expect(toasts()).toBe("");
          await pass(300);
          expect(toasts()).toContain(title + SILENT);
          expect([questions(), names(1), waiting()]).toEqual([[], ["one.excalidraw"], ["one.excalidraw"]]);
          write.resolve();
          await settleApp();
          await close[what]();
          await pass(300);
          expect([questions(), drawn(), document.querySelector('[data-tab-id$="one.excalidraw"]'), calls("write_file").length])
            .toEqual([[], ["one", "last"], null, 1]);
        }, APP_TIMEOUT);

        it("the file has the change of somebody else", async () => {
          await mount("one.excalidraw");
          await draw(1, ["one", "last"]);
          disk.set(DRAWING, JSON.stringify({ type: "excalidraw", elements: [box("theirs")] }));
          await close[what]();
          await tried();
          await press(FILES, CLOSE);
          await tried();
          expect(toasts()).toContain(title + CHANGED);
          expect([names(1), drawn()]).toEqual([["one.excalidraw"], ["theirs"]]);
        }, APP_TIMEOUT);

        // F3.
        it.each(["a write that hung landed", "a new try saved it"])("%s while the question was open: it closes with no message", async (how) => {
          await mount("one.excalidraw");
          const write = hang(DRAWING);
          if (how === "a new try saved it") refuse(DRAWING);
          await draw(1, ["one", "last"]);
          await close[what]();
          await pass(2_100);
          held.clear();
          write.resolve();
          await pass(5_000);
          expect([questions(), drawn(), waiting()]).toEqual([[FILES], ["one", "last"], []]);
          const writes = calls("write_file").length;
          await press(FILES, CLOSE);
          await tried();
          expect([questions(), toasts(), document.querySelector('[data-tab-id$="one.excalidraw"]')]).toEqual([[], "", null]);
          expect([drawn(), calls("write_file").length]).toEqual([["one", "last"], writes]);
        }, APP_TIMEOUT);
      });

      // F2.
      it.each(["nothing", "a stroke", "a close and Cancel", "Save", "another tab"])("after Cancelar of the exit and %s, it is still tried every 5 seconds", async (what) => {
        await mount("one.excalidraw");
        refuse(DRAWING);
        await draw(1, ["one", "last"]);
        await leave("tray");
        await tried();
        await press(FILES, "Cancel");
        await readFailure();
        await focusPane(1);
        if (what === "a stroke") await draw(1, ["one", "last", "more"]);
        if (what === "a close and Cancel") {
          await closeTab();
          await tried();
          await press(FILES, "Cancel");
        }
        if (what === "Save") await save();
        if (what === "another tab") await openTreeFile(1, "beta.md");
        await tried();
        const writes = calls("write_file").length;
        await pass(20_000);
        // Two writes for each try, 400 ms apart: three or four tries in 20 seconds.
        const tries = (calls("write_file").length - writes) / 2;
        expect(tries).toBeGreaterThanOrEqual(3);
        expect(tries).toBeLessThanOrEqual(4);
        expect(questions()).toEqual([]);
        held.clear();
        await pass(5_500);
        expect([drawn(), waiting()]).toEqual([what === "a stroke" ? ["one", "last", "more"] : ["one", "last"], []]);
      }, APP_TIMEOUT);

      it("a rename that the system refuses does not end the new tries", async () => {
        await refusedDrawing();
        const no = Promise.reject("Permission denied (os error 13)");
        no.catch(() => {});
        held.set("rename_file", no);
        await rename();
        await pass(200);
        expect([disk.has(NEW), waiting()]).toEqual([false, ["one.excalidraw"]]);
        held.clear();
        await pass(5_500);
        expect([drawn(), waiting()]).toEqual([["one", "last"], []]);
      }, APP_TIMEOUT);

      it("the close waits for a stroke made during its write, and asks nothing", async () => {
        await mount("one.excalidraw");
        const write = hang(DRAWING);
        await draw(1, ["one", "last"]);
        await closeTab();
        await pass(300);
        await draw(1, ["one", "last", "more"]);
        held.clear();
        write.resolve();
        await settleApp();
        expect([questions(), names(1), drawn(), waiting()]).toEqual([[], [], ["one", "last", "more"], []]);
      }, APP_TIMEOUT);

      it("a disk that refused before, and does not answer now, is told as it is now", async () => {
        await refusedDrawing();
        hang(DRAWING);
        await closeTab();
        await pass(2_100);
        await press(FILES, CLOSE);
        await pass(2_100);
        expect(toasts()).toContain(TAB_STAYED + SILENT);
      }, APP_TIMEOUT);

      it("a generation of the assistant that the disk refuses too leaves the change to be tried again", async () => {
        await refusedDrawing();
        const tool = (await mounted.config!.getAITools!()).find(({ name }) => name === "app__excalidraw_generate")!;
        const spec = { nodes: [{ id: "a", lane: "left", title: "Generated" }], edges: [] };
        let result: unknown;
        void Promise.resolve(tool.execute({ spec, path: "one.excalidraw", mode: "append" })).then((value) => { result = value; });
        await pass(2_000);
        expect(result).toMatchObject({ ok: false });
        expect([drawn(), waiting()]).toEqual([["one"], ["one.excalidraw"]]);
        held.clear();
        await pass(5_500);
        expect([drawn(), waiting()]).toEqual([["one", "last"], []]);
      }, APP_TIMEOUT);

      // F4.
      it.each(["refused", "hanging", "held"])("closing one of two panes asks nothing and drops nothing: %s", async (how) => {
        await mount("one.excalidraw");
        await openTreeFile(0, "one.excalidraw");
        await pass(500);
        const write = Promise.withResolvers<void>();
        if (how === "refused") refuse(DRAWING);
        if (how === "hanging") held.set(`write ${DRAWING}`, write.promise);
        releases.push(write.resolve);
        await draw(0, ["one", "last"]);
        if (how === "held") disk.set(DRAWING, JSON.stringify({ type: "excalidraw", elements: [box("theirs")] }));
        if (how === "refused") await readFailure();
        else await tried();
        await closeTab();
        expect([questions(), document.querySelector('[data-pane-index="1"] [data-tab-id$="one.excalidraw"]')]).toEqual([[], null]);
        await tried();
        expect([questions(), toasts(), waiting()]).toEqual([[], "", ["one.excalidraw"]]);
        // The pane that stays is the last one with the file: now it asks.
        await closeTab(0);
        await pass(2_100);
        expect(questions()).toEqual([FILES]);
        await press(FILES, "Cancel");
        if (how === "held") {
          Array.from(document.querySelectorAll<HTMLElement>('[data-slot="pane-notice"] button')).find((el) => el.textContent === "Keep mine")!.click();
        }
        held.clear();
        write.resolve();
        await pass(5_500);
        expect([drawn(), waiting()]).toEqual([["one", "last"], []]);
      }, APP_TIMEOUT);

      // F5.
      it.each(["the close", "the exit"])("a write that fails while the question of %s is open does not take its place", async (what) => {
        await mount("one.excalidraw");
        const write = hang(DRAWING);
        await draw(1, ["one", "last"]);
        await (what === "the close" ? closeTab() : leave("tray"));
        await pass(2_100);
        expect(questions()).toEqual([FILES]);
        refuse(DRAWING);
        write.reject("The network path was not found");
        await pass(12_000);
        expect([questions(), log.includes("exit 0"), names(1)]).toEqual([[FILES], false, ["one.excalidraw"]]);
        await press(FILES, what === "the close" ? "Discard" : "Quit");
        await pass(3_000);
        expect([questions(), drawn()]).toEqual([[], ["one"]]);
        if (what === "the close") expect([names(1), waiting()]).toEqual([[], []]);
        else expect(log.at(-1)).toBe("exit 0");
      }, APP_TIMEOUT);

      it("Sair in the tray while the question of a close is open leaves that question alone", async () => {
        await mount("one.excalidraw");
        refuse(DRAWING);
        await draw(1, ["one", "last"]);
        await closeTab();
        await tried();
        await leave("tray");
        await pass(8_000);
        expect([questions(), log.includes("exit 0")]).toEqual([[FILES], false]);
        await press(FILES, "Cancel");
        // Nobody told the reason yet: the next try does.
        await pass(5_500);
        expect(questions()).toEqual([FAILED]);
      }, APP_TIMEOUT);

      it("a failure waits for the answer of any other question", async () => {
        await mount("one.excalidraw");
        refuse(DRAWING);
        const other = confirm({ title: "Another question" });
        await settleApp();
        await draw(1, ["one", "last"]);
        await failed();
        expect(questions()).toEqual(["Another question"]);
        await press("Another question", "Confirm");
        expect(await other).toBe(true);
        expect(questions()).toEqual([FAILED]);
      }, APP_TIMEOUT);

      it("a failure that waited says nothing when the drawing was saved meanwhile", async () => {
        await mount("one.excalidraw");
        refuse(DRAWING);
        void confirm({ title: "Another question" });
        await settleApp();
        await draw(1, ["one", "last"]);
        await failed();
        held.clear();
        await pass(5_500);
        expect([questions(), drawn()]).toEqual([["Another question"], ["one", "last"]]);
        await press("Another question", "Cancel");
        await pass(1_000);
        expect(questions()).toEqual([]);
      }, APP_TIMEOUT);

      // F6.
      it.each(["Cancel", "Discard"])("a drawing that fails during the close of another one is told after the answer: %s", async (answer) => {
        await mountBoth();
        hang(DRAWING);
        refuse(TWO);
        await draw(1, ["one", "last"]);
        await closeTab();
        await draw(0, ["one", "lost"]);
        await pass(2_100);
        expect([questions(), dialogs(FILES)[0]!.textContent!.includes("two.excalidraw")]).toEqual([[FILES], false]);
        await press(FILES, answer);
        expect(questions()).toEqual([FAILED]);
        expect(dialogs(FAILED)[0]!.textContent).toContain(TWO);
        await press(FAILED, "OK");
        await pass(12_000);
        expect(questions()).toEqual([]);
      }, APP_TIMEOUT);

      it("a drawing that fails during a close that asks nothing is told at its end", async () => {
        await mountBoth();
        const write = hang(DRAWING);
        refuse(TWO);
        await draw(0, ["one", "lost"]);
        await draw(1, ["one", "last"]);
        await closeTab();
        await pass(1_000);
        expect(questions()).toEqual([]);
        write.resolve();
        await settleApp();
        expect([names(1), drawn(), questions()]).toEqual([[], ["one", "last"], [FAILED]]);
        expect(dialogs(FAILED)[0]!.textContent).toContain(TWO);
      }, APP_TIMEOUT);

      it("a failure that was told before does not keep the one of another drawing silent", async () => {
        await mountBoth();
        refuse(DRAWING);
        await draw(1, ["one", "last"]);
        await readFailure();
        refuse(TWO);
        void confirm({ title: "Another question" });
        await settleApp();
        await draw(1, ["one", "last", "more"]);
        await draw(0, ["one", "lost"]);
        await failed();
        await press("Another question", "Cancel");
        expect(questions()).toEqual([FAILED]);
        expect(dialogs(FAILED)[0]!.textContent).toContain(TWO);
      }, APP_TIMEOUT);

      it("two drawings that fail in the same moment are both told", async () => {
        await mountBoth();
        for (const path of [DRAWING, TWO]) refuse(path);
        await Promise.all([draw(0, ["one", "left"]), draw(1, ["one", "right"])]);
        await pass(600);
        // The second try of both hangs, and one answer of the disk ends the two.
        const answer = Promise.withResolvers<void>();
        for (const path of [DRAWING, TWO]) held.set(`write ${path}`, answer.promise);
        await pass(400);
        expect([calls("write_file").length, questions()]).toEqual([4, []]);
        answer.reject("Permission denied (os error 13)");
        await settleApp();
        const told: string[] = [];
        for (let i = 0; i < 2; i += 1) {
          told.push(...[TWO, DRAWING].filter((path) => dialogs(FAILED)[0]?.textContent!.includes(path)));
          await press(FAILED, "OK");
        }
        expect([told, questions()]).toEqual([[TWO, DRAWING], []]);
      }, APP_TIMEOUT);

      it("Cancelar of the exit tells nothing when the disk takes the drawing by then", async () => {
        await mount("one.excalidraw");
        refuse(DRAWING);
        await draw(1, ["one", "last"]);
        await leave("tray");
        await tried();
        held.clear();
        await press(FILES, "Cancel");
        expect(questions()).toEqual([]);
        await pass(1_000);
        expect([questions(), drawn()]).toEqual([[], ["one", "last"]]);
      }, APP_TIMEOUT);

      it("two failures are told one after the other", async () => {
        await mountBoth();
        for (const path of [DRAWING, TWO]) refuse(path);
        void confirm({ title: "Another question" });
        await settleApp();
        await draw(0, ["one", "left"]);
        await draw(1, ["one", "right"]);
        await failed();
        await press("Another question", "Cancel");
        const told: boolean[][] = [];
        for (let i = 0; i < 2; i += 1) {
          expect(questions()).toEqual([FAILED]);
          told.push([TWO, DRAWING].map((path) => dialogs(FAILED)[0]!.textContent!.includes(path)));
          await press(FAILED, "OK");
        }
        expect([told, questions()]).toEqual([[[true, false], [false, true]], []]);
      }, APP_TIMEOUT);

      // F7.
      it.each(["refused", "held"])("closing the tab of a drawing that came back, and that nobody opened, asks: %s", async (how) => {
        if (how === "held") disk.set(DRAWING, JSON.stringify({ type: "excalidraw", elements: [box("theirs")] }));
        await mountCameBack();
        if (how === "refused") refuse(DRAWING);
        const before = drawn();
        await closeTab();
        await tried();
        expect(questions()).toEqual([FILES]);
        await press(FILES, "Cancel");
        expect([names(1), waiting(), drawn()]).toEqual([["beta.md", "one.excalidraw"], ["one.excalidraw"], before]);
        await closeTab();
        await tried();
        await press(FILES, "Discard");
        await pass(6_000);
        expect([names(1), waiting(), drawn(), questions()]).toEqual([["beta.md"], [], before, []]);
      }, APP_TIMEOUT);

      it("closing the tab of a drawing that came back saves it, with no question, when the disk takes it", async () => {
        await mountCameBack();
        await closeTab();
        await tried();
        expect([questions(), names(1), waiting(), drawn()]).toEqual([[], ["beta.md"], [], ["one", "last"]]);
      }, APP_TIMEOUT);

      // The switch of a tab.
      describe("another tab takes the place of a refused drawing", () => {
        async function switched() {
          await refusedDrawing();
          await openTreeFile(1, "beta.md");
          await tried();
          expect([names(1), waiting(), shown(1)]).toEqual([["one.excalidraw", "beta.md"], ["one.excalidraw"], undefined]);
        }

        it("it opens again with the strokes, and is saved when the disk works again", async () => {
          await switched();
          await showTab(1, "one.excalidraw");
          await pass(100);
          expect(shown(1)).toEqual(["one", "last"]);
          await showTab(1, "beta.md");
          held.clear();
          await pass(5_500);
          expect([drawn(), waiting(), questions()]).toEqual([["one", "last"], [], []]);
        }, APP_TIMEOUT);

        it("the close of its tab asks", async () => {
          await switched();
          await closeTab();
          await tried();
          expect([questions(), names(1)]).toEqual([[FILES], ["one.excalidraw", "beta.md"]]);
        }, APP_TIMEOUT);

        it("the exit asks", async () => {
          await switched();
          await leave("tray");
          await tried();
          expect(dialogs(FILES)[0]!.textContent).toContain(filesText("one.excalidraw"));
        }, APP_TIMEOUT);

        it("somebody else changes the file meanwhile: the notice asks, and nothing is written over it", async () => {
          await switched();
          disk.set(DRAWING, JSON.stringify({ type: "excalidraw", elements: [box("theirs")] }));
          held.clear();
          await pass(5_500);
          expect([drawn(), waiting()]).toEqual([["theirs"], ["one.excalidraw"]]);
          await showTab(1, "one.excalidraw");
          await pass(100);
          expect(document.querySelector('[data-pane-index="1"] [data-slot="pane-notice"]')?.textContent).toContain(CHANGED);
          expect(shown(1)).toEqual(["one", "last"]);
        }, APP_TIMEOUT);
      });

      // The second review: F1.
      describe("a drawing that is not on the disk never loses its last tab to another file", () => {
        const isTemporary = (pane: number) => document.querySelector(`[data-pane-index="${pane}"] [data-tab-id$="one.excalidraw"] [data-preview]`) !== null;
        /** Makes the next write of the drawing end this way, once it is drawn. */
        async function notSaved(how: string, pane = 1) {
          if (how === "refused") refuse(DRAWING);
          if (how === "hanging") hang(DRAWING);
          await draw(pane, ["one", "last"]);
          if (how === "held") disk.set(DRAWING, JSON.stringify({ type: "excalidraw", elements: [box("theirs")] }));
          if (how === "refused") await readFailure();
          else await pass(2_100);
        }
        const ways3 = ["refused", "hanging", "held"];

        it.each(ways3)("the tab that stays in the other pane was temporary: %s", async (how) => {
          await mount("one.excalidraw");
          await openTreeFile(0, "one.excalidraw");
          await pass(500);
          expect(isTemporary(0)).toBe(true);
          await notSaved(how);
          expect(isTemporary(0)).toBe(false);
          await closeTab(1);
          await tried();
          await openTreeFile(0, "beta.md");
          await tried();
          expect([questions(), names(0), names(1), waiting()])
            .toEqual([[], ["alpha.md", "one.excalidraw", "beta.md"], [], ["one.excalidraw"]]);
          await closeFolder();
          await pass(2_100);
          expect(dialogs(FILES)[0]!.textContent).toContain("one.excalidraw");
          await press(FILES, "Cancel");
          await showTab(0, "one.excalidraw");
          await pass(100);
          expect(shown(0)).toEqual(["one", "last"]);
        }, APP_TIMEOUT);

        /** The assistant draws in `one`, whose tab on the right is temporary. */
        async function assistantDraws() {
          await mount();
          refuse(DRAWING);
          await openTreeFile(1, "one.excalidraw");
          await pass(300);
          const frame = document.querySelector('[data-pane-index="1"] z-frame')!;
          Object.assign(frame, {
            getScene: async () => ({ elements: [box("one")] }),
            applyMermaid: async () => {
              await draw(1, ["one", "assistant"]);
              return { ok: true, mode: "append", added: 1, removed: 0 };
            },
          });
          const tool = (await mounted.config!.getAITools!()).find(({ name }) => name === "app__excalidraw_write")!;
          void Promise.resolve(tool.execute({ mermaid: "graph TD", path: "one.excalidraw" }));
          await settleApp();
        }

        it("the assistant drew in a temporary tab", async () => {
          await assistantDraws();
          await readFailure();
          await openTreeFile(1, "alpha.md");
          await tried();
          expect([names(1), waiting()]).toEqual([["beta.md", "one.excalidraw", "alpha.md"], ["one.excalidraw"]]);
          await closeFolder();
          await tried();
          expect(questions()).toEqual([FILES]);
        }, APP_TIMEOUT);

        it("a temporary tab opened while it waits is fixed too, and one of another file is not", async () => {
          await mount("one.excalidraw");
          await notSaved("refused");
          await openTreeFile(0, "beta.md");
          await pass(100);
          await openTreeFile(0, "one.excalidraw");
          await pass(100);
          expect([names(0), isTemporary(0), shown(0)]).toEqual([["alpha.md", "one.excalidraw"], false, ["one", "last"]]);
        }, APP_TIMEOUT);

        it("an ordinary save fixes no tab, and one that a refusal fixed stays fixed after the save", async () => {
          await mount("one.excalidraw");
          await openTreeFile(0, "one.excalidraw");
          await pass(6_000);
          expect(isTemporary(0)).toBe(true);
          await openTreeFile(0, "beta.md");
          expect(names(0)).toEqual(["alpha.md", "beta.md"]);
          await openTreeFile(0, "one.excalidraw");
          await pass(300);
          await draw(1, ["one", "last"]);
          await pass(6_000);
          expect([drawn(), waiting(), isTemporary(0)]).toEqual([["one", "last"], [], true]);
          refuse(DRAWING);
          await draw(1, ["one", "last", "more"]);
          await readFailure();
          held.clear();
          await pass(5_500);
          expect([waiting(), isTemporary(0)]).toEqual([[], false]);
        }, APP_TIMEOUT);

        /** The page asked the system to keep these, for a page that ends. */
        async function mountKeeper() {
          const real = answerSystem;
          const sent: { tabs: { place: Record<string, unknown>; content?: { text: string } }[] }[] = [];
          const [left, other] = [persistedTab(workspace, "alpha.md"), persistedTab(workspace, "one.excalidraw")];
          localStorage.setItem(layoutKey, JSON.stringify({ paneCount: 2, activePaneIndex: 0 }));
          setOpenRoots([{ id: workspace, path: workspace }]);
          setTabSession({ tabs: [left], activeTabId: left.id }, sessionKey);
          setTabSession({ tabs: [other], activeTabId: other.id }, "markdraw-tab-session-pane-1");
          await mountApp({
            answer: (command, args) => {
              if (command === "unsaved_text_read") return Promise.resolve({ page: 1, cameBack: false, tabs: [] });
              if (command === "unsaved_text_replace") {
                sent.push(args as unknown as (typeof sent)[number]);
                return Promise.resolve(true);
              }
              return real(command, args);
            },
            transformCallback: (callback) => callbacks.push(callback),
          });
          await pass(50);
          await systemReady();
          return sent;
        }

        it.each(ways3)("the copy for a page that ends keeps it after another file is opened: %s", async (how) => {
          const sent = await mountKeeper();
          await openTreeFile(0, "one.excalidraw");
          await pass(500);
          await notSaved(how);
          await pass(2_500);
          expect(sent.flatMap(({ tabs }) => tabs).findLast(({ content }) => content)!.content!.text).toContain('"last"');
          await closeTab(1);
          await tried();
          await openTreeFile(0, "beta.md");
          await pass(2_500);
          expect(sent.at(-1)!.tabs.map(({ place }) => [place.kind, place.pane, place.path])).toEqual([["drawing", 0, "one.excalidraw"]]);
        }, APP_TIMEOUT);

        it("another file takes the place of the assistant's drawing before its first write: the close of the folder asks", async () => {
          await assistantDraws();
          await openTreeFile(1, "alpha.md");
          await readFailure();
          expect([names(1), waiting()]).toEqual([["beta.md", "alpha.md"], ["one.excalidraw"]]);
          await closeFolder();
          await tried();
          expect(dialogs(FILES)[0]!.textContent).toContain("one.excalidraw");
          await press(FILES, "Discard");
          expect([waiting(), document.querySelectorAll(".tree-name").length]).toEqual([[], 0]);
        }, APP_TIMEOUT);

        // The second guard, in each state: here the tab is taken away.
        describe("one that has no tab all the same", () => {
          async function withNoTab(how: string) {
            const sent = await mountKeeper();
            await notSaved(how);
            await pass(2_500);
            const { tabs } = mounted.state!.paneManager.panes()[1]!;
            tabs.closeTab(tabs.tabs()[0]!.id);
            await settleApp();
            await pass(2_500);
            expect([names(1), waiting(), questions()]).toEqual([[], ["one.excalidraw"], []]);
            return sent;
          }

          it.each(ways3)("the close of its folder asks by name, Cancel keeps it and Discard gives it up: %s", async (how) => {
            const sent = await withNoTab(how);
            expect(sent.at(-1)!.tabs.map(({ place }) => place)).toEqual([expect.objectContaining({
              kind: "drawing", pane: 0, index: 1, rootId: workspace, rootPath: workspace, path: "one.excalidraw", name: "one.excalidraw",
            })]);
            const before = drawn();
            await closeFolder();
            await pass(2_100);
            expect(questions()).toEqual([FILES]);
            expect(dialogs(FILES)[0]!.textContent).toContain("one.excalidraw");
            await press(FILES, "Cancel");
            expect([waiting(), document.querySelectorAll(".tree-name").length > 0]).toEqual([["one.excalidraw"], true]);
            await closeFolder();
            await pass(2_100);
            await press(FILES, "Discard");
            held.clear();
            await pass(6_000);
            expect([waiting(), document.querySelectorAll(".tree-name").length, questions()]).toEqual([[], 0, []]);
            if (how !== "hanging") expect(drawn()).toEqual(before);
            expect(sent.at(-1)!.tabs).toEqual([]);
          }, APP_TIMEOUT);

          it("Save and close writes it when the disk works, and says why when it does not", async () => {
            await withNoTab("refused");
            await closeFolder();
            await tried();
            await press(FILES, CLOSE);
            await tried();
            expect([toasts(), waiting()]).toEqual([expect.stringContaining(FOLDER_STAYED + DENIED), ["one.excalidraw"]]);
            await closeFolder();
            await tried();
            held.clear();
            await press(FILES, CLOSE);
            await tried();
            expect([drawn(), waiting(), document.querySelectorAll(".tree-name").length]).toEqual([["one", "last"], [], 0]);
          }, APP_TIMEOUT);

          it("the close of its folder saves it, with no question, when the disk takes it", async () => {
            await withNoTab("refused");
            held.clear();
            await closeFolder();
            await pass(500);
            expect([questions(), drawn(), waiting(), document.querySelectorAll(".tree-name").length]).toEqual([[], ["one", "last"], [], 0]);
          }, APP_TIMEOUT);

          it("one of another folder is not in the question, and stays", async () => {
            await mount();
            const other = `${workspace}-two/one.excalidraw`;
            disk.set(other, disk.get(DRAWING)!);
            refuse(other);
            const file = drawingFiles.open(other, () => {});
            onTestFinished(() => file.close());
            await file.read();
            file.change(JSON.stringify({ type: "excalidraw", elements: [box("last")] }));
            await failed();
            await closeFolder();
            await tried();
            expect([questions(), document.querySelectorAll(".tree-name").length, drawingFiles.isUnsaved(other)]).toEqual([[], 0, true]);
          }, APP_TIMEOUT);
        });
      });

      // The second review: F2.
      describe("another program deletes the file of a refused drawing", () => {
        async function gone() {
          await refusedDrawing();
          disk.delete(DRAWING);
          await treeEvent(DRAWING);
          held.clear();
        }

        it("no try makes it again, also behind another tab and after Cancelar; the close and the exit ask", async () => {
          await gone();
          await pass(12_000);
          await openTreeFile(1, "beta.md");
          await pass(12_000);
          expect([disk.has(DRAWING), waiting(), questions()]).toEqual([false, ["one.excalidraw"], []]);
          await closeTab();
          await tried();
          expect([disk.has(DRAWING), questions()]).toEqual([false, [FILES]]);
          await press(FILES, "Cancel");
          await leave("tray");
          await tried();
          expect(dialogs(FILES)[0]!.textContent).toContain(filesText("one.excalidraw"));
          await press(FILES, "Cancel");
          await pass(12_000);
          expect([disk.has(DRAWING), waiting(), questions()]).toEqual([false, ["one.excalidraw"], []]);
        }, APP_TIMEOUT);

        it("the tries go on when the file is there again", async () => {
          await gone();
          await pass(12_000);
          disk.set(DRAWING, JSON.stringify({ type: "excalidraw", elements: [box("one")] }));
          await pass(5_500);
          expect([drawn(), waiting()]).toEqual([["one", "last"], []]);
        }, APP_TIMEOUT);

        it("a parent folder that got another name does not come back", async () => {
          const inside = `${workspace}/sub/deep.excalidraw`;
          disk.set(inside, disk.get(DRAWING)!);
          await mount("sub/deep.excalidraw");
          refuse(inside);
          await draw(1, ["one", "last"]);
          await readFailure();
          disk.set(`${workspace}/other/deep.excalidraw`, disk.get(inside)!);
          disk.delete(inside);
          await treeEvent(inside);
          held.clear();
          await pass(12_000);
          expect([disk.has(inside), waiting()]).toEqual([false, ["sub/deep.excalidraw"]]);
        }, APP_TIMEOUT);

        it.each(["a new stroke", "Save", "Save and close"])("%s writes it", async (what) => {
          await gone();
          await pass(6_000);
          expect(disk.has(DRAWING)).toBe(false);
          await focusPane(1);
          if (what === "a new stroke") await draw(1, ["one", "last", "more"]);
          if (what === "Save") await save();
          if (what === "Save and close") {
            await closeTab();
            await tried();
            await press(FILES, CLOSE);
          }
          await pass(1_000);
          expect([drawn(), waiting()]).toEqual([what === "a new stroke" ? ["one", "last", "more"] : ["one", "last"], []]);
          if (what === "Save and close") expect([names(1), questions()]).toEqual([[], []]);
        }, APP_TIMEOUT);

        it("a gesture that the disk refuses does not let a later try make it", async () => {
          await gone();
          refuse(DRAWING);
          await focusPane(1);
          await save();
          await failed();
          held.clear();
          await pass(12_000);
          expect([disk.has(DRAWING), waiting()]).toEqual([false, ["one.excalidraw"]]);
        }, APP_TIMEOUT);
      });

      // The second review: F3.
      describe("another question takes the place of the message of a failure", () => {
        it.each([["at once", 0], ["a moment later", 300]])("%s: the message opens again after it, and once", async (_when, gap) => {
          await mountBoth();
          refuse(TWO);
          void confirm({ title: "First" }).then(async () => {
            if (gap > 0) await new Promise((resolve) => setTimeout(resolve, gap));
            return confirm({ title: "Second" });
          });
          await settleApp();
          await draw(0, ["one", "lost"]);
          await failed();
          await press("First", "Confirm");
          await pass(gap + 100);
          expect(questions()).toEqual(["Second"]);
          await pass(6_000);
          expect(questions()).toEqual(["Second"]);
          await press("Second", "Confirm");
          expect(questions()).toEqual([FAILED]);
          expect(dialogs(FAILED)[0]!.textContent).toContain(TWO);
          await press(FAILED, "OK");
          await pass(12_000);
          expect([questions(), waiting()]).toEqual([[], ["two.excalidraw"]]);
        }, APP_TIMEOUT);

        it("the drawing is saved while the other question is open: nothing opens", async () => {
          await mount("one.excalidraw");
          refuse(DRAWING);
          await draw(1, ["one", "last"]);
          await failed();
          expect(questions()).toEqual([FAILED]);
          void confirm({ title: "Second" });
          await settleApp();
          held.clear();
          await pass(5_500);
          await press("Second", "Confirm");
          await pass(6_000);
          expect([questions(), drawn()]).toEqual([[], ["one", "last"]]);
        }, APP_TIMEOUT);

        it("the question names the drawing: nothing opens after it, until a new try fails", async () => {
          await mount("one.excalidraw");
          const area = document.querySelector<HTMLElement>(".file-tree-list")!;
          area.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 5, clientY: 5 }));
          await pass(50);
          await clickOn(Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((el) => /close all/i.test(el.textContent ?? ""))!);
          await pass(100);
          refuse(DRAWING);
          await draw(1, ["one", "last"]);
          await failed();
          await press("Close All Workspaces", "Close All");
          expect(questions()).toEqual([FAILED]);
          await tried();
          expect(questions()).toEqual([FILES]);
          await press(FILES, "Cancel");
          expect(questions()).toEqual([]);
          await pass(6_000);
          expect(questions()).toEqual([FAILED]);
          await press(FAILED, "OK");
          await pass(12_000);
          expect([questions(), waiting()]).toEqual([[], ["one.excalidraw"]]);
        }, APP_TIMEOUT);
      });

      // The second review: F4.
      it("the write of a text that hangs in Save and close does not keep the failure of a drawing silent", async () => {
        await mountBoth();
        await openTreeFile(0, "alpha.md");
        await pass(300);
        type(0, "typed ");
        const write = hang(NOTES);
        refuse(DRAWING);
        await closeTab(0, "alpha.md");
        await press(FILES, CLOSE);
        await draw(1, ["one", "last"]);
        await failed();
        expect(questions()).toEqual([FAILED]);
        await press(FAILED, "OK");
        write.resolve();
        await pass(500);
        expect([questions(), names(0), disk.get(NOTES)]).toEqual([[], ["two.excalidraw"], "typed alpha"]);
      }, APP_TIMEOUT);

      it("Save and close of a text that hangs and a refused drawing says why the drawing stayed, once and at once", async () => {
        await mount("one.excalidraw");
        type(0, "typed ");
        const write = hang(NOTES);
        refuse(DRAWING);
        await draw(1, ["one", "last"]);
        await closeFolder();
        await tried();
        await press(FILES, CLOSE);
        await tried();
        expect([questions(), toasts()]).toEqual([[], expect.stringContaining(FOLDER_STAYED + DENIED)]);
        await pass(12_000);
        expect(questions()).toEqual([]);
        write.resolve();
        await pass(500);
        expect([questions(), waiting(), names(0), names(1)]).toEqual([[], ["one.excalidraw"], ["alpha.md"], ["one.excalidraw"]]);
      }, APP_TIMEOUT);

      it("a drawing told during the write of a text, and named by the next question, is not told again at once", async () => {
        await mount("one.excalidraw");
        type(0, "typed ");
        const write = hang(NOTES);
        await closeFolder();
        await tried();
        await press(FILES, CLOSE);
        refuse(DRAWING);
        await draw(1, ["one", "last"]);
        await failed();
        expect(questions()).toEqual([FAILED]);
        write.resolve();
        await settleApp();
        expect(questions()).toEqual([FILES]);
        expect(dialogs(FILES)[0]!.textContent).toContain("one.excalidraw");
        await press(FILES, "Cancel");
        expect([questions(), waiting()]).toEqual([[], ["one.excalidraw"]]);
        await pass(6_000);
        expect(questions()).toEqual([FAILED]);
      }, APP_TIMEOUT);

      // The second review: F5.
      it.each(["tab", "folder"] as const)("a disk that did not answer the close of the %s does not use up the message of a later refusal", async (what) => {
        await mount("one.excalidraw");
        const write = hang(DRAWING);
        await draw(1, ["one", "last"]);
        await close[what]();
        await pass(2_100);
        await press(FILES, CLOSE);
        await pass(2_100);
        expect([toasts(), questions()]).toEqual([expect.stringContaining(SILENT), []]);
        refuse(DRAWING);
        write.reject("The network path was not found");
        await failed();
        expect(questions()).toEqual([FAILED]);
        expect(dialogs(FAILED)[0]!.textContent).toContain("Permission denied (os error 13)");
      }, APP_TIMEOUT);

      it("with everything saved, the close and the exit ask nothing and do not wait", async () => {
        await mountBoth();
        await draw(1, ["one", "last"]);
        await pass(500);
        expect(waiting()).toEqual([]);
        await closeTab();
        expect([questions(), names(1)]).toEqual([[], []]);
        await leave("tray");
        // Only the wait for the page of a drawing.
        await pass(150);
        expect([questions(), log.at(-1)]).toEqual([[], "exit 0"]);
      }, APP_TIMEOUT);

      // Each state against each gesture. `kept`: the changes that still wait.
      describe("every state in every gesture", () => {
        const states = {
          refused: async () => { await refusedDrawing(); },
          hanging: async () => {
            await mount("one.excalidraw");
            hang(DRAWING);
            await draw(1, ["one", "last"]);
            await failed();
          },
          held: async () => {
            await mount("one.excalidraw");
            await draw(1, ["one", "last"]);
            disk.set(DRAWING, JSON.stringify({ type: "excalidraw", elements: [box("theirs")] }));
            await tried();
          },
          "came back": async () => {
            await mountCameBack();
            refuse(DRAWING);
          },
        };
        /** What the person was asked, and what was told, since the last call. */
        const seen = () => {
          const result = { asked: questions().filter((title) => title === FILES).length, told: [...questions().filter((title) => title !== FILES), toasts()].filter(Boolean) };
          toast.dismiss();
          return result;
        };
        const gestures = {
          "another tab": async () => {
            await showTab(1, "one.excalidraw");
            await pass(100);
            await openTreeFile(1, "beta.md");
            await pass(2_100);
            return [seen()];
          },
          "close the tab": async () => {
            await closeTab();
            await pass(2_100);
            const first = seen();
            await press(FILES, CLOSE);
            await pass(2_100);
            return [first, seen()];
          },
          "close the folder": async () => {
            await closeFolder();
            await pass(2_100);
            const first = seen();
            await press(FILES, CLOSE);
            await pass(2_100);
            return [first, seen()];
          },
          "close one of two panes": async () => {
            await openTreeFile(0, "one.excalidraw");
            await pass(500);
            await closeTab();
            await pass(2_100);
            return [seen()];
          },
          "exit, Cancel": async () => {
            await leave("tray");
            await pass(2_100);
            const first = seen();
            await press(FILES, "Cancel");
            await pass(2_100);
            return [first, seen()];
          },
          "exit, Quit": async () => {
            await leave("tray");
            await pass(2_100);
            const first = seen();
            await press(FILES, "Quit");
            await pass(2_100);
            return [first, seen(), log.at(-1)];
          },
          rename: async () => {
            await rename();
            await pass(2_100);
            return [seen(), disk.has(NEW) ? "renamed" : "not renamed"];
          },
          delete: async () => {
            treeRow().dispatchEvent(new Event("tree-trash"));
            await settleApp();
            await press("one.excalidraw", "Move to Trash");
            await pass(2_100);
            return [seen(), disk.has(DRAWING) ? "not deleted" : "deleted"];
          },
        };
        const nothing = { asked: 0, told: [] };
        const question = { asked: 1, told: [] };
        const says = (message: string) => ({ asked: 0, told: [message] });
        // Where the strokes are: `kept` in memory, `file` on the disk.
        const old = { kept: ["one.excalidraw"], file: ["one"] };
        const theirs = { kept: ["one.excalidraw"], file: ["theirs"] };
        const expected: Record<keyof typeof gestures, Record<keyof typeof states, unknown>> = {
          "another tab": {
            refused: { steps: [nothing], ...old }, hanging: { steps: [nothing], ...old },
            held: { steps: [nothing], ...theirs }, "came back": { steps: [nothing], ...old },
          },
          "close the tab": {
            refused: { steps: [question, says(TAB_STAYED + DENIED)], ...old }, hanging: { steps: [question, says(TAB_STAYED + SILENT)], ...old },
            held: { steps: [question, says(TAB_STAYED + CHANGED)], ...theirs }, "came back": { steps: [question, says(TAB_STAYED + DENIED)], ...old },
          },
          "close the folder": {
            refused: { steps: [question, says(FOLDER_STAYED + DENIED)], ...old }, hanging: { steps: [question, says(FOLDER_STAYED + SILENT)], ...old },
            held: { steps: [question, says(FOLDER_STAYED + CHANGED)], ...theirs }, "came back": { steps: [question, says(FOLDER_STAYED + DENIED)], ...old },
          },
          "close one of two panes": {
            refused: { steps: [nothing], ...old }, hanging: { steps: [nothing], ...old },
            held: { steps: [nothing], ...theirs }, "came back": { steps: [nothing], ...old },
          },
          // The reason is told once for each file: only the one that came back was never refused before.
          "exit, Cancel": {
            refused: { steps: [question, nothing], ...old }, hanging: { steps: [question, nothing], ...old },
            held: { steps: [question, nothing], ...theirs }, "came back": { steps: [question, says(FAILED)], ...old },
          },
          "exit, Quit": {
            refused: { steps: [question, nothing, "exit 0"], ...old }, hanging: { steps: [question, nothing, "exit 0"], ...old },
            held: { steps: [question, nothing, "exit 0"], ...theirs }, "came back": { steps: [question, nothing, "exit 0"], ...old },
          },
          // The disk refuses only the old name.
          rename: {
            refused: { steps: [nothing, "renamed"], kept: [], file: ["one", "last"] },
            hanging: { steps: [nothing, "not renamed"], ...old },
            held: { steps: [nothing, "renamed"], kept: ["new.excalidraw"], file: ["theirs"] },
            "came back": { steps: [nothing, "renamed"], kept: ["new.excalidraw"], file: ["one"] },
          },
          delete: {
            refused: { steps: [nothing, "deleted"], kept: [], file: null }, hanging: { steps: [nothing, "not deleted"], ...old },
            held: { steps: [nothing, "deleted"], kept: [], file: null }, "came back": { steps: [nothing, "deleted"], kept: [], file: null },
          },
        };
        for (const gesture of Object.keys(gestures) as (keyof typeof gestures)[]) {
          it.each(Object.keys(states) as (keyof typeof states)[])(`${gesture}: %s`, async (state) => {
            await states[state]();
            const steps = await gestures[gesture]();
            const file = disk.get(disk.has(NEW) ? NEW : DRAWING);
            expect({
              steps, kept: waiting(),
              file: file === undefined ? null : JSON.parse(file).elements.map(({ id }: { id: string }) => id),
            }).toEqual(expected[gesture][state]);
          }, APP_TIMEOUT);
        }

        it.each(["rename", "delete"] as const)("a %s that waited for a write that hung goes on when the disk answers", async (gesture) => {
          await states.hanging();
          await gestures[gesture]();
          held.clear();
          for (const release of releases) release();
          await pass(1_000);
          expect([disk.has(DRAWING), disk.has(NEW), waiting()]).toEqual([false, gesture === "rename", []]);
          if (gesture === "rename") expect(JSON.parse(disk.get(NEW)!).elements).toHaveLength(2);
        }, APP_TIMEOUT);
      });
    });

    describe("with a draft of a drawing (MRK-199)", () => {
      async function draftAndLeave() {
        await mount();
        await openDraft(0, "", /new scratch.*excalidraw/i);
        await draw(0, ["a"]);
        await leave("tray");
        await pass(300);
        expect(dialogs(QUESTION)).toHaveLength(1);
      }

      it("asks again about strokes made while the question was open", async () => {
        await draftAndLeave();
        await draw(0, ["a", "b"]);
        await press(QUESTION, "Quit");
        await pass(300);
        expect([dialogs(QUESTION).length, log.includes("exit 0")]).toEqual([1, false]);
        await press(QUESTION, "Quit");
        await pass(300);
        expect([allDialogs(), log.at(-1)]).toEqual([0, "exit 0"]);
      }, APP_TIMEOUT);

      it("asks once when nothing was drawn meanwhile, also when only the view moved", async () => {
        await draftAndLeave();
        await draw(0, ["a"], { scrollX: 40 });
        await press(QUESTION, "Quit");
        await pass(300);
        expect([allDialogs(), log]).toEqual([0, ["show", "focus", "exit 0"]]);
      }, APP_TIMEOUT);
    });

    describe("by the restart of an update", () => {
      const OFFER = "Update available";
      const INSTALL = "Install and restart";
      async function offerUpdate() {
        offered = true;
        await pick((item) => item.id === "check-updates");
        offered = false;
        expect(dialogs(OFFER)).toHaveLength(1);
      }
      const progressShown = () => dialogs(OFFER)[0]?.querySelector('[data-testid="update-progress-copy"]') != null;

      it("asks before the download; Cancelar downloads nothing and keeps the offer", async () => {
        await mount();
        await openDraft(0, "only in memory");
        await offerUpdate();
        await press(OFFER, INSTALL);
        expect(dialogs(QUESTION)).toHaveLength(1);
        expect(log).not.toContain("download");

        await press(QUESTION, "Cancel");
        await vi.advanceTimersByTimeAsync(3_000);
        expect(log.filter((step) => /download|install|restart/.test(step))).toEqual([]);
        expect(dialogs(OFFER)).toHaveLength(1);
        expect(progressShown()).toBe(false);

        // The offer that stayed still works, and nothing asks again.
        await press(OFFER, INSTALL);
        await press(QUESTION, "Quit");
        expect(log).toContain("download");
        download.resolve(91);
        install.resolve();
        await settleApp();
        await vi.advanceTimersByTimeAsync(3_000);
        expect(dialogs(QUESTION)).toHaveLength(0);
        expect(log.filter((step) => /download|install|restart/.test(step))).toEqual(["download", "install", "restart"]);
      }, APP_TIMEOUT);

      it("asks nothing without a draft, and writes the last changes before it installs", async () => {
        await mount("one.excalidraw");
        await offerUpdate();
        await press(OFFER, INSTALL);
        await vi.advanceTimersByTimeAsync(300);
        expect(log).toContain("download");
        expect(dialogs(QUESTION)).toHaveLength(0);
        const guest = document.querySelector('[data-pane-index="1"] z-frame') as unknown as { save: (scene: unknown) => Promise<unknown> };
        await guest.save({ elements: [box("one"), box("last")] });
        type(0, "late ");
        download.resolve(91);
        await settleApp();
        await vi.advanceTimersByTimeAsync(300);
        // Windows ends the process inside the install: the disk must be ready by then.
        const until = log.slice(0, log.indexOf("install"));
        expect(until).toEqual(expect.arrayContaining([`write ${NOTES}`, `write ${DRAWING}`]));
        expect(disk.get(NOTES)).toBe("late alpha");
        install.resolve();
        await settleApp();
        await vi.advanceTimersByTimeAsync(3_000);
        expect(log.at(-1)).toBe("restart");
      }, APP_TIMEOUT);

      it("stops before the install when a write hangs for two seconds, and keeps the offer", async () => {
        await mount();
        await offerUpdate();
        await press(OFFER, INSTALL);
        type(0, "stuck ");
        held.set("write_file", new Promise(() => {}));
        download.resolve(91);
        await settleApp();
        await vi.advanceTimersByTimeAsync(1_900);
        expect(progressShown()).toBe(true);
        await vi.advanceTimersByTimeAsync(150);
        await settleApp();
        expect(log).not.toContain("install");
        expect([dialogs(OFFER).length, progressShown()]).toEqual([1, false]);
        expect(editorOf(0).state.doc.toString()).toBe("stuck alpha");
      }, APP_TIMEOUT);

      it("keeps text typed during the download over a file that changed: nothing is installed", async () => {
        await mount();
        await offerUpdate();
        await press(OFFER, INSTALL);
        type(0, "late ");
        disk.set(NOTES, "newer");
        download.resolve(91);
        install.resolve();
        await settleApp();
        await vi.advanceTimersByTimeAsync(3_000);
        expect(log.filter((step) => /write|install|restart/.test(step))).toEqual([]);
        expect([dialogs(OFFER).length, progressShown()]).toEqual([1, false]);
        expect([disk.get(NOTES), editorOf(0).state.doc.toString()]).toEqual(["newer", "late alpha"]);
      }, APP_TIMEOUT);

      it("writes the text typed before the click ahead of the download", async () => {
        await mount();
        type(0, "early ");
        await offerUpdate();
        await press(OFFER, INSTALL);
        expect(log.filter((step) => /write|download/.test(step))).toEqual([`write ${NOTES}`, "download"]);
        expect(disk.get(NOTES)).toBe("early alpha");
      }, APP_TIMEOUT);

      it("keeps a draft made during the download: nothing is installed and the offer comes back", async () => {
        await mount();
        await openDraft(0, "accepted");
        await offerUpdate();
        await press(OFFER, INSTALL);
        await press(QUESTION, "Quit");
        expect(log).toContain("download");
        await openDraft(0, "made meanwhile");
        download.resolve(91);
        install.resolve();
        await settleApp();
        await vi.advanceTimersByTimeAsync(3_000);
        expect(log.filter((step) => /install|restart/.test(step))).toEqual([]);
        expect(dialogs(QUESTION)).toHaveLength(0);
        expect(dialogs(OFFER)).toHaveLength(1);
        expect(progressShown()).toBe(false);
        expect(editorOf(0).state.doc.toString()).toBe("made meanwhile");
        // The app can still be left, and asks about it.
        await leave("tray");
        expect(dialogs(QUESTION)).toHaveLength(1);
      }, APP_TIMEOUT);

      describe("with a drawing the disk refuses (MRK-199)", () => {
        async function askedBeforeDownload() {
          await mount("one.excalidraw");
          await offerUpdate();
          refuse(DRAWING);
          await draw(1, ["one", "last"]);
          await press(OFFER, INSTALL);
          await tried();
          expect(dialogs(FILES)[0]!.textContent).toContain(filesText("one.excalidraw"));
          expect(log).not.toContain("download");
        }

        it("asks before the download, and does not write the accepted one behind the person", async () => {
          await askedBeforeDownload();
          await press(FILES, "Quit");
          await pass(300);
          expect(log).toContain("download");
          held.clear();
          // Longer than every wait of the queue.
          await pass(10_000);
          download.resolve(91);
          install.resolve();
          await pass(3_000);
          expect(log.filter(isStep)).toEqual(["download", "install", "restart"]);
          expect(drawn()).toEqual(["one"]);
        }, APP_TIMEOUT);

        it("Cancelar downloads nothing, and the drawing is saved after all", async () => {
          await askedBeforeDownload();
          held.clear();
          await press(FILES, "Cancel");
          await pass(1_000);
          expect([log.filter(isStep), drawn()]).toEqual([[`write ${DRAWING}`], ["one", "last"]]);
        }, APP_TIMEOUT);

        it("an accepted one is saved after all when the download fails", async () => {
          await askedBeforeDownload();
          await press(FILES, "Quit");
          await pass(300);
          held.clear();
          download.reject(new Error("no network"));
          await pass(1_000);
          expect([log.filter(isStep), drawn()]).toEqual([["download", `write ${DRAWING}`], ["one", "last"]]);
        }, APP_TIMEOUT);

        it("Cancelar in a question that is open when the install starts writes nothing: the app restarts", async () => {
          await askedBeforeDownload();
          await press(FILES, "Quit");
          await pass(300);
          await leave("tray");
          await tried();
          expect(dialogs(FILES)).toHaveLength(1);
          download.resolve(91);
          await pass(300);
          expect(log).toContain("install");
          held.clear();
          await press(FILES, "Cancel");
          await pass(3_000);
          expect(log.filter(isStep)).toEqual(["download", "install"]);
          expect(drawn()).toEqual(["one"]);
        }, APP_TIMEOUT);

        it("one refused after the download stops the install, and is saved when the disk works again", async () => {
          await mount("one.excalidraw");
          await offerUpdate();
          await press(OFFER, INSTALL);
          await pass(300);
          refuse(DRAWING);
          await draw(1, ["one", "last"]);
          download.resolve(91);
          install.resolve();
          await pass(1_000);
          expect(log.filter(isStep)).toEqual(["download"]);
          // No question told about it.
          await press(FAILED, "OK");
          held.clear();
          await pass(6_000);
          expect([log.filter(isStep), drawn()]).toEqual([["download", `write ${DRAWING}`], ["one", "last"]]);
        }, APP_TIMEOUT);
      });

      it("does not let a Quit stop the install once it started", async () => {
        await mount();
        await openDraft(0, "accepted");
        await offerUpdate();
        await press(OFFER, INSTALL);
        await press(QUESTION, "Quit");
        // This question is open when the install starts.
        await leave("tray");
        expect(dialogs(QUESTION)).toHaveLength(1);
        download.resolve(91);
        await settleApp();
        await vi.advanceTimersByTimeAsync(300);
        expect(log).toContain("install");
        await press(QUESTION, "Quit");
        await leave("menu");
        // The app restarts whatever the answer is: there is nothing to ask.
        expect(dialogs(QUESTION)).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(3_000);
        expect(log).not.toContain("exit 0");
        install.resolve();
        await settleApp();
        await vi.advanceTimersByTimeAsync(3_000);
        expect(log.at(-1)).toBe("restart");
      }, APP_TIMEOUT);

      it("a Quit while the question of the update is open does not open a second one", async () => {
        await mount();
        await openDraft(0, "only in memory");
        await offerUpdate();
        await press(OFFER, INSTALL);
        await leave("tray");
        await vi.advanceTimersByTimeAsync(3_000);
        expect(dialogs(QUESTION)).toHaveLength(1);
        expect(log).not.toContain("exit 0");
        await press(QUESTION, "Quit");
        expect(log).toContain("download");
        expect(log).not.toContain("exit 0");
      }, APP_TIMEOUT);
    });

    it("writes the file open in both panes when only one of them has new text", async () => {
      await mount("alpha.md");
      type(0, "typed ");
      await focusPane(1);
      await leave("tray");
      await vi.advanceTimersByTimeAsync(300);
      expect(log).toEqual([`write ${NOTES}`, "exit 0"]);
      expect(disk.get(NOTES)).toBe("typed alpha");
    }, APP_TIMEOUT);

    it("writes the last one typed of two unsaved texts of one file when neither is the active document, and asks about the other", async () => {
      await mount("alpha.md");
      type(0, "left ");
      await focusPane(1);
      type(1, "right ");
      await openDraft(1, "");
      await leave("tray");
      expect(dialogs(FILES)[0]!.textContent).toContain(filesText("alpha.md"));
      await press(FILES, "Quit");
      await vi.advanceTimersByTimeAsync(3_000);
      expect(log).toEqual([`write ${NOTES}`, "show", "focus", "exit 0"]);
      expect(disk.get(NOTES)).toBe("right alpha");
    }, APP_TIMEOUT);

    it("writes once a file whose two panes hold the same unsaved text", async () => {
      await mount("alpha.md");
      type(0, "same ");
      type(1, "same ");
      await openDraft(0, "");
      await focusPane(1);
      await openDraft(1, "");
      await leave("tray");
      expect(log).toEqual([`write ${NOTES}`, "exit 0"]);
      expect(disk.get(NOTES)).toBe("same alpha");
    }, APP_TIMEOUT);

    it("writes the active text of a file whose other pane holds another unsaved one, and asks about that one", async () => {
      await mount("alpha.md");
      type(0, "left ");
      await focusPane(1);
      type(1, "right ");
      await leave("tray");
      await vi.advanceTimersByTimeAsync(300);
      expect(log).toEqual([`write ${NOTES}`, "show", "focus"]);
      expect(dialogs(FILES)[0]!.textContent).toContain(filesText("alpha.md"));
      await press(FILES, "Quit");
      await vi.advanceTimersByTimeAsync(300);
      expect(log.at(-1)).toBe("exit 0");
      expect(disk.get(NOTES)).toBe("right alpha");
    }, APP_TIMEOUT);

    /** Both panes with the editor and the preview, where the autosave works. */
    async function mountEditing(right?: string) {
      await mount(right);
      for (const index of [1, 0]) {
        await focusPane(index);
        await pick((item) => item.id === "mode-split");
      }
      await vi.advanceTimersByTimeAsync(1_500);
      log.length = 0;
    }

    it("asks nothing when both panes hold the same unsaved text and it was written", async () => {
      await mount("alpha.md");
      type(0, "same ");
      await focusPane(1);
      type(1, "same ");
      await leave("tray");
      await vi.advanceTimersByTimeAsync(300);
      expect(log).toEqual([`write ${NOTES}`, "exit 0"]);
      expect(disk.get(NOTES)).toBe("same alpha");
    }, APP_TIMEOUT);

    it("names only the file that hangs, not the one both panes have already saved", async () => {
      await mount("alpha.md");
      await openTreeFile(0, "beta.md");
      type(0, "beta typed ");
      await showTab(0, "alpha.md");
      type(0, "same ");
      await focusPane(1);
      type(1, "same ");
      const answer = invoke.getMockImplementation()!;
      invoke.mockImplementation((command, args) =>
        command === "read_file" && args.path === OTHER ? new Promise(() => {}) : answer(command, args));
      await leave("tray");
      await vi.advanceTimersByTimeAsync(2_100);
      await settleApp();
      expect(disk.get(NOTES)).toBe("same alpha");
      expect(dialogs(FILES)[0]!.textContent).toContain(filesText("beta.md"));
    }, APP_TIMEOUT);

    it("a Quit that could not ask leaves the autosave working", async () => {
      await mountEditing();
      type(0, "typed ");
      const refused = Promise.reject("busy");
      refused.catch(() => {});
      held.set("write_file", refused);
      const other = confirm({ title: "Another question" });
      await settleApp();
      await leave("tray");
      expect(dialogs(FILES)).toHaveLength(0);
      held.delete("write_file");
      await vi.advanceTimersByTimeAsync(1_500);
      expect(disk.get(NOTES)).toBe("typed alpha");
      await press("Another question", "Cancel");
      expect(await other).toBe(false);
    }, APP_TIMEOUT);

    it("asks again about the text of the other pane after Cancelar, and never writes it", async () => {
      await mount("alpha.md");
      type(0, "left ");
      await focusPane(1);
      type(1, "right ");
      await leave("tray");
      await press(FILES, "Cancel");
      await leave("tray");
      await vi.advanceTimersByTimeAsync(300);
      expect(dialogs(FILES)).toHaveLength(1);
      expect(disk.get(NOTES)).toBe("right alpha");
    }, APP_TIMEOUT);

    it("does not write the active text over the one the other pane saved after it: the last one typed is written", async () => {
      await mountEditing("alpha.md");
      type(0, "old ");
      await focusPane(1);
      type(1, "new ");
      await vi.advanceTimersByTimeAsync(1_500);
      expect(disk.get(NOTES)).toBe("new alpha");
      type(1, "more ");
      await focusPane(0);
      await leave("tray");
      await vi.advanceTimersByTimeAsync(300);
      expect(dialogs(FILES)).toHaveLength(1);
      expect(log.filter((entry) => entry.startsWith("write "))).toEqual([`write ${NOTES}`, `write ${NOTES}`]);
      expect(disk.get(NOTES)).toBe("more new alpha");
    }, APP_TIMEOUT);

    it("the split closes while a save of its tab runs, and more was typed: it is all saved, with no notice", async () => {
      await mountEditing("beta.md");
      await focusPane(1);
      const slow = Promise.withResolvers<void>();
      held.set("write_file", slow.promise);
      type(1, "first ");
      await vi.advanceTimersByTimeAsync(1_100);
      held.delete("write_file");
      type(1, "more ");
      await settleApp();
      Array.from(document.querySelectorAll<HTMLElement>("button")).find((el) => /split editor/i.test(el.getAttribute("aria-label") ?? el.title))!.click();
      await settleApp();
      expect(document.querySelectorAll("[data-pane-index]")).toHaveLength(1);
      slow.resolve();
      await vi.advanceTimersByTimeAsync(3_000);
      await showTab(0, "beta.md");
      expect(disk.get(OTHER)).toBe("more first beta");
      expect(document.querySelector('[data-slot="pane-notice"]')).toBeNull();
    }, APP_TIMEOUT);

    it("after Cancelar the autosave still works for the other files", async () => {
      await mountEditing();
      type(0, "old ");
      disk.set(NOTES, "newer, from another program");
      await leave("tray");
      await press(FILES, "Cancel");
      await focusPane(1);
      type(1, "typed ");
      await vi.advanceTimersByTimeAsync(1_500);
      expect(disk.get(OTHER)).toBe("typed beta");
      expect(disk.get(NOTES)).toBe("newer, from another program");
    }, APP_TIMEOUT);

    it("after Cancelar the autosave comes back when the text changes, also back to what it was", async () => {
      await mountEditing();
      type(0, "old ");
      const refused = Promise.reject("busy");
      refused.catch(() => {});
      held.set("write_file", refused);
      await leave("tray");
      await vi.advanceTimersByTimeAsync(300);
      await press(FILES, "Cancel");
      held.delete("write_file");
      type(0, "x");
      await vi.advanceTimersByTimeAsync(3_000);
      expect(disk.get(NOTES)).toBe("xold alpha");
      editorOf(0).dispatch({ changes: { from: 0, to: 1, insert: "" } });
      flush();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(disk.get(NOTES)).toBe("old alpha");
    }, APP_TIMEOUT);

    it("writes the text typed while a drawing is being saved", async () => {
      await mount("one.excalidraw");
      await leave("tray");
      await vi.advanceTimersByTimeAsync(50);
      expect(log).not.toContain("exit 0");
      type(0, "late ");
      await vi.advanceTimersByTimeAsync(300);
      await settleApp();
      expect(dialogs(FILES)).toHaveLength(0);
      expect(disk.get(NOTES)).toBe("late alpha");
      expect(log.at(-1)).toBe("exit 0");
    }, APP_TIMEOUT);

    it("can still quit after another dialog took the place of the question", async () => {
      await mount("one.excalidraw");
      await openDraft(0, "only in memory");
      const write = Promise.withResolvers<void>();
      held.set("write_file", write.promise);
      const guest = document.querySelector('[data-pane-index="1"] z-frame') as unknown as { save: (scene: unknown) => Promise<unknown> };
      await guest.save({ elements: [box("one"), box("last")] });
      await leave("tray");
      await vi.advanceTimersByTimeAsync(2_100);
      await settleApp();
      // The drawing is in the question too: its write did not end.
      expect(dialogs(FILES)).toHaveLength(1);
      void confirm({ title: "Another question" });
      await settleApp();
      expect(dialogs(FILES)).toHaveLength(0);
      write.reject("The network path was not found");
      await press("Another question", "Cancel");
      held.delete("write_file");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(log).not.toContain("exit 0");
      await leave("tray");
      await vi.advanceTimersByTimeAsync(5_000);
      await settleApp();
      expect(dialogs(QUESTION)).toHaveLength(1);
    }, APP_TIMEOUT);

    it("knows one file opened through a folder and through its parent", async () => {
      const inner = `${workspace}/sub`;
      const path = `${inner}/a.md`;
      disk.set(path, "base");
      const [left, right] = [persistedTab(workspace, "sub/a.md"), persistedTab(inner, "a.md")];
      localStorage.setItem(layoutKey, JSON.stringify({ paneCount: 2, activePaneIndex: 0 }));
      setOpenRoots([workspace, inner].map((root) => ({ id: root, path: root })));
      setTabSession({ tabs: [left], activeTabId: left.id }, sessionKey);
      setTabSession({ tabs: [right], activeTabId: right.id }, "markdraw-tab-session-pane-1");
      await mountApp({
        answer: (command, args) => command === "read_dir" && args.path === inner
          ? Promise.resolve([{ kind: "file", name: "a.md", path: "a.md" }])
          : answerSystem(command, args),
        transformCallback: (callback) => callbacks.push(callback),
      });
      await vi.advanceTimersByTimeAsync(20);
      await settleApp();
      await systemReady();
      type(0, "left ");
      await focusPane(1);
      type(1, "right ");
      await leave("tray");
      await vi.advanceTimersByTimeAsync(300);
      expect(log).toEqual([`write ${path}`, "show", "focus"]);
      expect(disk.get(path)).toBe("right base");
      expect(dialogs(FILES)).toHaveLength(1);
    }, APP_TIMEOUT);

    it("asks once and ends once, also when Quit comes again while the window shows or the text is written", async () => {
      await mount();
      await openDraft(0, "only in memory");
      const showing = Promise.withResolvers<void>();
      held.set("show_main_window", showing.promise);
      await leave("tray");
      await leave("menu");
      showing.resolve();
      await settleApp();
      expect(document.querySelectorAll('[role="alertdialog"]')).toHaveLength(1);
      type(1, "late ");
      const write = Promise.withResolvers<void>();
      held.set("write_file", write.promise);
      await press(QUESTION, "Quit");
      await leave("tray");
      expect(log).not.toContain("exit 0");
      write.resolve();
      await settleApp();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(dialogs(QUESTION)).toHaveLength(0);
      expect(log.filter((step) => step === "exit 0")).toHaveLength(1);
    }, APP_TIMEOUT);

    it("does not write the text of a pane that shows another file than its tab", async () => {
      const { state, paneManager, folder } = fixture();
      const pane = paneManager.activePane();
      openDocument(pane, alpha, "alpha");
      pane.setEditorContent("typed alpha");
      pane.setSelectedFile(beta);
      flush();
      invoke.mockImplementation(async (command) => (command === "read_file" ? "alpha" : undefined));
      const ask = vi.fn(async (_losses: Losses) => false);
      const { quit } = createQuit({
        panes: () => state.paneManager.panes(), activePane: () => paneManager.activePane(),
        scratchHasContent: () => false, rootPathOf: (rootId) => rootId, rootNameOf: (rootId) => rootId, disk: folder.documentDisk,
        ask, isDialogOpen: () => false, showWindow: async () => {}, isInstalling: () => false, exit: async () => {},
      });
      await quit();
      expect(calls("write_file")).toEqual([]);
      expect(ask.mock.calls.map(([{ drafts, files }]) => [drafts, files.map(({ fileName }) => fileName)])).toEqual([[false, ["alpha.md"]]]);
      // Control: the same text is written once the pane shows the tab's file.
      pane.setSelectedFile(alpha);
      flush();
      await quit();
      expect(calls("write_file")).toEqual([{ path: `${workspace}/alpha.md`, content: "typed alpha" }]);
      expect(ask).toHaveBeenCalledTimes(1);
    }, APP_TIMEOUT);

    it("leaves another open question alone: the window is shown and nothing quits", async () => {
      await mount();
      await openDraft(0, "only in memory");
      document.querySelector<HTMLElement>('[data-pane-index="0"] .tab-bar-item-active .tab-bar-item-close')!.click();
      await settleApp();
      expect(dialogs("Save draft?")).toHaveLength(1);
      await leave("tray");
      await vi.advanceTimersByTimeAsync(3_000);
      expect(dialogs("Save draft?")).toHaveLength(1);
      expect(dialogs(QUESTION)).toHaveLength(0);
      expect(log).toEqual(["show", "focus"]);
      await press("Save draft?", "Cancel");
      await leave("tray");
      expect(dialogs(QUESTION)).toHaveLength(1);
    }, APP_TIMEOUT);

    it.each([
      { platform: "MacIntel", text: "Quit Markdraw", accelerator: "CmdOrCtrl+Q" },
      { platform: "Win32", text: "&Exit", accelerator: undefined },
      { platform: "Linux x86_64", text: "&Quit", accelerator: undefined },
    ])("shows the text and the shortcut of the system's own Quit on $platform", async ({ platform, text, accelerator }) => {
      vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
      await mount();
      const quit = items.filter((item) => /quit|exit/i.test(item.text ?? "") && item.id !== "tray-quit");
      expect(quit.map((item) => [item.text, item.accelerator])).toEqual([[text, accelerator]]);
      expect(items.filter((item) => item.item === "Quit")).toEqual([]);
    }, APP_TIMEOUT);
  });
});

describe("desktop document transitions in Solid 2", () => {
  it("autosaves alpha.md through write_file after closing the active beta.md tab", async () => {
    const { actions, folder, paneManager, watcher } = fixture();
    expect(await folder.openFolderPath(workspace)).toBe(true);
    const pane = paneManager.activePane();
    const alphaId = openDocument(pane, alpha, "Alpha buffer");
    pane.tabs.updateTabContent(alphaId, { includePaths: ["includes/alpha.md"] });
    flush();
    const betaId = openDocument(pane, beta, "Beta buffer");
    watcher.setTarget({ filePath: `${workspace}/beta.md`, includePaths: [], rootPath: workspace });
    await watcher.start();

    actions.closeTabs(pane, [betaId]);
    flush();
    pane.setEditorContent("Edited Alpha buffer");
    flush();
    await vi.advanceTimersByTimeAsync(1000);

    expect(calls("write_file")).toEqual([{ path: `${workspace}/alpha.md`, content: "Edited Alpha buffer" }]);
    expect(calls("watch_paths").at(-1)).toEqual({
      paths: [`${workspace}/alpha.md`, `${workspace}/includes/alpha.md`],
    });
    expect(pane.tabs.activeTabId()).toBe(alphaId);
    expect(pane.selectedFile()).toEqual(alpha);
  });

  it("moves a working buffer into a newly created pane", async () => {
    const { actions, folder, paneManager } = fixture();
    expect(await folder.openFolderPath(workspace)).toBe(true);
    const source = paneManager.activePane();
    const id = openDocument(source, alpha, "Saved Alpha");
    source.setEditorContent("Unsaved Alpha");
    flush();

    actions.moveTab(id, 0);
    flush();

    const target = paneManager.panes()[1]!;
    expect(paneManager.activePane()).toBe(target);
    expect(target.tabs.getActiveTab()).toMatchObject({
      id, editorContent: "Unsaved Alpha", savedContent: "Saved Alpha", editorMode: "split",
    });
    expect(target.selectedFile()).toEqual(alpha);
    expect(target.editorContent()).toBe("Unsaved Alpha");
    expect(source.tabs.tabs()).toEqual([]);
    expect(source.selectedFile()).toBeNull();
  });

  it("moves between existing panes without overwriting either sibling's cache", async () => {
    const { actions, folder, paneManager } = fixture();
    expect(await folder.openFolderPath(workspace)).toBe(true);
    const source = paneManager.activePane();
    const siblingId = openDocument(source, beta, "Source Beta");
    const id = openDocument(source, alpha, "Source Alpha");
    const target = paneManager.splitFromActive()!;
    flush();
    const targetSiblingId = openDocument(target, alpha, "Other Alpha");
    target.setEditorContent("Other Alpha live");
    flush();
    paneManager.setActivePane(0);
    flush();

    actions.moveTab(id, 0);
    flush();

    expect(target.tabs.getActiveTab()).toMatchObject({ filePath: "alpha.md", editorContent: "Source Alpha" });
    expect(target.tabs.activeTabId()).not.toBe(targetSiblingId);
    expect(target.tabs.getTab(targetSiblingId)?.editorContent).toBe("Other Alpha live");
    expect(target.editorContent()).toBe("Source Alpha");
    expect(target.selectedFile()).toEqual(alpha);
    expect(source.tabs.activeTabId()).toBe(siblingId);
    expect(source.editorContent()).toBe("Source Beta");
    expect(source.selectedFile()).toEqual(beta);
  });

  it("persists the split, focus and collapse before Solid publishes the signals", () => {
    const manager = createPaneManager();
    const second = manager.splitFromActive();
    expect(JSON.parse(localStorage.getItem(layoutKey)!)).toEqual({ paneCount: 2, activePaneIndex: 1 });
    flush();
    expect(manager.activePane()).toBe(second);

    manager.setActivePane(0);
    expect(JSON.parse(localStorage.getItem(layoutKey)!)).toEqual({ paneCount: 2, activePaneIndex: 0 });
    flush();
    manager.setActivePane(1);
    flush();

    manager.collapseRightPane();
    expect(JSON.parse(localStorage.getItem(layoutKey)!)).toEqual({ paneCount: 1, activePaneIndex: 0 });
    flush();
    expect(manager.activePane()).toBe(manager.panes()[0]);
  });

  it("keeps the collapsed pane's debounced write from bringing its session key back", async () => {
    const manager = createPaneManager();
    const right = manager.splitFromActive()!;
    flush();
    openDocument(right, alpha, "Right Alpha");
    const rightKey = "markdraw-tab-session-pane-1";

    manager.collapseRightPane();
    flush();
    right.tabs.persistSession();
    await vi.advanceTimersByTimeAsync(501);
    expect(localStorage.getItem(rightKey)).toBeNull();

    // A pane split again afterwards owns the key and saves normally.
    const again = manager.splitFromActive()!;
    flush();
    openDocument(again, beta, "Again Beta");
    await vi.advanceTimersByTimeAsync(501);
    expect(JSON.parse(localStorage.getItem(rightKey)!)).toMatchObject({ tabs: [{ filePath: "beta.md" }] });
  });

  it("opens nothing and writes nothing for a pane collapsed before its folder finished reopening", async () => {
    const rightKey = "markdraw-tab-session-pane-1";
    const saved = {
      id: `${workspace}::beta.md`, filePath: "beta.md", rootId: workspace,
      fileName: "beta.md", isPinned: true, editorMode: "edit" as const,
    };
    localStorage.setItem(layoutKey, JSON.stringify({ paneCount: 2, activePaneIndex: 0 }));
    setTabSession({ tabs: [saved], activeTabId: saved.id }, rightKey);
    const manager = createPaneManager();
    const right = manager.panes()[1];
    const restore = createSessionRestore(right, () => beta);

    manager.collapseRightPane();
    flush();

    expect(restore.rootsChanged([workspace])).toBeNull();
    expect(restore.settle([workspace])).toBeNull();
    flush();
    expect(right.tabs.tabs()).toEqual([]);
    await vi.advanceTimersByTimeAsync(501);
    expect(localStorage.getItem(rightKey)).toBeNull();
  });

  it("does not settle an activation for a pane collapsed after its tabs were restored", async () => {
    const rightKey = "markdraw-tab-session-pane-1";
    const saved = {
      id: `${workspace}::beta.md`, filePath: "beta.md", rootId: workspace,
      fileName: "beta.md", isPinned: true, editorMode: "edit" as const,
    };
    localStorage.setItem(layoutKey, JSON.stringify({ paneCount: 2, activePaneIndex: 0 }));
    setTabSession({ tabs: [saved], activeTabId: saved.id }, rightKey);
    const manager = createPaneManager();
    const right = manager.panes()[1];
    const restore = createSessionRestore(right, () => beta);
    expect(restore.rootsChanged([workspace])).toBeNull();
    flush();
    expect(right.tabs.tabs().map(({ id }) => id)).toEqual([saved.id]);

    manager.collapseRightPane();
    flush();

    expect(restore.settle([workspace])).toBeNull();
    await vi.advanceTimersByTimeAsync(501);
    expect(localStorage.getItem(rightKey)).toBeNull();
  });

  describe("a saved tab renamed during the restore", () => {
    const paneKey = "markdraw-tab-session-pane-0";
    const savedTab = (name: string) => ({
      id: `${workspace}::${name}`, filePath: name, rootId: workspace,
      fileName: name, isPinned: true, editorMode: "edit" as const,
    });
    const entryFor = (name: string): FSEntry => ({ ...beta, name, path: name });

    it("writes and activates the new id, however many times the tab was renamed", async () => {
      const first = savedTab("alpha.md");
      const second = savedTab("beta.md");
      setTabSession({ tabs: [first, second], activeTabId: second.id }, paneKey);
      const store = createPaneManager().panes()[0];
      const restore = createSessionRestore(store, (path) => entryFor(path));
      expect(restore.rootsChanged([workspace])).toBeNull();
      flush();

      const once = store.tabs.updateTabFile(second.id, "once.md", "once.md", workspace)!;
      flush();
      const twice = store.tabs.updateTabFile(once.id, "twice.md", "twice.md", workspace)!;
      flush();
      // Another folder opens afterwards: the snapshot is held again with the old id.
      expect(restore.rootsChanged([workspace, "/other"])).toBeNull();
      await vi.advanceTimersByTimeAsync(501);
      expect(JSON.parse(localStorage.getItem(paneKey)!)).toMatchObject({ activeTabId: twice.id });
      expect(store.tabs.resolveTabId(second.id)).toBe(twice.id);
      expect(store.tabs.resolveTabId(once.id)).toBe(twice.id);

      expect(restore.settle([workspace, "/other"])).toBe(twice.id);
    });

    it("leaves an id that was never renamed alone, and the saved active tab with it", async () => {
      const first = savedTab("alpha.md");
      const second = savedTab("beta.md");
      setTabSession({ tabs: [first, second], activeTabId: second.id }, paneKey);
      const store = createPaneManager().panes()[0];
      const restore = createSessionRestore(store, (path) => entryFor(path));
      restore.rootsChanged([workspace]);
      flush();

      store.tabs.updateTabFile(first.id, "other.md", "other.md", workspace);
      flush();
      expect(store.tabs.resolveTabId(second.id)).toBe(second.id);
      await vi.advanceTimersByTimeAsync(501);
      expect(JSON.parse(localStorage.getItem(paneKey)!)).toMatchObject({ activeTabId: second.id });
      expect(restore.settle([workspace])).toBe(second.id);
    });

    it("does not follow a rename that the store refused", async () => {
      const first = savedTab("alpha.md");
      const second = savedTab("beta.md");
      setTabSession({ tabs: [first, second], activeTabId: second.id }, paneKey);
      const store = createPaneManager().panes()[0];
      const restore = createSessionRestore(store, (path) => entryFor(path));
      restore.rootsChanged([workspace]);
      flush();

      // alpha.md is taken: the store keeps beta.md as it is.
      expect(store.tabs.updateTabFile(second.id, "alpha.md", "alpha.md", workspace)).toBeUndefined();
      expect(store.tabs.resolveTabId(second.id)).toBe(second.id);
      expect(restore.settle([workspace])).toBe(second.id);
    });
  });

  it("publishes the empty MCP snapshot before stopping the last root's watcher", async () => {
    const { folder, rootPaths, state, watcher } = fixture();
    expect(await folder.openFolderPath(workspace)).toBe(true);
    // With no open tab, a selection change cannot stop the watcher for us.
    watcher.setTarget({ filePath: `${workspace}/alpha.md`, includePaths: [], rootPath: workspace });
    await watcher.start();

    await folder.handleCloseRoot(workspace);

    expect(calls("mcp_set_roots")).toEqual([
      { roots: [] },
      { roots: [{ path: workspace, name: "workspace" }] },
      { roots: [] },
    ]);
    expect(invoke.mock.calls.slice(-3).map(([command]) => command)).toEqual([
      "mcp_set_roots", "plugin:event|unlisten", "stop_watching",
    ]);
    expect(rootPaths().size).toBe(0);
    expect(state.roots().has(workspace)).toBe(false);
  });

  it.each(["focus change", "last root close"])("unsubscribes the delayed watcher registration after a %s", async (route) => {
    const { folder, paneManager, rootPaths, watcher } = fixture();
    expect(await folder.openFolderPath(workspace)).toBe(true);
    const registration = Promise.withResolvers<number>();
    invoke.mockImplementation(async (command) => {
      if (command === "plugin:event|listen") return registration.promise;
    });
    let starting: Promise<void> | undefined;
    try {
      if (route === "focus change") {
        openDocument(paneManager.activePane(), alpha, "Loaded Alpha");
        paneManager.splitFromActive();
        flush();
        paneManager.setActivePane(0);
        flush();
      } else {
        watcher.setTarget({ filePath: `${workspace}/alpha.md`, includePaths: [], rootPath: workspace });
        starting = watcher.start();
      }
      expect(calls("plugin:event|listen")).toHaveLength(1);
      expect(calls("watch_paths")).toEqual([]);

      if (route === "focus change") {
        paneManager.setActivePane(1);
        flush();
      } else {
        await folder.handleCloseRoot(workspace);
        expect(rootPaths().has(workspace)).toBe(false);
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(calls("stop_watching")).toHaveLength(1);
      expect(calls("plugin:event|unlisten")).toEqual([]);

      registration.resolve(42);
      await starting;
      await vi.advanceTimersByTimeAsync(0);

      expect(calls("watch_paths")).toEqual([]);
      expect(calls("plugin:event|unlisten")).toEqual([{ event: "fs-change", eventId: 42 }]);
      expect(invoke.mock.calls.slice(-2).map(([command]) => command)).toEqual([
        "stop_watching", "plugin:event|unlisten",
      ]);
    } finally {
      registration.resolve(42);
      await starting;
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  it("publishes a changed target only when the current watcher registration is ready", async () => {
    const { watcher } = fixture();
    const oldRegistration = Promise.withResolvers<number>();
    const newRegistration = Promise.withResolvers<number>();
    const registrations = [oldRegistration.promise, newRegistration.promise];
    invoke.mockImplementation(async (command) => {
      if (command === "plugin:event|listen") return registrations.shift();
    });
    watcher.setTarget({ filePath: `${workspace}/alpha.md`, includePaths: [], rootPath: workspace });
    const oldStart = watcher.start();
    await watcher.stop();
    const newStart = watcher.start();
    try {
      watcher.setTarget({ filePath: `${workspace}/beta.md`, includePaths: [], rootPath: workspace });
      expect(calls("watch_paths")).toEqual([]);

      newRegistration.resolve(22);
      await newStart;
      expect(calls("watch_paths")).toEqual([{ paths: [`${workspace}/beta.md`] }]);

      oldRegistration.resolve(21);
      await oldStart;
      expect(calls("watch_paths")).toEqual([{ paths: [`${workspace}/beta.md`] }]);
      expect(calls("plugin:event|unlisten")).toEqual([{ event: "fs-change", eventId: 21 }]);

      await watcher.stop();
      expect(calls("plugin:event|unlisten").map(({ eventId }) => eventId)).toEqual([21, 22]);
    } finally {
      oldRegistration.resolve(21);
      newRegistration.resolve(22);
      await Promise.all([oldStart, newStart]);
    }
  });

  it.each(["watch_paths", "stop_watching"] as const)(
    "keeps the focused document in the native holder when an older %s is delayed",
    async (delayedCommand) => {
      const { folder, paneManager } = fixture();
      expect(await folder.openFolderPath(workspace)).toBe(true);
      const { response, applied } = mockWatcherHolder(delayedCommand);
      const alphaPath = `${workspace}/alpha.md`;
      const betaPath = `${workspace}/beta.md`;
      openDocument(paneManager.activePane(), alpha, "Loaded Alpha");
      const right = paneManager.splitFromActive()!;
      flush();
      if (delayedCommand === "watch_paths") openDocument(right, beta, "Loaded Beta");
      try {
        paneManager.setActivePane(0);
        flush();
        await vi.advanceTimersByTimeAsync(0);
        expect(calls("watch_paths")).toEqual([{ paths: [alphaPath] }]);

        paneManager.setActivePane(1);
        flush();
        await vi.advanceTimersByTimeAsync(0);
        if (delayedCommand === "stop_watching") {
          expect(calls("stop_watching")).toHaveLength(1);
          paneManager.setActivePane(0);
          flush();
          await vi.advanceTimersByTimeAsync(0);
        }
        const pathsBeforeResponse = calls("watch_paths");

        response.resolve();
        await vi.advanceTimersByTimeAsync(0);
        const expected = delayedCommand === "watch_paths" ? betaPath : alphaPath;
        expect(paneManager.activePane().selectedFile()?.path).toBe(expected.split("/").at(-1));
        expect(applied.at(-1)).toEqual([expected]);
        expect(pathsBeforeResponse).toEqual([{ paths: [alphaPath] }]);
        expect(applied).toEqual(delayedCommand === "watch_paths"
          ? [[alphaPath], [betaPath]]
          : [[alphaPath], null, [alphaPath]]);
      } finally {
        response.resolve();
        await vi.advanceTimersByTimeAsync(0);
      }
    },
  );

  it("discards superseded targets during rapid focus changes while a publication is in flight", async () => {
    const { folder, paneManager } = fixture();
    expect(await folder.openFolderPath(workspace)).toBe(true);
    const { response, applied } = mockWatcherHolder("watch_paths");
    const alphaPath = `${workspace}/alpha.md`;
    openDocument(paneManager.activePane(), alpha, "Loaded Alpha");
    const right = paneManager.splitFromActive()!;
    flush();
    openDocument(right, beta, "Loaded Beta");
    try {
      paneManager.setActivePane(0);
      flush();
      await vi.advanceTimersByTimeAsync(0);
      expect(calls("watch_paths")).toEqual([{ paths: [alphaPath] }]);

      for (const index of [1, 0, 1, 0]) {
        paneManager.setActivePane(index);
        flush();
        await vi.advanceTimersByTimeAsync(0);
      }

      response.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(applied).toEqual([[alphaPath], [alphaPath]]);
      expect(calls("watch_paths")).toEqual([{ paths: [alphaPath] }, { paths: [alphaPath] }]);
    } finally {
      response.resolve();
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  it("continues with the newly focused target after a watcher IPC rejects", async () => {
    const { folder, paneManager } = fixture();
    expect(await folder.openFolderPath(workspace)).toBe(true);
    const { response, applied } = mockWatcherHolder("watch_paths");
    openDocument(paneManager.activePane(), alpha, "Loaded Alpha");
    const right = paneManager.splitFromActive()!;
    flush();
    openDocument(right, beta, "Loaded Beta");
    try {
      paneManager.setActivePane(0);
      flush();
      await vi.advanceTimersByTimeAsync(0);
      expect(calls("watch_paths")).toEqual([{ paths: [`${workspace}/alpha.md`] }]);

      paneManager.setActivePane(1);
      flush();
      await vi.advanceTimersByTimeAsync(0);
      response.reject(new Error("Native watcher failed to apply Alpha"));
      await vi.advanceTimersByTimeAsync(0);
      expect(applied).toEqual([[`${workspace}/beta.md`]]);
    } finally {
      response.resolve();
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  it("drops waiting paths and finishes destroy with a stop after the in-flight publication", async () => {
    const { watcher } = fixture();
    flush();
    const { response, applied } = mockWatcherHolder("watch_paths");
    const alphaPath = `${workspace}/alpha.md`;
    watcher.setTarget({ filePath: alphaPath, includePaths: [], rootPath: workspace });
    try {
      await watcher.start();
      expect(calls("watch_paths")).toEqual([{ paths: [alphaPath] }]);
      watcher.setTarget({ filePath: `${workspace}/beta.md`, includePaths: [], rootPath: workspace });
      const destroying = watcher.destroy();
      await vi.advanceTimersByTimeAsync(0);
      expect(calls("stop_watching")).toEqual([]);
      expect(applied).toEqual([]);

      response.resolve();
      await destroying;
      expect(applied).toEqual([[alphaPath], null]);
      expect(calls("watch_paths")).toEqual([{ paths: [alphaPath] }]);
    } finally {
      response.resolve();
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  it("closes only the acknowledged root's tabs in the active pane, including a dirty tab", async () => {
    const { folder, paneManager, rootPaths, state, watcher } = fixture();
    const other = "/other";
    expect(await folder.openFolderPath(other)).toBe(true);
    expect(await folder.openFolderPath(workspace)).toBe(true);
    const inactive = paneManager.activePane();
    const inactiveId = openDocument(inactive, alpha, "Inactive buffer");
    inactive.setEditorContent("Inactive unsaved changes");
    flush();

    const active = paneManager.splitFromActive()!;
    flush();
    const otherId = active.tabs.openTab(beta, other, { background: true });
    const alphaId = openDocument(active, alpha, "Active buffer");
    const betaId = openDocument(active, beta, "Another tab in this workspace");
    active.setEditorContent("Active unsaved changes");
    flush();
    expect(paneManager.activePane()).toBe(active);

    watcher.setTarget({ filePath: `${workspace}/beta.md`, includePaths: [], rootPath: workspace });
    await watcher.start();
    const update = holdMcpClose();
    const close = folder.handleCloseRoot(workspace);
    try {
      await update.received.promise;
      expect(calls("mcp_set_roots").at(-1)).toEqual({ roots: [{ path: other, name: "other" }] });
      expect(rootPaths().has(workspace)).toBe(true);
      expect(state.roots().has(workspace)).toBe(true);
      expect(active.tabs.tabs().map(({ id }) => id)).toEqual([otherId, alphaId, betaId]);
      expect(calls("stop_watching")).toEqual([]);

      update.response.resolve();
      await close;

      expect([...rootPaths().keys()]).toEqual([other]);
      expect([...state.roots().keys()]).toEqual([other]);
      expect(active.tabs.tabs().map(({ id }) => id)).toEqual([otherId]);
      expect(active.tabs.activeTabId()).toBe(otherId);
      expect(active.selectedFile()).toEqual(beta);
      expect(active.selectedRootId()).toBe(other);
      expect(inactive.tabs.activeTabId()).toBe(inactiveId);
      expect(inactive.editorContent()).toBe("Inactive unsaved changes");
      expect(calls("stop_watching")).toEqual([]);
      expect(calls("write_file")).toEqual([]);
    } finally {
      update.response.resolve();
      await close;
    }
  });

  it("preserves roots, tabs, buffer and watcher when MCP rejects the close", async () => {
    const { folder, paneManager, rootPaths, state, watcher } = fixture();
    expect(await folder.openFolderPath(workspace)).toBe(true);
    const pane = paneManager.activePane();
    const id = openDocument(pane, alpha, "Saved text");
    pane.setEditorContent("Unsaved text");
    flush();
    watcher.setTarget({ filePath: `${workspace}/alpha.md`, includePaths: [], rootPath: workspace });
    await watcher.start();

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const update = holdMcpClose();
    const close = folder.handleCloseRoot(workspace);
    try {
      await update.received.promise;
      update.response.reject(new Error("MCP rejected the workspace update"));
      await close;

      expect(calls("mcp_set_roots")).toEqual([
        { roots: [] },
        { roots: [{ path: workspace, name: "workspace" }] },
        { roots: [] },
      ]);
      expect(warn).toHaveBeenCalledWith("Could not update MCP workspaces");
      expect([...rootPaths().keys()]).toEqual([workspace]);
      expect([...state.roots().keys()]).toEqual([workspace]);
      expect(pane.tabs.tabs().map((tab) => tab.id)).toEqual([id]);
      expect(pane.tabs.activeTabId()).toBe(id);
      expect(pane.selectedFile()).toEqual(alpha);
      expect(pane.selectedRootId()).toBe(workspace);
      expect(pane.editorContent()).toBe("Unsaved text");
      expect(pane.savedContent()).toBe("Saved text");
      expect(calls("stop_watching")).toEqual([]);
      expect(calls("plugin:event|unlisten")).toEqual([]);
      expect(calls("write_file")).toEqual([]);
    } finally {
      update.response.resolve();
      await close;
    }
  });
});

describe("reopening a converted tab", () => {
  function tabCacheFixture(ownWrites?: OwnWrites) {
    const app = fixture(true, ownWrites);
    const pane = app.paneManager.activePane();
    const include = "includes/section.md";
    const path = `${workspace}/${alpha.path}`;
    let disk = `Alpha\n<!-- include: ${include} -->`;
    let section = "Section";
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_dir") return [alpha, beta];
      if (command === "read_file") return args.path === path ? disk : "Beta";
      if (command === "read_files_relative") return { [include]: section };
      if (command === "plugin:event|listen") return 1;
    });
    const run = async (action: void | Promise<unknown>) => {
      await vi.advanceTimersByTimeAsync(20);
      await action;
      flush();
    };
    const finishWatcher = async (event: Promise<void>) => {
      const settled = vi.fn();
      void event.then(settled, settled);
      await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce());
      await event;
      flush();
    };
    const holdDiskRead = () => {
      const response = Promise.withResolvers<string>();
      const reading = Promise.withResolvers<void>();
      const original = invoke.getMockImplementation()!;
      let blocked = false;
      invoke.mockImplementation(async (command, args) => {
        if (command === "read_file" && args.path === path && !blocked) {
          blocked = true;
          reading.resolve();
          return response.promise;
        }
        return original(command, args);
      });
      return { response, reading };
    };
    const open = (entry: FSEntry) => run(app.actions.openFile(entry, workspace, true));
    return {
      ...app, pane, path, include, run, open, finishWatcher, holdDiskRead,
      get disk() { return disk; },
      writeDisk: (text: string) => { disk = text; },
      writeInclude: (text: string) => { section = text; },
      reads: () => calls("read_file").filter((args) => args.path === path).length,
    };
  }

  it.each([
    { route: "tree", source: "recursive", includeChanged: false },
    { route: "tab bar", source: "recursive", includeChanged: false },
    { route: "tab bar", source: "focused", includeChanged: true },
    { route: "unfocused pane", source: "recursive", includeChanged: true },
  ] as const)(
    "refreshes HTML after late disk invalidation from the $source watcher on the $route",
    async ({ route, source, includeChanged }) => {
      const ownWrites = createOwnWrites();
      const app = tabCacheFixture(ownWrites);
      const { actions, finishWatcher, folder, holdDiskRead, include, loader, open, pane, paneManager, path, reads, run } = app;
      await folder.openFolderPath(workspace);
      await open(alpha);
      const id = pane.tabs.activeTabId()!;
      ownWrites.mark(path, app.disk);
      await open(beta);

      const nextText = "Latest text from disk";
      if (includeChanged) app.writeInclude(nextText);
      else app.writeDisk(nextText);
      const { reading, response } = holdDiskRead();
      const onRefreshed = vi.fn((target: PaneStore, tabId?: string) => {
        if (tabId) actions.updateLoadedTabCache(target, tabId);
      });
      const event = loader.handleWatcherChange(includeChanged ? [path, `${workspace}/${include}`] : [path], source, onRefreshed);
      try {
        await reading.promise;
        if (route === "unfocused pane") {
          const right = paneManager.splitFromActive()!;
          flush();
          await open(beta);
          expect(paneManager.activePane()).toBe(right);
        }
        if (route === "tree") await open(alpha);
        else await run(actions.activateTab(pane, id));
        expect(pane.tabs.activeTabId()).toBe(id);
        expect(pane.html()).toBe("<p>Section</p>");
        expect(pane.tabs.getActiveTab()?.diskChange).toBeUndefined();
        expect(reads()).toBe(2);

        response.resolve(app.disk);
        await finishWatcher(event);
        expect(pane.html()).toBe(`<p>${nextText}</p>`);
        expect(pane.tabs.getActiveTab()).toMatchObject({ html: `<p>${nextText}</p>`, diskChange: undefined });
        expect(pane.loading()).toBe(false);
        expect(reads()).toBe(3);
        expect(onRefreshed).toHaveBeenCalledExactlyOnceWith(pane, id, !includeChanged);
        if (route === "unfocused pane") {
          expect(paneManager.activePane()).not.toBe(pane);
          expect(paneManager.activePane().html()).toBe("<p>Beta</p>");
        }
      } finally {
        response.resolve(app.disk);
        await finishWatcher(event);
      }
    },
  );

  it("uses the late watcher focus to verify an autosave echo for the newly focused pane", async () => {
    const ownWrites = createOwnWrites();
    const app = tabCacheFixture(ownWrites);
    const { actions, finishWatcher, folder, holdDiskRead, loader, open, pane, paneManager, path, state } = app;
    await folder.openFolderPath(workspace);
    await open(alpha);
    ownWrites.mark(path, app.disk);
    const id = pane.tabs.activeTabId()!;
    pane.setHtml("<p>Previous preview error</p>");
    state.notePreviewFailed(pane, workspace, alpha.path, id);
    paneManager.splitFromActive();
    flush();
    await open(beta);
    const { reading, response } = holdDiskRead();
    const onRefreshed = vi.fn();
    const event = loader.handleWatcherChange([path], "focused", onRefreshed);
    try {
      await reading.promise;
      paneManager.setActivePane(0);
      flush();
      expect(paneManager.activePane()).toBe(pane);
      expect(pane.html()).toBe("<p>Previous preview error</p>");
      response.resolve(app.disk);
      await finishWatcher(event);
      expect(pane.html()).toBe("<p>Section</p>");
      expect(pane.tabs.getActiveTab()?.diskChange).toBeUndefined();
      expect(onRefreshed).toHaveBeenCalledExactlyOnceWith(pane, id, false);
    } finally {
      response.resolve(app.disk);
      await finishWatcher(event);
    }
  });

  it.each(["unsaved edit", "auto-refresh disabled"] as const)(
    "keeps the mark from a late watcher event with %s",
    async (condition) => {
      const ownWrites = createOwnWrites();
      const app = tabCacheFixture(ownWrites);
      const { finishWatcher, folder, holdDiskRead, loader, open, pane, path, reads, state } = app;
      await folder.openFolderPath(workspace);
      await open(alpha);
      ownWrites.mark(path, app.disk);
      const before = app.disk;
      app.writeDisk("External text");
      const { reading, response } = holdDiskRead();
      const event = loader.handleWatcherChange([path], "recursive");
      const expected = condition === "unsaved edit" ? `${before}\nUnsaved edit` : before;
      try {
        await reading.promise;
        if (condition === "unsaved edit") pane.setEditorContent(expected);
        else state.setAutoRefresh(false);
        flush();
        response.resolve(app.disk);
        await finishWatcher(event);
        expect(pane.tabs.getActiveTab()?.diskChange).toBeDefined();
        expect(pane.editorContent()).toBe(expected);
        expect(pane.savedContent()).toBe(before);
        expect(pane.html()).toBe("<p>Section</p>");
        // The read needed to classify the notification is the only extra read.
        expect(reads()).toBe(2);
      } finally {
        response.resolve(app.disk);
        await finishWatcher(event);
      }
    },
  );

  it.each([
    { order: "focused only", sources: ["focused"], unfocused: false },
    { order: "focused first", sources: ["focused", "recursive"], unfocused: false },
    { order: "recursive first", sources: ["recursive", "focused"], unfocused: false },
    { order: "recursive on an unfocused pane", sources: ["recursive"], unfocused: true },
  ] as const)("refreshes an include with unsaved edits ($order)", async ({ sources, unfocused }) => {
    const app = tabCacheFixture();
    const { disk, finishWatcher, folder, include, loader, open, pane, paneManager, state } = app;
    await folder.openFolderPath(workspace);
    await open(alpha);
    expect(pane.html()).toBe("<p>Section</p>");

    const edited = `${disk}\nUnsaved user edit`;
    pane.setEditorContent(edited);
    flush();
    if (unfocused) {
      paneManager.splitFromActive();
      flush();
      await open(beta);
      expect(paneManager.activePane()).not.toBe(pane);
    }
    app.writeInclude("Updated section");
    for (const source of sources) {
      await finishWatcher(loader.handleWatcherChange([`${workspace}/${include}`], source));
    }

    expect(pane.html()).toBe("<p>Updated section</p>");
    expect(pane.editorContent()).toBe(edited);
    expect(pane.savedContent()).toBe(disk);
    expect(pane.tabs.getActiveTab()?.diskChange).toBeUndefined();
    expect(await state.previewReflects(pane, workspace, alpha.path, edited)).toBe(true);
    if (unfocused) expect(paneManager.activePane().html()).toBe("<p>Beta</p>");
  });

  it.each([
    { source: "focused", batch: "file only" },
    { source: "recursive", batch: "file and include" },
  ] as const)("skips a main-file change with unsaved edits ($batch)", async ({ source, batch }) => {
    const app = tabCacheFixture();
    const { disk, finishWatcher, folder, include, loader, open, pane, path, reads } = app;
    await folder.openFolderPath(workspace);
    await open(alpha);
    const edited = `${disk}\nUnsaved user edit`;
    pane.setEditorContent(edited);
    flush();

    const paths = [path];
    if (batch === "file and include") {
      // Saving the main file can leave the same bytes on disk. The main-file
      // path still prevents this batch from becoming an include-only refresh.
      paths.push(`${workspace}/${include}`);
      app.writeInclude("Updated section");
    } else {
      app.writeDisk("External main-file text");
    }
    const onRefreshed = vi.fn();
    await finishWatcher(loader.handleWatcherChange(paths, source, onRefreshed));

    expect(pane.tabs.getActiveTab()?.diskChange).toBeDefined();
    expect(pane.html()).toBe("<p>Section</p>");
    expect(pane.editorContent()).toBe(edited);
    expect(pane.savedContent()).toBe(disk);
    expect(reads()).toBe(1);
    expect(onRefreshed).not.toHaveBeenCalled();
  });

  it.each([
    { error: "No such file or directory", edit: "before the event" },
    { error: "Stream did not contain valid UTF-8", edit: "before the event" },
    { error: "No such file or directory", edit: "during the read" },
    { error: "Stream did not contain valid UTF-8", edit: "during the read" },
    { error: "Permission denied", edit: "during the read" },
    { error: "No such file or directory", edit: "none" },
  ])("handles a watcher read error in an unfocused pane ($error, edit: $edit)", async ({ error, edit }) => {
    const { actions, finishWatcher, folder, loader, open, pane, paneManager } = tabCacheFixture();
    const notes: FSEntry = { kind: "file", name: "notes.txt", path: "notes.txt" };
    const path = `${workspace}/${notes.path}`;
    const saved = "Saved notes";
    const edited = "Unsaved notes";
    const response = Promise.withResolvers<string>();
    const original = invoke.getMockImplementation()!;
    let failRead = false;
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_dir") return [notes, beta];
      if (command !== "read_file" || args.path !== path) return original(command, args);
      if (!failRead) return saved;
      if (edit === "during the read") return response.promise;
      throw new Error(error);
    });
    await folder.openFolderPath(workspace);
    await open(notes);
    expect(pane.editorContent()).toBe(saved);
    expect(pane.savedContent()).toBe(saved);
    const id = pane.tabs.activeTabId()!;
    paneManager.splitFromActive();
    flush();
    await open(beta);
    expect(paneManager.activePane()).not.toBe(pane);

    if (edit === "before the event") {
      pane.setEditorContent(edited);
      flush();
      actions.updateLoadedTabCache(pane, id);
    }
    flush();
    failRead = true;
    const event = loader.handleWatcherChange([path], "recursive", (target, tabId) => {
      if (tabId) actions.updateLoadedTabCache(target, tabId);
    });
    try {
      if (edit === "during the read") {
        await vi.advanceTimersByTimeAsync(10);
        expect(calls("read_file").filter((args) => args.path === path)).toHaveLength(2);
        pane.setEditorContent(edited);
        flush();
        response.reject(new Error(error));
      }
      await finishWatcher(event);
    } finally {
      response.resolve(saved);
      await finishWatcher(event);
    }

    const expected = edit === "none"
      ? { editorContent: "", savedContent: "", html: UNSUPPORTED_CONTENT }
      : { editorContent: edited, savedContent: saved, html: "" };
    expect(pane.editorContent()).toBe(expected.editorContent);
    expect(pane.savedContent()).toBe(expected.savedContent);
    expect(pane.html()).toBe(expected.html);
    expect(pane.tabs.getTab(id)?.diskChange).toBeDefined();
    expect(pane.tabs.getTab(id)).toMatchObject(expected);
    expect(calls("read_file").filter((args) => args.path === path)).toHaveLength(edit === "before the event" ? 1 : 2);
    expect(paneManager.activePane().html()).toBe("<p>Beta</p>");
  });

  it.each(["active tab bar", "active tree", "inactive tab bar"])(
    "preserves unsaved text on the %s after an include event",
    async (route) => {
      const { folder, pane, open, disk, state, actions, include, loader, run, reads } = tabCacheFixture();
      await folder.openFolderPath(workspace);
      await open(alpha);
      const id = pane.tabs.activeTabId()!;
      const edited = `${disk}\nUnsaved user edit`;
      state.debouncedConvert(edited, alpha.path, async () => null);
      flush();
      expect(pane.tabs.getTab(id)?.editorContent).toBe(disk);
      if (route === "inactive tab bar") await open(beta);
      await loader.markDiskChanges([`${workspace}/${include}`]);
      flush();
      const mark = pane.tabs.getTab(id)?.diskChange;
      expect(mark).toBeDefined();

      const selection = route === "active tree" ? actions.openFile(alpha, workspace) : actions.activateTab(pane, id);
      try {
        flush();
        expect(pane.loading()).toBe(false);
        expect(pane.html()).toBe("<p>Section</p>");
      } finally {
        await run(selection);
      }

      expect(pane.editorContent()).toBe(edited);
      expect(pane.savedContent()).toBe(disk);
      expect(pane.tabs.getTab(id)?.diskChange).toBe(mark);
      expect(reads()).toBe(1);
    },
  );

  it.each(["stays on the tab", "switches away"])(
    "preserves edits made during a disk reload when the user %s",
    async (route) => {
      const { folder, pane, open, disk, actions, path, loader, run } = tabCacheFixture();
      await folder.openFolderPath(workspace);
      await open(alpha);
      const id = pane.tabs.activeTabId()!;
      await open(beta);
      await loader.markDiskChanges([path]);
      flush();
      const held = Promise.withResolvers<string>();
      const started = vi.fn();
      const original = invoke.getMockImplementation()!;
      invoke.mockImplementation(async (command, args) => {
        if (command === "read_file" && args.path === path) {
          started();
          return held.promise;
        }
        return original(command, args);
      });
      const loading = actions.activateTab(pane, id);
      try {
        await vi.advanceTimersByTimeAsync(5);
        expect(started).toHaveBeenCalledOnce();
        const edits = `${disk}\nTyped during the read`;
        pane.setEditorContent(edits);
        pane.tabs.updateTabContent(id, { previewScrollTop: 137, previewScrollAnchor: { blockIndex: 0, offset: 12 } });
        flush();
        if (route === "switches away") {
          pane.tabs.setScrollCapture(() => ({ previewScrollTop: 0, previewScrollAnchor: null }));
          await run(actions.activateTab(pane, pane.tabs.findTabByFile(beta.path, workspace)!.id));
          expect(pane.tabs.getTab(id)).toMatchObject({
            editorContent: edits,
            previewScrollTop: 137,
            previewScrollAnchor: { blockIndex: 0, offset: 12 },
          });
        }
        held.resolve("External text from the pending read");
        await run(loading);
        if (route === "switches away") await run(actions.activateTab(pane, id));
        expect(pane.editorContent()).toBe(edits);
        expect(pane.savedContent()).toBe(disk);
        expect(pane.html()).toBe("<p>Section</p>");
        expect(pane.tabs.getTab(id)?.diskChange).toBeDefined();
        expect(pane.loading()).toBe(false);
      } finally {
        held.resolve("");
        await run(loading);
      }
    },
  );

  it.each(["recursive first", "focused first", "overlapping"])(
    "keeps a saved preview through an autosave echo with the %s watcher delivery",
    async (order) => {
      const ownWrites = createOwnWrites();
      const app = tabCacheFixture(ownWrites);
      const { folder, pane, open, loader, path, actions, run, reads, include, finishWatcher } = app;
      await folder.openFolderPath(workspace);
      await open(alpha);
      const id = pane.tabs.activeTabId()!;
      const saved = `${app.disk}\nSaved edit`;
      ownWrites.mark(path, saved);
      app.writeDisk(saved);
      pane.setEditorContent(saved);
      pane.setSavedContent(saved);
      app.state.notePreviewed(pane, workspace, alpha.path, saved);
      flush();
      const paths = [path];
      const recursive = () => finishWatcher(loader.handleWatcherChange(paths, "recursive"));
      const focused = () => finishWatcher(loader.handleWatcherChange(paths, "focused"));

      if (order === "recursive first") await recursive();
      if (order === "overlapping") await Promise.all([focused(), recursive()]);
      else await focused();
      if (order === "focused first") await recursive();
      flush();
      expect(pane.tabs.getTab(id)?.diskChange).toBeUndefined();
      const beforeReturn = reads();
      await open(beta);
      await run(actions.activateTab(pane, id));
      expect(reads()).toBe(beforeReturn);
      expect(pane.html()).toBe("<p>Section</p>");

      await open(beta);
      app.writeInclude("Updated include");
      await loader.markDiskChanges([path, `${workspace}/${include}`]);
      flush();
      expect(pane.tabs.getTab(id)?.diskChange).toBeDefined();
      await run(actions.activateTab(pane, id));
      expect(pane.html()).toBe("<p>Updated include</p>");

      await open(beta);
      app.writeDisk("External text after the save");
      await recursive();
      flush();
      expect(pane.tabs.getTab(id)?.diskChange).toBeDefined();
      await run(actions.activateTab(pane, id));
      expect(pane.html()).toBe("<p>External text after the save</p>");
    },
  );

  it.each([
    { changed: "file", expectedHtml: "<p>Replacement main file</p>" },
    { changed: "include", expectedHtml: "<p>Replacement section</p>" },
  ])("retains the $changed disk change when moving a dirty tab between panes", async ({ changed, expectedHtml }) => {
    const app = tabCacheFixture();
    const { actions, disk, finishWatcher, folder, include, loader, open, pane, paneManager, path, reads, run } = app;
    await folder.openFolderPath(workspace);
    await open(alpha);
    const id = pane.tabs.activeTabId()!;
    const edited = `${disk}\nLocal text`;
    pane.setEditorContent(edited);
    flush();
    await open(beta);

    if (changed === "file") app.writeDisk("Replacement main file");
    else app.writeInclude("Replacement section");
    await finishWatcher(loader.handleWatcherChange([changed === "file" ? path : `${workspace}/${include}`], "recursive"));
    const diskChange = pane.tabs.getTab(id)?.diskChange;
    expect(diskChange).toBeDefined();
    const readsBeforeMove = reads();

    actions.moveTab(id, 0);
    await run();
    const target = paneManager.activePane();
    const targetId = target.tabs.activeTabId()!;
    expect(target).not.toBe(pane);
    expect(target.editorContent()).toBe(edited);
    expect(reads()).toBe(readsBeforeMove);
    expect(target.tabs.getTab(targetId)?.diskChange).toBe(diskChange);

    target.setEditorContent(disk);
    flush();
    await run(actions.activateTab(target, targetId));
    expect(reads()).toBe(readsBeforeMove + 1);
    expect(target.html()).toBe(expectedHtml);
    expect(target.tabs.getTab(targetId)?.diskChange).toBeUndefined();
  });

  it.each(["unchanged", "file", "include"])("reopens through openFile after a %s disk event", async (change) => {
    const { loader, paneManager, actions, folder } = fixture(true);
    const include = "includes/section.md";
    let disk = `Alpha\n<!-- include: ${include} -->`;
    let section = "Original include";
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_dir") return [alpha, beta];
      if (command === "read_file") return args.path === `${workspace}/alpha.md` ? disk : "Beta";
      if (command === "read_files_relative") return { [include]: section };
      if (command === "plugin:event|listen") return 1;
    });
    await folder.openFolderPath(workspace);
    const pane = paneManager.activePane();
    const open = async (entry: FSEntry) => {
      const opening = actions.openFile(entry, workspace, true);
      await vi.advanceTimersByTimeAsync(10);
      await opening;
    };
    await open(alpha);
    const tabId = pane.tabs.activeTabId()!;
    expect(pane.tabs.getTab(tabId)?.includePaths).toEqual([include]);
    await open(beta);
    if (change === "file") disk = `Edited alpha\n<!-- include: ${include} -->`;
    if (change === "include") section = "Edited include";
    if (change !== "unchanged") {
      loader.markDiskChanges([`${workspace}/${change === "file" ? alpha.path : include}`]);
      flush();
      expect(pane.tabs.getTab(tabId)?.diskChange).toBeDefined();
      expect(pane.tabs.getActiveTab()?.diskChange).toBeUndefined();
    }

    await open(alpha);
    expect(pane.tabs.activeTabId()).toBe(tabId);
    expect(pane.html()).toBe(`<p>${section}</p>`);
    expect(pane.editorContent()).toBe(disk);
    expect(pane.tabs.getActiveTab()?.diskChange).toBeUndefined();
    const fileReads = calls("read_file").filter((args) => args.path === `${workspace}/alpha.md`);
    expect(fileReads).toHaveLength(change === "unchanged" ? 1 : 2);
    expect(calls("read_files_relative")).toHaveLength(change === "unchanged" ? 1 : 2);
  });

  it("retries a selected tab when an include changes during its disk read", async () => {
    const { loader, paneManager, actions, folder } = fixture(true);
    const include = "includes/section.md";
    const firstRead = Promise.withResolvers<Record<string, string>>();
    let section = "Original";
    let paused = false;
    let blocked = false;
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_dir") return [alpha, beta];
      if (command === "read_file") return args.path === `${workspace}/alpha.md`
        ? `Alpha\n<!-- include: ${include} -->`
        : "Beta";
      if (command === "read_files_relative") {
        if (paused && !blocked) {
          blocked = true;
          return firstRead.promise;
        }
        return { [include]: section };
      }
      if (command === "plugin:event|listen") return 1;
    });
    await folder.openFolderPath(workspace);
    const pane = paneManager.activePane();
    const advance = async (opening: Promise<void>) => {
      await vi.advanceTimersByTimeAsync(20);
      await opening;
    };
    await advance(actions.openFile(alpha, workspace, true));
    const id = pane.tabs.activeTabId()!;
    await advance(actions.openFile(beta, workspace, true));
    loader.markDiskChanges([`${workspace}/${include}`]);
    flush();
    paused = true;
    const opening = actions.activateTab(pane, id);
    try {
      await vi.advanceTimersByTimeAsync(5);
      expect(blocked).toBe(true);
      expect(pane.html()).toBe("");
      section = "Latest";
      loader.markDiskChanges([`${workspace}/${include}`]);
      flush();
      firstRead.resolve({ [include]: "Intermediate" });

      await vi.advanceTimersByTimeAsync(2);
      expect(pane.html()).not.toContain("Intermediate");
      await advance(Promise.resolve(opening));
      expect(pane.html()).toBe("<p>Latest</p>");
      expect(pane.tabs.getActiveTab()?.diskChange).toBeUndefined();
      expect(calls("read_files_relative")).toHaveLength(3);
    } finally {
      firstRead.resolve({ [include]: "Intermediate" });
      await advance(Promise.resolve(opening));
    }

  });
});

describe("activation of an unloaded tab", () => {
  it.each(["before", "after"])("watches Alpha and its includes when focus returns %s the first read", async (when) => {
    const { paneManager, actions, folder } = fixture();
    const readAlpha = Promise.withResolvers<string>();
    const include = "includes/alpha.md";
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_dir") return [alpha, beta];
      if (command === "read_file") return args.path === `${workspace}/alpha.md` ? readAlpha.promise : "Beta";
      if (command === "read_files_relative") return { [include]: "Included text" };
      if (command === "plugin:event|listen") return 1;
    });
    expect(await folder.openFolderPath(workspace)).toBe(true);
    const left = paneManager.activePane();
    const right = paneManager.splitFromActive();
    flush();
    const openingBeta = actions.openFile(beta, workspace);
    await vi.advanceTimersByTimeAsync(10);
    await openingBeta;
    expect(paneManager.activePane()).toBe(right);

    paneManager.setActivePane(0);
    flush();
    const openingAlpha = actions.openFile(alpha, workspace);
    try {
      await vi.advanceTimersByTimeAsync(1);
      expect(calls("read_file")).toEqual([{ path: `${workspace}/beta.md` }, { path: `${workspace}/alpha.md` }]);
      expect(left.loading()).toBe(true);
      paneManager.setActivePane(1);
      flush();
      await vi.advanceTimersByTimeAsync(0);
      const betaWatch = { paths: [`${workspace}/beta.md`] };
      expect(calls("watch_paths").at(-1)).toEqual(betaWatch);

      if (when === "before") {
        paneManager.setActivePane(0);
        flush();
        await vi.advanceTimersByTimeAsync(0);
        expect(calls("watch_paths").at(-1)).toEqual(betaWatch);
      }

      readAlpha.resolve(`Alpha\n<!-- include: ${include} -->`);
      await vi.advanceTimersByTimeAsync(10);
      await openingAlpha;
      expect(left.loading()).toBe(false);
      expect(left.tabs.getActiveTab()?.includePaths).toEqual([include]);
      if (when === "after") {
        expect(calls("watch_paths").at(-1)).toEqual(betaWatch);
        paneManager.setActivePane(0);
        flush();
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(paneManager.activePane()).toBe(left);
      expect(calls("watch_paths").at(-1)).toEqual({
        paths: [`${workspace}/alpha.md`, `${workspace}/${include}`],
      });
    } finally {
      readAlpha.resolve("Alpha");
      await vi.advanceTimersByTimeAsync(10);
      await openingAlpha;
    }
  });

  it("loads the renamed path and keeps editing and Save blocked until the replacement read finishes", async () => {
    const { state, paneManager, actions, folder } = fixture();
    const oldRead = Promise.withResolvers<string>();
    const newRead = Promise.withResolvers<string>();
    const renamed = { ...alpha, path: "renamed.md", name: "renamed.md" };
    let entries = [alpha, beta];
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_dir") return entries;
      if (command === "read_file") return args.path === `${workspace}/alpha.md` ? oldRead.promise : newRead.promise;
      if (command === "rename_file") entries = [renamed, beta];
      if (command === "plugin:event|listen") return 1;
    });
    expect(await folder.openFolderPath(workspace)).toBe(true);
    const pane = paneManager.activePane();
    const opening = actions.openFile(alpha, workspace);
    try {
      pane.setEditorMode("edit");
      flush();
      const { container } = render(() => createComponent(PaneView, { pane, state, paneIndex: 0, isActive: true }));
      await vi.advanceTimersByTimeAsync(1);
      const oldId = pane.tabs.activeTabId();
      expect(oldId).toBe(`${workspace}::alpha.md`);
      expect(calls("read_file")).toEqual([{ path: `${workspace}/alpha.md` }]);
      expect(container.querySelector(".cm-content")).toBeNull();

      await folder.handleRename(alpha, workspace, renamed.name);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls("rename_file")).toEqual([{ root: workspace, oldRelative: alpha.path, newRelative: renamed.path }]);
      expect(calls("read_file")).toEqual([{ path: `${workspace}/alpha.md` }, { path: `${workspace}/renamed.md` }]);
      expect(pane.tabs.activeTabId()).toBe(`${workspace}::renamed.md`);
      expect(pane.tabs.getTab(oldId!)).toBeUndefined();
      expect(pane.selectedFile()).toEqual(renamed);

      oldRead.resolve("Stale result under the old name");
      await vi.advanceTimersByTimeAsync(10);
      await opening;
      expect(pane.loading()).toBe(true);
      expect(pane.tabs.getActiveTab()?.needsLoad).toBe(true);
      expect(pane.editorContent()).toBe("");
      expect(container.querySelector(".cm-content")).toBeNull();
      pane.setEditorContent("Write must be blocked");
      flush();
      await folder.handleEditorSave();
      await vi.advanceTimersByTimeAsync(1000);
      expect(calls("write_file")).toEqual([]);

      const diskContent = "Original content from renamed.md";
      newRead.resolve(diskContent);
      await vi.advanceTimersByTimeAsync(10);
      expect(pane.loading()).toBe(false);
      expect(pane.tabs.getActiveTab()).toMatchObject({
        filePath: renamed.path, needsLoad: false, editorContent: diskContent, savedContent: diskContent,
      });
      const editor = EditorView.findFromDOM(container.querySelector<HTMLElement>(".cm-editor")!);
      expect(editor?.state.doc.toString()).toBe(diskContent);
      editor!.dispatch({ changes: { from: diskContent.length, insert: " + edit" } });
      flush();
      await vi.advanceTimersByTimeAsync(1000);
      expect(calls("write_file")).toEqual([{ path: `${workspace}/renamed.md`, content: `${diskContent} + edit` }]);
    } finally {
      oldRead.resolve("");
      newRead.resolve("");
      await vi.advanceTimersByTimeAsync(10);
      await opening;
    }
  });

  it("restarts the active first read after an ancestor folder rename and repoints background tabs without reloading", async () => {
    const { paneManager, actions, folder } = fixture();
    const oldRead = Promise.withResolvers<string>();
    const newRead = Promise.withResolvers<string>();
    const original = { ...alpha, path: "dir/nested/alpha.md" };
    const background = { ...beta, path: "dir/nested/beta.md" };
    const renamed = { ...alpha, path: "renamed/nested/alpha.md" };
    const dir: FSEntry = {
      kind: "directory", path: "dir", name: "dir",
      children: [{ kind: "directory", path: "dir/nested", name: "nested", children: [original, background] }],
    };
    const newDir: FSEntry = {
      kind: "directory", path: "renamed", name: "renamed",
      children: [{
        kind: "directory", path: "renamed/nested", name: "nested",
        children: [renamed, { ...background, path: "renamed/nested/beta.md" }],
      }],
    };
    let entries = [dir];
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_dir") return entries;
      if (command === "read_file") return args.path === `${workspace}/${original.path}` ? oldRead.promise : newRead.promise;
      if (command === "rename_file") entries = [newDir];
      if (command === "plugin:event|listen") return 1;
    });
    expect(await folder.openFolderPath(workspace)).toBe(true);
    const pane = paneManager.activePane();
    const backgroundId = pane.tabs.openTab(background, workspace, { background: true });
    pane.tabs.markTabNeedsLoad(backgroundId);
    flush();

    const opening = actions.openFile(original, workspace);
    try {
      await vi.advanceTimersByTimeAsync(1);
      expect(calls("read_file")).toEqual([{ path: `${workspace}/${original.path}` }]);

      await folder.handleRename(dir, workspace, newDir.name);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls("rename_file")).toEqual([{ root: workspace, oldRelative: dir.path, newRelative: newDir.path }]);
      expect(calls("read_file")).toEqual([
        { path: `${workspace}/${original.path}` }, { path: `${workspace}/${renamed.path}` },
      ]);
      expect(pane.tabs.activeTabId()).toBe(`${workspace}::${renamed.path}`);
      expect(pane.selectedFile()).toEqual(renamed);

      oldRead.resolve("Obsolete read");
      await vi.advanceTimersByTimeAsync(10);
      await opening;
      expect(pane.loading()).toBe(true);
      expect(pane.tabs.getActiveTab()?.needsLoad).toBe(true);
      expect(pane.editorContent()).toBe("");
      await folder.handleEditorSave();
      expect(calls("write_file")).toEqual([]);

      newRead.resolve("Content under the new folder name");
      await vi.advanceTimersByTimeAsync(10);
      expect(pane.loading()).toBe(false);
      expect(pane.editorContent()).toBe("Content under the new folder name");
      expect(pane.tabs.getActiveTab()).toMatchObject({ filePath: renamed.path, needsLoad: false });
      // The background tab follows the folder to its new path without a read:
      // its pending first read loads the new path only when it is activated.
      expect(pane.tabs.getTab(backgroundId)).toBeUndefined();
      expect(pane.tabs.findTabByFile("renamed/nested/beta.md", workspace)).toMatchObject({
        filePath: "renamed/nested/beta.md", needsLoad: true,
      });
      expect(calls("read_file")).toEqual([
        { path: `${workspace}/${original.path}` }, { path: `${workspace}/${renamed.path}` },
      ]);
    } finally {
      oldRead.resolve("");
      newRead.resolve("");
      await vi.advanceTimersByTimeAsync(10);
      await opening;
    }
  });

  it.each(["close", "close others", "close right", "move", "reopen", "activate", "first open"])(
    "reads and protects the original document via %s",
    async (route) => {
      const { state, paneManager, actions, folder } = fixture();
      const read = Promise.withResolvers<string>();
      const diskContent = "Original file text";
      invoke.mockImplementation(async (command) => {
        if (command === "read_dir") return [alpha, beta];
        if (command === "read_file") return read.promise;
        if (command === "plugin:event|listen") return 1;
      });
      expect(await folder.openFolderPath(workspace)).toBe(true);
      const source = paneManager.activePane();
      const alphaId = route === "first open" ? null : source.tabs.openTab(alpha, workspace, { background: true });
      if (alphaId) source.tabs.markTabNeedsLoad(alphaId);
      flush();
      const betaId = openDocument(source, beta, "Beta buffer");

      if (route === "close") actions.closeTabs(source, [betaId]);
      if (alphaId) {
        if (route === "close others") source.tabs.closeOtherTabs(alphaId);
        if (route === "close right") source.tabs.closeTabsToRight(alphaId);
        if (route === "move") actions.moveTab(alphaId, 0);
        if (route === "reopen") {
          actions.closeTabs(source, [alphaId]);
          flush();
          expect(source.tabs.reopenClosedTab()?.id).toBe(alphaId);
        }
        if (route === "activate") void actions.activateTab(source, alphaId);
      } else {
        void actions.openFile(alpha, workspace);
      }
      flush();
      const pane = paneManager.activePane();
      pane.setEditorMode("edit");
      flush();
      const { container } = render(() => createComponent(PaneView, { pane, state, paneIndex: 0, isActive: true }));
      await vi.advanceTimersByTimeAsync(1);

      expect(calls("read_file")).toEqual([{ path: `${workspace}/alpha.md` }]);
      expect(pane.tabs.getActiveTab()?.needsLoad).toBe(true);
      expect(container.querySelector(".cm-content")).toBeNull();
      // Even an imperative write attempt while loading must be refused.
      pane.setEditorContent("Only newly entered text");
      flush();
      await folder.handleEditorSave();
      await vi.advanceTimersByTimeAsync(1000);
      expect(calls("write_file")).toEqual([]);

      read.resolve(diskContent);
      await vi.advanceTimersByTimeAsync(10);
      flush();
      expect(pane.tabs.getActiveTab()?.needsLoad).toBe(false);
      const editor = EditorView.findFromDOM(container.querySelector<HTMLElement>(".cm-editor")!);
      expect(editor?.state.doc.toString()).toBe(diskContent);
      editor!.dispatch({ changes: { from: diskContent.length, insert: " plus an edit" } });
      flush();
      await vi.advanceTimersByTimeAsync(1000);
      expect(calls("write_file")).toEqual([{
        path: `${workspace}/alpha.md`, content: "Original file text plus an edit",
      }]);
    },
  );

  it("keeps the editor and writes blocked if the read fails", async () => {
    const { state, paneManager, actions, folder } = fixture();
    vi.spyOn(console, "error").mockImplementation(() => {});
    invoke.mockImplementation(async (command) => {
      if (command === "read_dir") return [alpha, beta];
      if (command === "read_file") throw new Error("Reading failed");
    });
    expect(await folder.openFolderPath(workspace)).toBe(true);
    const pane = paneManager.activePane();
    const id = pane.tabs.openTab(alpha, workspace, { background: true });
    pane.tabs.markTabNeedsLoad(id);
    flush();
    void actions.activateTab(pane, id);
    pane.setEditorMode("edit");
    flush();
    const { container } = render(() => createComponent(PaneView, { pane, state, paneIndex: 0, isActive: true }));
    await vi.advanceTimersByTimeAsync(10);
    expect(pane.loading()).toBe(false);
    expect(pane.html()).toContain("Error converting file: Error: Reading failed");
    expect(pane.tabs.getActiveTab()?.needsLoad).toBe(true);
    expect(container.querySelector(".cm-content")).toBeNull();
    pane.setEditorContent("Should not reach disk");
    flush();
    await folder.handleEditorSave();
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls("write_file")).toEqual([]);
  });

  it("stops the watcher when a scratch tab replaces the loaded file without a loader call", async () => {
    const { folder, paneManager, state } = fixture();
    expect(await folder.openFolderPath(workspace)).toBe(true);
    const pane = paneManager.activePane();
    openDocument(pane, alpha, "Alpha buffer");
    paneManager.splitFromActive();
    flush();
    paneManager.setActivePane(0);
    flush();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls("watch_paths").at(-1)).toEqual({ paths: [`${workspace}/alpha.md`] });

    const scratch: FSEntry = { kind: "file", path: "scratch.md", name: "scratch.md" };
    pane.tabs.openTab(scratch, "scratch");
    state.setSelectedFile(scratch);
    state.setSelectedRootId("scratch");
    flush();
    await vi.advanceTimersByTimeAsync(0);

    expect(calls("stop_watching").at(-1)).toEqual({});
  });

  it("does not emit STRICT_READ_UNTRACKED when the watcher follows the active tab", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { folder, paneManager } = fixture();
    expect(await folder.openFolderPath(workspace)).toBe(true);
    openDocument(paneManager.activePane(), alpha, "Alpha buffer");
    const right = paneManager.splitFromActive()!;
    openDocument(right, beta, "Beta buffer");
    paneManager.setActivePane(0);
    flush();
    paneManager.setActivePane(1);
    flush();
    await vi.advanceTimersByTimeAsync(0);
    const strict = warn.mock.calls
      .map(([message]) => String(message))
      .filter((message) => message.includes("STRICT_READ_UNTRACKED"));
    expect(strict).toEqual([]);
  });

  it("ignores an unloaded tab's late result after switching to another tab", async () => {
    const { paneManager, actions, folder } = fixture();
    const read = Promise.withResolvers<string>();
    invoke.mockImplementation(async (command) => {
      if (command === "read_dir") return [alpha, beta];
      if (command === "read_file") return read.promise;
      if (command === "plugin:event|listen") return 1;
    });
    expect(await folder.openFolderPath(workspace)).toBe(true);
    const pane = paneManager.activePane();
    const alphaId = pane.tabs.openTab(alpha, workspace, { background: true });
    pane.tabs.markTabNeedsLoad(alphaId);
    flush();
    const betaId = openDocument(pane, beta, "Beta buffer");
    void actions.activateTab(pane, alphaId);
    flush();
    await vi.advanceTimersByTimeAsync(1);
    expect(calls("read_file")).toEqual([{ path: `${workspace}/alpha.md` }]);
    void actions.activateTab(pane, betaId);
    flush();
    read.resolve("Late Alpha");
    await vi.advanceTimersByTimeAsync(10);
    expect(pane.selectedFile()).toEqual(beta);
    expect(pane.editorContent()).toBe("Beta buffer");
    expect(pane.tabs.getTab(alphaId)?.needsLoad).toBe(true);
    expect(pane.loading()).toBe(false);
  });
});

describe("rename and move re-aim the shared watcher", () => {
  it.each([
    ["selection", "rename"],
    ["selection", "move within root"],
    ["selection", "move across roots"],
    ["watcher", "rename"],
    ["watcher", "move within root"],
    ["watcher", "move across roots"],
  ] as const)(
    "finishes a pending disk reload from %s after a %s",
    async (source, route) => {
      const { loader, paneManager, actions, folder } = fixture();
      const other = "/other";
      const destinationRoot = route === "move across roots" ? other : workspace;
      const entry: FSEntry = route === "rename"
        ? { kind: "file", path: "renamed.md", name: "renamed.md" }
        : { ...alpha, path: "sub/alpha.md" };
      const sub: FSEntry = { kind: "directory", path: "sub", name: "sub", children: [entry] };
      const held = Promise.withResolvers<string>();
      const started = vi.fn();
      let pause = false;
      let moved = false;
      invoke.mockImplementation(async (command, args) => {
        if (command === "read_dir") {
          if (args.path === other) return [{ ...sub, children: moved ? [entry] : [] }];
          if (!moved) return [alpha, beta];
          if (route === "move across roots") return [beta];
          return [route === "rename" ? entry : sub, beta];
        }
        if (command === "rename_file" || command === "move_path") moved = true;
        if (command === "read_file") {
          if (args.path === `${workspace}/alpha.md`) {
            if (!pause) return "Original Alpha";
            started();
            return held.promise;
          }
          return args.path === `${destinationRoot}/${entry.path}` ? "Updated Alpha" : "Beta";
        }
        if (command === "plugin:event|listen") return 1;
      });
      if (destinationRoot === other) await folder.openFolderPath(other);
      await folder.openFolderPath(workspace);
      const pane = paneManager.activePane();
      const run = async (action: void | Promise<unknown>) => {
        await vi.advanceTimersByTimeAsync(20);
        await action;
        flush();
      };
      await run(actions.openFile(alpha, workspace, true));
      const id = pane.tabs.activeTabId()!;
      const paths = [`${workspace}/alpha.md`];
      if (source === "selection") {
        await run(actions.openFile(beta, workspace, true));
        await loader.markDiskChanges(paths);
        flush();
      }
      pause = true;
      const loading = source === "selection"
        ? actions.activateTab(pane, id)
        : loader.handleWatcherChange(paths, "recursive");
      try {
        await vi.advanceTimersByTimeAsync(5);
        expect(started).toHaveBeenCalledOnce();
        expect(pane.html()).toBe(source === "selection" ? "" : "<p>Original Alpha</p>");
        if (route === "rename") await folder.handleRename(alpha, workspace, entry.name);
        else await folder.handleMove(alpha, "sub", workspace, destinationRoot);
        flush();
        expect(pane.selectedFile()?.path).toBe(entry.path);
        expect(pane.selectedRootId()).toBe(destinationRoot);
        await vi.advanceTimersByTimeAsync(20);
        expect(pane.html()).toBe("<p>Updated Alpha</p>");
        held.resolve("Late old response");
        await run(loading);
        expect(pane.html()).toBe("<p>Updated Alpha</p>");
        expect(pane.editorContent()).toBe("Updated Alpha");
        expect(pane.tabs.getActiveTab()?.diskChange).toBeUndefined();
        expect(pane.loading()).toBe(false);
        expect(calls("read_file").filter((args) => args.path === `${destinationRoot}/${entry.path}`)).toHaveLength(1);
      } finally {
        held.resolve("");
        await run(loading);
      }
    },
  );

  it("points the watcher at a renamed file's new path", async () => {
    const { folder, paneManager, watcher } = fixture();
    const renamed = { ...alpha, path: "renamed.md", name: "renamed.md" };
    let entries = [alpha, beta];
    invoke.mockImplementation(async (command) => {
      if (command === "read_dir") return entries;
      if (command === "rename_file") entries = [renamed, beta];
      if (command === "plugin:event|listen") return 1;
    });
    expect(await folder.openFolderPath(workspace)).toBe(true);
    const pane = paneManager.activePane();
    openDocument(pane, alpha, "Alpha buffer");
    watcher.setTarget({ filePath: `${workspace}/alpha.md`, includePaths: [], rootPath: workspace });
    await watcher.start();
    flush();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls("watch_paths").at(-1)).toEqual({ paths: [`${workspace}/alpha.md`] });

    await folder.handleRename(alpha, workspace, renamed.name);
    await vi.advanceTimersByTimeAsync(0);

    expect(pane.tabs.activeTabId()).toBe(`${workspace}::renamed.md`);
    expect(pane.selectedFile()).toEqual(renamed);
    expect(calls("watch_paths").at(-1)).toEqual({ paths: [`${workspace}/renamed.md`] });
  });

  it("points the watcher at a moved file's new path", async () => {
    const { folder, paneManager, watcher } = fixture();
    const moved = { ...alpha, path: "sub/alpha.md" };
    const sub: FSEntry = { kind: "directory", path: "sub", name: "sub", children: [moved] };
    let entries = [alpha, beta];
    invoke.mockImplementation(async (command) => {
      if (command === "read_dir") return entries;
      if (command === "rename_file") entries = [sub, beta];
      if (command === "plugin:event|listen") return 1;
    });
    expect(await folder.openFolderPath(workspace)).toBe(true);
    const pane = paneManager.activePane();
    openDocument(pane, alpha, "Alpha buffer");
    watcher.setTarget({ filePath: `${workspace}/alpha.md`, includePaths: [], rootPath: workspace });
    await watcher.start();
    flush();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls("watch_paths").at(-1)).toEqual({ paths: [`${workspace}/alpha.md`] });

    await folder.handleMove(alpha, "sub", workspace);
    await vi.advanceTimersByTimeAsync(0);

    expect(calls("rename_file")).toEqual([
      { root: workspace, oldRelative: "alpha.md", newRelative: "sub/alpha.md" },
    ]);
    expect(pane.selectedFile()).toEqual(moved);
    expect(pane.tabs.getActiveTab()).toMatchObject({ filePath: "sub/alpha.md" });
    // The live buffer follows the tab; no reload happens on a rename.
    expect(pane.editorContent()).toBe("Alpha buffer");
    expect(calls("watch_paths").at(-1)).toEqual({ paths: [`${workspace}/sub/alpha.md`] });
  });

  it("reopens the tab and re-aims the watcher when the file moves to another workspace", async () => {
    const { folder, paneManager, watcher } = fixture();
    const other = "/other";
    const moved = { ...alpha, path: "sub/alpha.md" };
    const sub: FSEntry = { kind: "directory", path: "sub", name: "sub", children: [moved] };
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_dir") return args.path === other ? [sub] : [alpha, beta];
      if (command === "move_path") return undefined;
      if (command === "plugin:event|listen") return 1;
    });
    expect(await folder.openFolderPath(other)).toBe(true);
    expect(await folder.openFolderPath(workspace)).toBe(true);
    const pane = paneManager.activePane();
    openDocument(pane, alpha, "Alpha buffer");
    watcher.setTarget({ filePath: `${workspace}/alpha.md`, includePaths: [], rootPath: workspace });
    await watcher.start();
    flush();
    await vi.advanceTimersByTimeAsync(0);

    await folder.handleMove(alpha, "sub", workspace, other);
    await vi.advanceTimersByTimeAsync(0);

    expect(calls("move_path")).toEqual([{
      srcRoot: workspace, srcRelative: "alpha.md", dstRoot: other, dstRelative: "sub/alpha.md",
    }]);
    expect(pane.selectedRootId()).toBe(other);
    expect(pane.tabs.getActiveTab()).toMatchObject({
      filePath: "sub/alpha.md", rootId: other, needsLoad: false,
    });
    expect(pane.editorContent()).toBe("Alpha buffer");
    expect(calls("watch_paths").at(-1)).toEqual({ paths: [`${other}/sub/alpha.md`] });
  });

  it("a pending preview edit follows a file moved to another workspace", async () => {
    const { state, folder, paneManager } = fixture();
    const other = "/other";
    const moved = { ...alpha, path: "sub/alpha.md" };
    const sub: FSEntry = { kind: "directory", path: "sub", name: "sub", children: [moved] };
    let didMove = false;
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_dir") return args.path === other ? [sub] : didMove ? [beta] : [alpha, beta];
      if (command === "move_path") { didMove = true; return; }
      if (command === "plugin:event|listen") return 1;
    });
    await folder.openFolderPath(other);
    await folder.openFolderPath(workspace);
    const pane = paneManager.activePane();
    openDocument(pane, alpha, "Alpha saved");
    state.debouncedConvert("Alpha typed before the move", "alpha.md", async () => null);
    flush();
    await folder.handleMove(alpha, "sub", workspace, other);
    flush();
    expect(pane.tabs.getActiveTab()).toMatchObject({ filePath: "sub/alpha.md", rootId: other });
    await vi.advanceTimersByTimeAsync(300);
    await vi.advanceTimersByTimeAsync(0);
    expect(pane.html()).toBe("<p>Alpha typed before the move</p>");
  });

  it("repoints every descendant tab of a renamed folder in every pane and keeps the open file watched", async () => {
    const { folder, paneManager, watcher } = fixture();
    const guide: FSEntry = { kind: "file", name: "guide.md", path: "docs/guide.md" };
    const other: FSEntry = { kind: "file", name: "other.md", path: "docs/other.md" };
    const dir: FSEntry = { kind: "directory", path: "docs", name: "docs", children: [guide, other] };
    const newDir: FSEntry = {
      kind: "directory", path: "manual", name: "manual",
      children: [
        { ...guide, path: "manual/guide.md" },
        { ...other, path: "manual/other.md" },
      ],
    };
    let entries = [dir];
    invoke.mockImplementation(async (command) => {
      if (command === "read_dir") return entries;
      if (command === "rename_file") entries = [newDir];
      if (command === "plugin:event|listen") return 1;
    });
    expect(await folder.openFolderPath(workspace)).toBe(true);
    const left = paneManager.activePane();
    openDocument(left, guide, "Guide buffer");
    const backgroundId = left.tabs.openTab(other, workspace, { background: true });
    flush();
    const right = paneManager.splitFromActive()!;
    flush();
    const rightGuideId = right.tabs.openTab(guide, workspace, { background: true });
    right.tabs.markTabNeedsLoad(rightGuideId);
    flush();
    paneManager.setActivePane(0);
    watcher.setTarget({ filePath: `${workspace}/docs/guide.md`, includePaths: [], rootPath: workspace });
    await watcher.start();
    flush();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls("watch_paths").at(-1)).toEqual({ paths: [`${workspace}/docs/guide.md`] });

    await folder.handleRename(dir, workspace, "manual");
    await vi.advanceTimersByTimeAsync(0);

    // The open file keeps its content; only its path (and the watcher) moves.
    expect(calls("read_file")).toEqual([]);
    expect(left.tabs.getActiveTab()).toMatchObject({ filePath: "manual/guide.md", needsLoad: false });
    expect(left.editorContent()).toBe("Guide buffer");
    expect(left.selectedFile()).toMatchObject({ path: "manual/guide.md" });
    expect(calls("watch_paths").at(-1)).toEqual({ paths: [`${workspace}/manual/guide.md`] });
    // Background tabs in both panes follow the folder, without a reload.
    expect(left.tabs.getTab(backgroundId)).toBeUndefined();
    expect(left.tabs.findTabByFile("manual/other.md", workspace)).toMatchObject({
      filePath: "manual/other.md", needsLoad: false,
    });
    expect(right.tabs.getTab(rightGuideId)).toBeUndefined();
    expect(right.tabs.findTabByFile("manual/guide.md", workspace)).toMatchObject({
      filePath: "manual/guide.md", needsLoad: true,
    });
  });
});

describe("identity of the saved active tab and of tabs with a suffixed id", () => {
  const key = "markdraw-tab-session-pane-0";
  const saved = (rootId: string, filePath: string, id = `${rootId}::${filePath}`) =>
    ({ id, rootId, filePath, fileName: filePath.split("/").at(-1)!, isPinned: true, editorMode: "split" as const });
  const delayedRoot = "/delayed";

  // The saved batch has a duplicate whose saved suffix (`#12`) differs from the
  // one the restore allocates; the second root is still reading.
  async function restoreDuplicateWithPendingRoot() {
    const { folder, state, paneManager, rootPaths } = fixture();
    const delayed = Promise.withResolvers<FSEntry[]>();
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_dir") return args.path === delayedRoot ? delayed.promise : [alpha, beta];
      if (command === "plugin:event|listen") return 1;
    });
    const a = saved(workspace, alpha.path);
    const oldDuplicate = saved(workspace, alpha.path, a.id + "#12");
    setTabSession({ tabs: [a, oldDuplicate], activeTabId: oldDuplicate.id }, key);
    setOpenRoots([workspace, delayedRoot].map((path) => ({ id: path, path })));
    const pane = paneManager.activePane();
    const restore = createSessionRestore(pane, (filePath, rootId) => state.findEntryByPath(filePath, rootId));
    const restoring = folder.restoreOpenRoots();
    await vi.advanceTimersByTimeAsync(0);
    restore.rootsChanged(rootPaths().keys());
    flush();
    const [, duplicate] = pane.tabs.tabs();
    expect(duplicate!.id).not.toBe(oldDuplicate.id);
    const finish = async () => {
      delayed.resolve([]);
      await restoring;
    };
    return { folder, pane, restore, duplicate: duplicate!, oldDuplicate, finish };
  }

  it("writes the id the restore allocated for the saved active tab while a later root is pending", async () => {
    const { folder, restore, duplicate, finish } = await restoreDuplicateWithPendingRoot();
    try {
      await vi.advanceTimersByTimeAsync(501);
      const persisted = JSON.parse(localStorage.getItem(key)!);
      await finish();
      expect(persisted.activeTabId).toBe(duplicate.id);
      expect(restore.settle(folder.savedRootIds())).toBe(duplicate.id);
    } finally {
      await finish();
    }
  });

  it("keeps the saved active tab on disk through a move made while a later root is pending", async () => {
    const { pane, duplicate, finish } = await restoreDuplicateWithPendingRoot();
    try {
      const moved = pane.tabs.updateTabFile(duplicate.id, "moved.md", "moved.md");
      flush();
      await vi.advanceTimersByTimeAsync(501);
      const persisted = JSON.parse(localStorage.getItem(key)!);
      expect(persisted.activeTabId).toBe(moved!.id);
    } finally {
      await finish();
    }
  });

  it("control: a saved active tab without a suffix change is written as saved", async () => {
    const { folder, state, paneManager, rootPaths } = fixture();
    const delayed = Promise.withResolvers<FSEntry[]>();
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_dir") return args.path === delayedRoot ? delayed.promise : [alpha, beta];
      if (command === "plugin:event|listen") return 1;
    });
    const a = saved(workspace, alpha.path);
    setTabSession({ tabs: [a, saved(workspace, beta.path)], activeTabId: a.id }, key);
    setOpenRoots([workspace, delayedRoot].map((path) => ({ id: path, path })));
    const pane = paneManager.activePane();
    const restore = createSessionRestore(pane, (filePath, rootId) => state.findEntryByPath(filePath, rootId));
    const restoring = folder.restoreOpenRoots();
    try {
      await vi.advanceTimersByTimeAsync(0);
      restore.rootsChanged(rootPaths().keys());
      flush();
      await vi.advanceTimersByTimeAsync(501);
      expect(JSON.parse(localStorage.getItem(key)!).activeTabId).toBe(a.id);
    } finally {
      delayed.resolve([]);
      await restoring;
    }
  });

  const other = "/other";
  const html: FSEntry = { kind: "file", path: "page.html", name: "page.html" };
  const moved = { ...html, path: "sub/page.html" };
  const sub: FSEntry = { kind: "directory", path: "sub", name: "sub", children: [] };

  async function setupNavigation(movedOnDisk = false) {
    const { folder, state, paneManager, actions, rootPaths } = fixture();
    const savedOnDisk = "<h1 id='anchor'>on disk</h1>";
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_dir") {
        return args.path === other
          ? [{ ...sub, children: movedOnDisk ? [moved] : [] }]
          : movedOnDisk ? [beta] : [html, beta];
      }
      if (command === "move_path") movedOnDisk = true;
      if (command === "read_file") return savedOnDisk;
      if (command === "plugin:event|listen") return 1;
    });
    await folder.openFolderPath(other);
    await folder.openFolderPath(workspace);
    const navigation = createNavigation({
      state, rootPaths,
      loadFileContent: async () => {},
      tabStore: () => paneManager.activePane().tabs,
      onActivateTab: (tabId) => { void actions.activateTab(paneManager.activePane(), tabId); },
      onOpenHistoryTab: (entry, rootId) => { void actions.openFile(entry, rootId, true, false); },
      onOpenFile: actions.openFile,
    });
    const settle = async (promise: Promise<unknown> | void) => {
      await vi.advanceTimersByTimeAsync(5);
      await promise;
      flush();
      await vi.advanceTimersByTimeAsync(5);
    };
    const navigate = async (path: string, fragment: string) => settle(navigation.handleNavigate(path, fragment));
    return { folder, state, paneManager, navigation, navigate, settle, savedOnDisk };
  }

  // A background tab with edits moved onto a path whose stale tab is then
  // closed: the moved tab is the only tab of that file and its id has a suffix.
  async function onlySuffixedTabAtTarget() {
    const setup = await setupNavigation();
    const { folder, state, paneManager, savedOnDisk } = setup;
    const pane = paneManager.activePane();
    const stale = pane.tabs.openTab(moved, other, { background: true });
    const incoming = pane.tabs.openTab(html, workspace, { background: true });
    pane.tabs.updateTabContent(incoming, {
      editorContent: "<h1 id='anchor'>unsaved edit</h1>",
      savedContent: savedOnDisk,
    });
    pane.tabs.openTab(beta, workspace);
    pane.setSelectedFile(beta);
    pane.setSelectedRootId(workspace);
    flush();
    await folder.handleMove(html, "sub", workspace, other);
    flush();
    const movedTab = pane.tabs.tabs().find((tab) => tab.filePath === moved.path && tab.id !== stale)!;
    expect(movedTab.id).toMatch(/#\d+$/);
    pane.tabs.closeTab(stale);
    flush();
    expect(pane.tabs.tabs().filter((tab) => tab.filePath === moved.path)).toHaveLength(1);
    return { ...setup, pane, movedTab, state };
  }

  const tabsAtTarget = (pane: PaneStore) =>
    pane.tabs.tabs().filter((tab) => tab.filePath === moved.path).map((tab) => tab.id);

  it("follows an HTML link into the only open tab of the path when its id has a suffix", async () => {
    const { state, pane, movedTab, navigate } = await onlySuffixedTabAtTarget();

    await navigate(moved.path, "anchor");

    expect(state.pendingHtmlNavigation()[pane.paneId]?.fragment).toBe("anchor");
    expect({ active: pane.tabs.activeTabId(), tabs: tabsAtTarget(pane), editor: pane.editorContent() })
      .toEqual({ active: movedTab.id, tabs: [movedTab.id], editor: movedTab.editorContent });
  });

  it("goes back and forward to the only open tab of the path when its id has a suffix", async () => {
    const { pane, movedTab, navigation, navigate, settle } = await onlySuffixedTabAtTarget();
    await navigate(moved.path, "anchor");
    await navigate("beta.md", "");
    expect(pane.tabs.getActiveTab()?.filePath).toBe("beta.md");

    navigation.handleGoBack();
    await settle();

    expect({ active: pane.tabs.activeTabId(), tabs: tabsAtTarget(pane), editor: pane.editorContent() })
      .toEqual({ active: movedTab.id, tabs: [movedTab.id], editor: movedTab.editorContent });
    navigation.handleGoForward();
    await settle();
    expect(pane.tabs.getActiveTab()?.filePath).toBe("beta.md");
    navigation.handleGoBack();
    await settle();
    expect({ active: pane.tabs.activeTabId(), tabs: tabsAtTarget(pane) })
      .toEqual({ active: movedTab.id, tabs: [movedTab.id] });
  });

  it("control: a link to a path whose tab has the canonical id still reuses that tab", async () => {
    const { paneManager, navigate, savedOnDisk } = await setupNavigation(true);
    const pane = paneManager.activePane();
    const target = pane.tabs.openTab(moved, other, { background: true });
    pane.tabs.updateTabContent(target, { editorContent: "edit", savedContent: savedOnDisk });
    pane.tabs.openTab(beta, workspace);
    flush();
    await navigate(moved.path, "anchor");
    expect({ active: pane.tabs.activeTabId(), tabs: tabsAtTarget(pane), editor: pane.editorContent() })
      .toEqual({ active: target, tabs: [target], editor: "edit" });
  });
});

describe("open-file-from-tree", () => {
  function mockReads(held?: Promise<string>) {
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_dir") return [alpha, beta];
      if (command === "read_file") return held ?? "Alpha";
      if (command === "read_files_relative") return {};
      if (command === "plugin:event|listen") return 1;
    });
  }

  it("open-file-from-tree: one double-click on an unopened file ends with exactly one pinned tab", async () => {
    const { paneManager, actions, folder } = fixture();
    mockReads();
    await folder.openFolderPath(workspace);
    const pane = paneManager.activePane();
    // The DOM handlers do not await: click, click, dblclick fire back to back.
    const first = actions.openFile(alpha, workspace);
    const second = actions.openFile(alpha, workspace);
    const dbl = actions.openFile(alpha, workspace, true);
    await vi.advanceTimersByTimeAsync(50);
    await Promise.all([first, second, dbl]);
    await vi.advanceTimersByTimeAsync(50);
    expect(pane.tabs.tabs().filter((tab) => tab.filePath === alpha.path)).toHaveLength(1);
    expect(pane.tabs.tabs()).toHaveLength(1);
    expect(pane.tabs.tabs()[0]!.isPinned).toBe(true);
    expect(pane.tabs.tabs().filter((tab) => !tab.isPinned)).toHaveLength(0);
  });

  it("open-file-from-tree: a double-click while the preview load is still in flight promotes that same tab", async () => {
    const { paneManager, actions, folder } = fixture();
    const read = Promise.withResolvers<string>();
    mockReads(read.promise);
    await folder.openFolderPath(workspace);
    const pane = paneManager.activePane();
    const first = actions.openFile(alpha, workspace);
    const second = actions.openFile(alpha, workspace);
    const dbl = actions.openFile(alpha, workspace, true);
    await vi.advanceTimersByTimeAsync(5);
    expect(pane.tabs.tabs()).toHaveLength(1);
    read.resolve("Alpha");
    await vi.advanceTimersByTimeAsync(50);
    await Promise.all([first, second, dbl]);
    await vi.advanceTimersByTimeAsync(50);
    expect(pane.tabs.tabs().filter((tab) => tab.filePath === alpha.path)).toHaveLength(1);
    expect(pane.tabs.tabs()[0]!.isPinned).toBe(true);
    expect(pane.tabs.tabs().filter((tab) => !tab.isPinned)).toHaveLength(0);
  });

  it("open-file-from-tree: a double-click on a file already open in a preview tab promotes it", async () => {
    const { paneManager, actions, folder } = fixture();
    mockReads();
    await folder.openFolderPath(workspace);
    const pane = paneManager.activePane();
    const first = actions.openFile(alpha, workspace);
    await vi.advanceTimersByTimeAsync(50);
    await first;
    expect(pane.tabs.tabs()).toHaveLength(1);
    expect(pane.tabs.tabs()[0]!.isPinned).toBe(false);
    const second = actions.openFile(alpha, workspace);
    const dbl = actions.openFile(alpha, workspace, true);
    await vi.advanceTimersByTimeAsync(50);
    await Promise.all([second, dbl]);
    await vi.advanceTimersByTimeAsync(50);
    expect(pane.tabs.tabs().filter((tab) => tab.filePath === alpha.path)).toHaveLength(1);
    expect(pane.tabs.tabs()[0]!.isPinned).toBe(true);
  });
});

describe("createNavigation — MRK-71: voltar/avançar não acumulam abas (browser build)", () => {
  // Moved from apps/desktop/src/lib/navigation.test.ts (review F2): this
  // file is the vitest setup that covers the desktop tab/navigation code
  // (the packages/ui vitest config includes only packages/ui/src), and it
  // runs under the browser conditions where signal writes are staged —
  // hence the flush between steps. The bun version of this test ran on
  // solid-js's server build, where writes apply at once, so it could not
  // see read-after-write timing.
  it("back e forward reciclam a aba de preview em vez de pinar uma aba por alvo", () => {
    const notes: FSEntry = { name: "notes.md", path: "notes.md", kind: "file" };
    const readme: FSEntry = { name: "README.md", path: "README.md", kind: "file" };
    const stack = [
      { path: "notes.md", rootId: "root" },
      { path: "README.md", rootId: "root" },
    ];
    // No createRoot here: the browser build rejects signal writes inside
    // an owned scope, and the file's afterEach clears the persist timers.
    const pane = createPaneStore("mrk71-pane");
    // Cliques simples na árvore: cada abertura recicla o único slot
    // de preview — o estado anterior ao "voltar" do bugbash TB2.
    pane.tabs.loadInActiveTab(notes, "root");
    flush();
    pane.tabs.loadInActiveTab(readme, "root");
    flush();
    expect(pane.tabs.tabs().map((tab) => tab.filePath)).toEqual(["README.md"]);

    const [navIndex, setNavIndex] = createSignal(1);
    const state = {
      paneManager: { activePane: () => pane },
      navStack: () => stack,
      navIndex,
      setNavIndex,
      findEntryByPath: (path: string): FSEntry | null =>
        path === "notes.md" ? notes : path === "README.md" ? readme : null,
    } as unknown as AppState;
    const navigation = createNavigation({
      loadFileContent: () => Promise.resolve(),
      rootPaths: () => new Map([["root", "/work/root"]]),
      state,
      tabStore: () => pane.tabs,
      onActivateTab: (tabId) => { pane.tabs.activateTab(tabId); },
      // A mesma bifurcação que o app liga a tabActions.openFile.
      onOpenFile: (entry, rootId, pinned) => {
        if (pinned) pane.tabs.openTab(entry, rootId);
        else pane.tabs.loadInActiveTab(entry, rootId);
      },
    });

    navigation.handleGoBack();
    flush();
    // Bugbash TB2: depois do "voltar", notes.md é a única aba — o
    // slot de preview do README.md foi reciclado, não empilhado.
    expect(pane.tabs.tabs().map((tab) => tab.filePath)).toEqual(["notes.md"]);

    navigation.handleGoForward();
    flush();
    // E de novo: a faixa continua com uma aba, nenhuma pinada.
    expect(pane.tabs.tabs().map((tab) => tab.filePath)).toEqual(["README.md"]);
    expect(pane.tabs.tabs().every((tab) => !tab.isPinned)).toBe(true);
  });
});
