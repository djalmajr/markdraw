import { createRoot, createSignal, flush } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import { createFileAutosave } from "../../../../apps/desktop/src/lib/file-autosave.ts";
import { createQuit } from "../../../../apps/desktop/src/lib/quit.ts";
import { createFileLoader } from "../../../../apps/desktop/src/lib/file-loader.ts";
import { createFolder } from "../../../../apps/desktop/src/lib/folder.ts";
import { createTabActions } from "../../../../apps/desktop/src/lib/tab-actions.ts";
import { FileWatcher } from "../../../../apps/desktop/src/lib/watcher.ts";
import { createAppState } from "./create-app-state.ts";
import { createPaneManager } from "./create-pane-manager.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});

// A plain text file has no preview, so the editor shows it in "edit" while
// the pane's stored mode is still "preview". Autosave must follow the mode
// the editor shows, or edits to such files stay only in the buffer.
it("autosaves plain text while the pane's stored mode is preview", async () => {
  const root = "/autosave-workspace";
  const file = { kind: "file" as const, path: "notes.txt", name: "notes.txt" };
  const disk = new Map([[`${root}/notes.txt`, "on disk"]]);
  const writes: unknown[] = [];
  vi.stubGlobal("__TAURI_INTERNALS__", {
    transformCallback: () => 1,
    invoke: async (command: string, args: Record<string, string>) => {
      if (command === "read_dir") return [file];
      if (command === "read_file") return disk.get(args.path);
      if (command === "write_file") {
        writes.push(args);
        disk.set(args.path, args.content);
      }
      if (command === "plugin:event|listen") return 1;
      return undefined;
    },
  });
  vi.stubGlobal("__TAURI_EVENT_PLUGIN_INTERNALS__", { unregisterListener: vi.fn() });
  const watcher = new FileWatcher(() => {});
  const app = createRoot((dispose) => {
    const paneManager = createPaneManager({
      onTabSelected: (pane, tab) => { void actions.selectTab(pane, tab); },
    });
    const state = createAppState({
      paneManager,
      getStoredTheme: () => "system",
      applyTheme: () => {},
      convertAdoc: async ({ fileContent }) => ({ html: fileContent, frontmatter: null, toc: null, meta: {} }),
      convertMarkdown: async ({ fileContent }) => ({ html: fileContent, frontmatter: null, toc: null, meta: {} }),
    });
    const [rootPaths, setRootPaths] = createSignal(new Map<string, string>());
    const loader = createFileLoader({ state, rootPaths, watcher });
    const actions = createTabActions({
      state,
      rootPaths,
      syncWatcher: loader.syncWatcher,
      loadFileContent: loader.loadFileContent,
      loadTabContent: loader.loadTabContent,
    });
    const folder = createFolder({ state, rootPaths, setRootPaths, watcher, onRootClosed: actions.closeRootTabs });
    createFileAutosave(state, folder.handleEditorSave, () => {});
    return { actions, folder, paneManager, state, dispose };
  });
  try {
    expect(await app.folder.openFolderPath(root)).toBe(true);
    await app.actions.openFile(file, root, true);
    flush();
    const pane = app.paneManager.activePane();
    expect(pane.editorMode()).toBe("preview");
    expect(app.state.editorMode()).toBe("edit");

    vi.useFakeTimers();
    app.state.debouncedConvert("edited plain text", file.path, async () => null);
    flush();
    await vi.advanceTimersByTimeAsync(2000);

    expect(writes).toEqual([{ path: `${root}/notes.txt`, content: "edited plain text" }]);
    expect(disk.get(`${root}/notes.txt`)).toBe("edited plain text");
  } finally {
    app.dispose();
    await watcher.destroy();
  }
});

it("a text that waited while the exit wrote it is saved when the wait ends, with no new key (MRK-200)", async () => {
  const root = "/autosave-workspace";
  const file = { kind: "file" as const, path: "notes.txt", name: "notes.txt" };
  const disk = new Map([[`${root}/notes.txt`, "on disk"]]);
  const saves: string[] = [];
  vi.stubGlobal("__TAURI_INTERNALS__", {
    transformCallback: () => 1,
    invoke: async (command: string, args: Record<string, string>) => {
      if (command === "read_dir") return [file];
      if (command === "read_file") return disk.get(args.path);
      if (command === "write_file") {
        saves.push(args.path);
        disk.set(args.path, args.content);
      }
      if (command === "plugin:event|listen") return 1;
      return undefined;
    },
  });
  vi.stubGlobal("__TAURI_EVENT_PLUGIN_INTERNALS__", { unregisterListener: vi.fn() });
  const watcher = new FileWatcher(() => {});
  const app = createRoot((dispose) => {
    const paneManager = createPaneManager({
      onTabSelected: (pane, tab) => { void actions.selectTab(pane, tab); },
    });
    const state = createAppState({
      paneManager,
      getStoredTheme: () => "system",
      applyTheme: () => {},
      convertAdoc: async ({ fileContent }) => ({ html: fileContent, frontmatter: null, toc: null, meta: {} }),
      convertMarkdown: async ({ fileContent }) => ({ html: fileContent, frontmatter: null, toc: null, meta: {} }),
    });
    const [rootPaths, setRootPaths] = createSignal(new Map<string, string>());
    const loader = createFileLoader({ state, rootPaths, watcher });
    const actions = createTabActions({
      state,
      rootPaths,
      syncWatcher: loader.syncWatcher,
      loadFileContent: loader.loadFileContent,
      loadTabContent: loader.loadTabContent,
    });
    const folder = createFolder({ state, rootPaths, setRootPaths, watcher, onRootClosed: actions.closeRootTabs });
    // Kept while the exit writes what is left before an install: the save
    // wrapper, like app.tsx's, refuses the text while kept.
    const [kept, setKept] = createSignal(true);
    createFileAutosave(state, async (target) => {
      if (kept()) return;
      await folder.handleEditorSave(target);
    }, () => {}, undefined, () => kept());
    return { actions, folder, paneManager, state, dispose, setKept };
  });
  try {
    expect(await app.folder.openFolderPath(root)).toBe(true);
    await app.actions.openFile(file, root, true);
    flush();
    const pane = app.paneManager.activePane();
    pane.setEditorContent("edited");
    pane.tabs.updateActiveTabContent({ editorContent: "edited" });
    flush();
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(saves).toEqual([]);
    app.setKept(false);
    flush();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(saves).toEqual([`${root}/notes.txt`]);
    expect(disk.get(`${root}/notes.txt`)).toBe("edited");
  } finally {
    vi.useRealTimers();
    app.dispose();
    await watcher.destroy();
  }
});

it("a text accepted to lose stays out of the autosave until it changes, after an update given up (MRK-200)", async () => {
  const manager = createPaneManager();
  const pane = manager.activePane();
  const entry = { kind: "file" as const, name: "notes.md", path: "notes.md" };
  const other = { kind: "file" as const, name: "doc.md", path: "doc.md" };
  const disk = new Map([["/work/notes.md", "old"], ["/work/doc.md", "doc"]]);
  const app = createRoot((dispose) => {
    const quit = createQuit({
      chats: { flush: async () => {} },
      panes: manager.panes,
      activePane: manager.activePane,
      scratchHasContent: () => false,
      rootPathOf: () => "/work",
      rootNameOf: () => "/work",
      disk: {
        read: async (path) => ({ text: disk.get(path)!, raw: disk.get(path)! }),
        isOurs: () => true, wrote: () => {}, holdBack: () => {}, settled: async () => {}, asking: () => () => {},
      },
      ask: async () => true,
      isDialogOpen: () => false,
      showWindow: async () => {},
      isInstalling: () => false,
      exit: async () => {},
    });
    return { quit, dispose };
  });
  try {
    pane.tabs.openTab(entry, "/work");
    pane.setSelectedFile(entry);
    pane.setSelectedRootId("/work");
    pane.setSavedContent("old");
    pane.setEditorContent("new");
    flush();
    const target = { pane, tabId: pane.tabs.activeTabId()! };
    const otherId = pane.tabs.openTab(other, "/work", { background: true });
    pane.tabs.updateTabContent(otherId, { editorContent: "doc", savedContent: "doc" });
    flush();
    await app.quit.update(async (beforeInstall) => {
      // A text typed during the download that the disk refuses: the install
      // is given up, while the accepted text stays accepted.
      pane.tabs.updateTabContent(otherId, { editorContent: "doc new", savedContent: "doc" });
      disk.set("/work/doc.md", "other");
      await beforeInstall();
    });
    expect(app.quit.mayAutosave(target)).toBe(false);
    pane.setEditorContent("changed");
    flush();
    expect(app.quit.mayAutosave(target)).toBe(true);
  } finally {
    app.dispose();
  }
});

it("the text that waited during an update given up is saved with no new key (MRK-200)", async () => {
  const root = "/work";
  const file = { kind: "file" as const, path: "notes.md", name: "notes.md" };
  const disk = new Map([[`${root}/notes.md`, "old"]]);
  const writes: unknown[] = [];
  let readGate: Promise<void> | undefined;
  vi.stubGlobal("__TAURI_INTERNALS__", {
    transformCallback: () => 1,
    invoke: async (command: string, args: Record<string, string>) => {
      if (command === "read_dir") return [file];
      if (command === "read_file") {
        await readGate;
        if (!disk.has(args.path)) throw "No such file or directory (os error 2)";
        return disk.get(args.path);
      }
      if (command === "write_file") { writes.push(args); disk.set(args.path, args.content); return; }
      if (command === "plugin:event|listen") return 1;
      return undefined;
    },
  });
  vi.stubGlobal("__TAURI_EVENT_PLUGIN_INTERNALS__", { unregisterListener: vi.fn() });
  const watcher = new FileWatcher(() => {});
  const app = createRoot((dispose) => {
    const paneManager = createPaneManager({
      onTabSelected: (pane, tab) => { void actions.selectTab(pane, tab); },
    });
    const state = createAppState({
      paneManager,
      getStoredTheme: () => "system",
      applyTheme: () => {},
      convertAdoc: async ({ fileContent }) => ({ html: fileContent, frontmatter: null, toc: null, meta: {} }),
      convertMarkdown: async ({ fileContent }) => ({ html: fileContent, frontmatter: null, toc: null, meta: {} }),
    });
    const [rootPaths, setRootPaths] = createSignal(new Map<string, string>());
    const loader = createFileLoader({ state, rootPaths, watcher });
    const actions = createTabActions({
      state, rootPaths,
      syncWatcher: loader.syncWatcher,
      loadFileContent: loader.loadFileContent,
      loadTabContent: loader.loadTabContent,
    });
    const folder = createFolder({ state, rootPaths, setRootPaths, watcher, onRootClosed: actions.closeRootTabs });
    const leaving = createQuit({
      chats: { flush: async () => {} },
      panes: paneManager.panes,
      activePane: paneManager.activePane,
      scratchHasContent: () => false,
      rootPathOf: (id) => rootPaths().get(id),
      rootNameOf: () => root,
      disk: folder.documentDisk,
      ask: async () => false,
      isDialogOpen: () => false,
      showWindow: async () => {},
      isInstalling: () => false,
      exit: async () => {},
    });
    const autosaveCalls: string[] = [];
    createFileAutosave(state, async (target) => {
      if (!leaving.mayAutosave(target)) return;
      autosaveCalls.push(target.tabId);
      await folder.handleEditorSave(target);
    }, () => {}, undefined, (target) => !leaving.mayAutosave(target) || folder.keepsFromAutosave(target));
    return { actions, folder, paneManager, state, dispose, leaving, autosaveCalls };
  });
  try {
    expect(await app.folder.openFolderPath(root)).toBe(true);
    await app.actions.openFile(file, root, true);
    flush();
    const pane = app.paneManager.activePane();
    vi.useFakeTimers();
    const releaseRead = Promise.withResolvers<void>();
    readGate = releaseRead.promise;
    const updating = app.leaving.update(async (beforeInstall) => {
      // Typed during the download; somebody else wrote the file meanwhile.
      pane.setEditorContent("new");
      pane.tabs.updateActiveTabContent({ editorContent: "new" });
      flush();
      disk.set(`${root}/notes.md`, "other");
      const ok = beforeInstall();
      // The write before the install hangs on the read; its timer fires meanwhile.
      await vi.advanceTimersByTimeAsync(2_000);
      releaseRead.resolve();
      await ok;
    });
    await vi.advanceTimersByTimeAsync(3_000);
    await updating;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(app.autosaveCalls.length).toBeGreaterThan(0);
  } finally {
    vi.useRealTimers();
    app.dispose();
    await watcher.destroy();
  }
});
