// The real `App`, mounted: an open drawing, and every way out of the app. Apart from
// `desktop-tab-actions.vtest.ts`, because one process keeps too much memory for both.
import { createComponent, createRoot, createSignal, flush } from "solid-js";
import { onTestFinished, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@solidjs/testing-library";
import { toast } from "@ui-sdk/solid/toast";
import { EditorView } from "@codemirror/view";
import type { AIProvider } from "@markdraw/ai/types.ts";
import type { FSEntry } from "@markdraw/core/types.ts";
import { createFileAutosave } from "../../../../apps/desktop/src/lib/file-autosave.ts";
import { createFolder } from "../../../../apps/desktop/src/lib/folder.ts";
import { createFileLoader } from "../../../../apps/desktop/src/lib/file-loader.ts";
import type { OwnWrites } from "../../../../apps/desktop/src/lib/external-reload.ts";
import { createTabActions } from "../../../../apps/desktop/src/lib/tab-actions.ts";
import { _devSetDownloadProgress, _devSetPendingUpdate, _devSetUpdating } from "../../../../apps/desktop/src/lib/updater.ts";
import { drawingFiles } from "../../../../apps/desktop/src/components/drawing-files.ts";
import { createQuit, type Losses } from "../../../../apps/desktop/src/lib/quit.ts";
import { FileWatcher } from "../../../../apps/desktop/src/lib/watcher.ts";
import { createAppState, type AppState } from "./create-app-state.ts";
import { createPaneManager } from "./create-pane-manager.ts";
import type { PaneStore } from "./create-pane-store.ts";
import { setOpenRoots, setTabSession } from "@markdraw/core/tabs.ts";
import { confirm } from "../components/confirm-dialog.tsx";
import { switchLocale } from "@markdraw/i18n/solid";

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

// The real `App`, mounted: the reload bug lived in how App wires the startup
// (`runColdStart`, the session restore and the root-publishing effect), which
// calling the helpers directly cannot prove. Only the IPC is simulated.
describe("the mounted app, its drawings and its exit", () => {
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
  // The module of the converter waits for each answer, and holds the app that asked:
  // the ones a test left without an answer get it when that app is gone.
  const unanswered: (() => void)[] = [];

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
        const reply = () => this.onmessage?.({ data: { id, html: workerHtml, error: null } });
        if (workerAnswers) queueMicrotask(reply);
        else unanswered.push(reply);
      }
      terminate() {}
      addEventListener() {}
      removeEventListener() {}
    });
    const { App } = await import("../../../../apps/desktop/src/app.tsx");
    const view = render(() => createComponent(App, {}));
    disposeFixtures.push(async () => {
      view.unmount();
      for (const reply of unanswered.splice(0)) reply();
      await settleApp(3);
    });
    flush();
    await settleApp();
  }

  const tabIds = () => Array.from(document.querySelectorAll("[data-tab-id]"), (el) => el.getAttribute("data-tab-id"));
  const activeTabId = () => document.querySelector(".tab-bar-item-active")?.closest("[data-tab-id]")?.getAttribute("data-tab-id") ?? null;

  const tabIn = (index: number, id: string) =>
    document.querySelector<HTMLElement>(`[data-pane-index="${index}"] [data-tab-id="${id}"] .tab-bar-item`)!;
  const editorIn = (index: number) =>
    EditorView.findFromDOM(document.querySelector<HTMLElement>(`[data-pane-index="${index}"] .cm-editor`)!)!;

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
        await save({ elements: [{ ...opened, version: 3 }], appState: { viewBackgroundColor: "#ffffff", theme: "dark", scrollX: 90, zoom: { value: 2 } } });
        await settleApp();
        expect([isTemporary(), recents()]).toEqual([true, []]);
        await save({ elements: [{ ...opened, strokeColor: "#e03131" }] });
        await settleApp();
        expect([isTemporary(), recents()]).toEqual([false, ["one.excalidraw"]]);
      }, APP_TIMEOUT);

      it("a new background alone is a change of the person: the tab stays and the file is recorded", async () => {
        await openTemporary();
        const save = guest().save as (scene: unknown) => Promise<unknown>;
        await save({ elements: [box("one")], appState: { viewBackgroundColor: "#121212" } });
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
        for (const pane of [0, 1]) expect(guest(pane).drawingData).toEqual({ elements: first.elements, appState: APP_STATE, files: expect.objectContaining(FILES), from: "assistant" });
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
    const UPDATE = "Update and restart";
    const updateText = (list: string) =>
      `These files have changes that were not saved and will be lost when Markdraw restarts to update: ${list}. Update and restart anyway?`;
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
    let whileTrayIsMade = () => {};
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
      _devSetUpdating(false);
    });

    function answerSystem(command: string, args: Record<string, unknown>): Promise<unknown> | undefined {
      const arg = args as Record<string, any>;
      const run = async (action: () => unknown) => { await held.get(command); return action(); };
      switch (command) {
        // The answer that asks for a whole read: this disk has no reader of a part.
        case "read_dir_changes": return run(() => ({ whole: true, folders: [] }));
        case "read_dir":
          return run(() => [...disk.keys()].map((path) => path.slice(workspace.length + 1))
            .map((path) => ({ kind: "file", name: path, path })));
        case "session_unsaved": return Promise.resolve(true);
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
          if (arg.options?.id === "tray-show-hide") whileTrayIsMade();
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

    // MRK-193: the event of `mac_quit.rs` reaches `systemQuit` in the mounted app.
    describe("by the system", () => {
      const systemAsks = async (request: number) => {
        const listener = calls("plugin:event|listen").findLast((args) => args.event === "system-quit")!;
        callbacks[(listener.handler as number) - 1]!({ event: "system-quit", id: 1, payload: request });
        await settleApp();
      };
      const said = () => calls("system_quit_answer").map((args) => [args.request, args.said]);

      it("a draft keeps the app and is asked about, and Sair ends it once", async () => {
        await mount();
        await openDraft(0, "only in memory");
        await systemAsks(7);
        await vi.advanceTimersByTimeAsync(300);
        await settleApp();
        expect(said()).toEqual([[7, "working"], [7, "keep"]]);
        expect(dialogs(QUESTION)).toHaveLength(1);
        expect(log).not.toContain("exit 0");
        await press(QUESTION, "Quit");
        await vi.advanceTimersByTimeAsync(3_000);
        expect(log.filter((step) => /exit|destroy/.test(step))).toEqual(["exit 0"]);
      }, APP_TIMEOUT);

      it("writes the text typed just before, and then lets the system end the app", async () => {
        await mount();
        type(0, "typed ");
        await systemAsks(8);
        await vi.advanceTimersByTimeAsync(300);
        await settleApp();
        expect(disk.get(NOTES)).toBe("typed alpha");
        expect(said()).toEqual([[8, "working"], [8, "ready"]]);
      }, APP_TIMEOUT);

      // MRK-336: the event of `linux_quit.rs` and `win_quit.rs`.
      it("the last request writes the text, asks nothing about the draft, and is ready", async () => {
        // The app ends after it, so nothing gives the messages of drawings their voice back.
        const silence = vi.spyOn(drawingFiles, "silence");
        onTestFinished(() => { for (const { value: speak } of silence.mock.results) speak(); });
        await mount();
        type(0, "typed ");
        await openDraft(0, "only in memory");
        const listener = calls("plugin:event|listen").findLast((args) => args.event === "system-end")!;
        callbacks[(listener.handler as number) - 1]!({ event: "system-end", id: 1, payload: 9 });
        await settleApp();
        await vi.advanceTimersByTimeAsync(300);
        await settleApp();
        expect(disk.get(NOTES)).toBe("typed alpha");
        expect(said()).toEqual([[9, "ready"]]);
        expect(dialogs(QUESTION)).toHaveLength(0);
        expect([...disk.values()].join()).not.toContain("only in memory");
      }, APP_TIMEOUT);

      // MRK-335: Windows reads it when the session ends.
      it("knows about unsaved text and drafts at once, with no timer", async () => {
        await mount();
        const told = () => calls("session_unsaved").map((args) => args.reason !== null);
        expect(told()).toEqual([false]);
        type(0, "typed ");
        await settleApp();
        expect(told()).toEqual([false, true]);
        await vi.advanceTimersByTimeAsync(2_000);
        await settleApp();
        expect(disk.get(NOTES)).toBe("typed alpha");
        expect(told()).toEqual([false, true, false]);
        await openDraft(0, "only in memory");
        expect(told()).toEqual([false, true, false, true]);
      }, APP_TIMEOUT);
    });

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
        expect(dialogs(FILES)[0]!.textContent).toContain(updateText("alpha.md"));
        expect(log.filter((step) => /download|write/.test(step))).toEqual([]);
        await press(FILES, UPDATE);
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
          chats: { flush: async () => {} },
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
        const write = Promise.withResolvers<void>();
        // The queue is shared by the tests: this write must not stay on its way.
        onTestFinished(write.resolve);
        held.set(`write ${DRAWING}`, write.promise);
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
          else {
            const write = Promise.withResolvers<void>();
            // The queue is shared by the tests: this write must not stay on its way.
            onTestFinished(write.resolve);
            held.set(`write ${path}`, write.promise);
          }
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
        // A rename that gave up leaves its field open, and the end of the field says a word.
        document.querySelector(".tree-item [contenteditable]")?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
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
            refused: { steps: [nothing, "deleted"], kept: [], file: null }, hanging: { steps: [says(`“one.excalidraw” could not be deleted.${SILENT}`), "not deleted"], ...old },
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

        it.each(["rename", "delete"] as const)("a %s that gave up on a write that hung does nothing later, and works once the disk answers", async (gesture) => {
          await states.hanging();
          await gestures[gesture]();
          held.clear();
          for (const release of releases) release();
          await pass(1_000);
          expect([drawn(), disk.has(NEW), waiting()]).toEqual([["one", "last"], false, []]);
          document.querySelector(".tree-item [contenteditable]")?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
          await settleApp();
          await gestures[gesture]();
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

      // MRK-335: Windows reads it when the session ends.
      it("tells the system about it at the first stroke", async () => {
        await mount();
        await openDraft(0, "", /new scratch.*excalidraw/i);
        const told = () => calls("session_unsaved").map((args) => args.reason !== null);
        expect(told()).toEqual([false]);
        await draw(0, ["a"]);
        await settleApp();
        expect(told()).toEqual([false, true]);
      }, APP_TIMEOUT);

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

    it.each(["after the app opened", "while the tray is made"])("the menu of the tray follows the language of the app: %s", async (when) => {
      const change = () => switchLocale("pt-BR");
      onTestFinished(() => { whileTrayIsMade = () => {}; switchLocale("en"); flush(); });
      if (when === "while the tray is made") whileTrayIsMade = change;
      await mount();
      const rid = (id: string) => items.findIndex((item) => item.id === id) + 1;
      if (when === "after the app opened") change();
      await settleApp();
      const texts = new Map(calls("plugin:menu|set_text").map((args) => [args.rid, args.text]));
      expect(["tray-show-hide", "tray-open-folder", "tray-quit"].map((id) => texts.get(rid(id))))
        .toEqual(["Mostrar/Ocultar", "Abrir pasta…", "Sair"]);
    }, APP_TIMEOUT);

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
        await press(QUESTION, UPDATE);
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
        await press(QUESTION, UPDATE);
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
          expect(dialogs(FILES)[0]!.textContent).toContain(updateText("one.excalidraw"));
          expect(log).not.toContain("download");
        }

        it("asks before the download, and does not write the accepted one behind the person", async () => {
          await askedBeforeDownload();
          await press(FILES, UPDATE);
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
          await press(FILES, UPDATE);
          await pass(300);
          held.clear();
          download.reject(new Error("no network"));
          await pass(1_000);
          expect([log.filter(isStep), drawn()]).toEqual([["download", `write ${DRAWING}`], ["one", "last"]]);
        }, APP_TIMEOUT);

        it("Cancelar in a question that is open when the install starts writes nothing: the app restarts", async () => {
          await askedBeforeDownload();
          await press(FILES, UPDATE);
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
        await press(QUESTION, UPDATE);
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

      describe("and the close button of the window meanwhile (MRK-196)", () => {
        const ends = () => log.filter((step) => /install|restart|exit|destroy/.test(step));

        // The choice that hides the window: nothing below is because of "Quit app".
        beforeEach(() => localStorage.setItem("markdraw-window-close-behavior", "tray"));

        it("during the download asks about a draft: Cancel keeps the app and the download, Quit ends it", async () => {
          await mount();
          await offerUpdate();
          await press(OFFER, INSTALL);
          await openDraft(0, "made meanwhile");
          await leave("close button");
          expect(dialogs(QUESTION)).toHaveLength(1);
          expect(windowVisible).toBe(true);
          await press(QUESTION, "Cancel");
          expect([ends(), progressShown()]).toEqual([[], true]);

          await leave("close button");
          await press(QUESTION, "Quit");
          await vi.advanceTimersByTimeAsync(3_000);
          expect(ends()).toEqual(["exit 0"]);
        }, APP_TIMEOUT);

        it("during the install does nothing, and the app restarts by itself", async () => {
          await mount();
          await offerUpdate();
          await press(OFFER, INSTALL);
          download.resolve(91);
          await settleApp();
          await vi.advanceTimersByTimeAsync(300);
          await leave("close button");
          await vi.advanceTimersByTimeAsync(3_000);
          expect([ends(), windowVisible, dialogs(QUESTION).length]).toEqual([["install"], true, 0]);
          install.resolve();
          await settleApp();
          await vi.advanceTimersByTimeAsync(3_000);
          expect(ends()).toEqual(["install", "restart"]);
        }, APP_TIMEOUT);

        it("after a download that failed hides the window again, as the person chose", async () => {
          await mount();
          await offerUpdate();
          await press(OFFER, INSTALL);
          download.reject(new Error("no network"));
          await settleApp();
          await vi.advanceTimersByTimeAsync(300);
          await leave("close button");
          await vi.advanceTimersByTimeAsync(300);
          expect(ends()).toEqual([]);
          expect(calls("plugin:window|hide").length + calls("hide_main_window").length).toBeGreaterThan(0);
        }, APP_TIMEOUT);
      });

      it("a Quit while the question of the update is open does not open a second one", async () => {
        await mount();
        await openDraft(0, "only in memory");
        await offerUpdate();
        await press(OFFER, INSTALL);
        await leave("tray");
        await vi.advanceTimersByTimeAsync(3_000);
        expect(dialogs(QUESTION)).toHaveLength(1);
        expect(log).not.toContain("exit 0");
        await press(QUESTION, UPDATE);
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
        chats: { flush: async () => {} },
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
