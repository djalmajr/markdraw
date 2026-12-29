// MRK-153: files opened in a row must all end up showing their own content.
//
// Seen twice in the real app: after a double click and another open 48 to 93 ms
// later, the last file stayed empty until its tab was activated again. This
// model drives the REAL pane manager, tab store, app state, tab actions
// (apps/desktop/src/lib/tab-actions.ts) and file loader (file-loader.ts). Only
// the IPC and the worker behind the converter are doubles; the converter
// itself is the real `packages/core/src/converter.ts`, and its answers are
// actions for the reads, so they arrive in any order.
//
// Run with `--conditions browser` (see duplicate-tab-ids.tear.ts): the app runs
// Solid's browser build, where writes are staged until a flush.
//
// Each action is one task, as the app delivers it, and `endTask` is the end of
// that task: promise continuations and Solid's queued flush. `tick` runs the
// loader's `setTimeout(0)` yields, so a gesture can land between any two steps
// of a load.
//   click         a tree row click
//   secondClick   the rest of a real double click after `click`: the browser
//                 sends `click` then `dblclick`, with a flush between them
//   doubleClick   the same gesture sent by one script (the e2e engine's
//                 double tap): three handlers in one task, with no flush
//   openFolder    another workspace opened: folder.ts `openRootPath` publishes
//                 the root and selects it in the active pane. It also holds an
//                 `a.md`, with another text
//   closeFolder   that workspace closed, as folder.ts `requestCloseRoot` does
//                 it: its tabs close in every pane, the MCP registry answers,
//                 then `removeRoot` publishes
//   diskEvent     a watcher event for a file whose text did not change
//
// `openFolder` is the order that used to leave a file empty (README.md): the
// loader took the new selected root as "another file was opened" and gave up.
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import type { VirtualHostClock } from "@anomaly/tear/host";
// DOM globals must exist before the app-state graph loads.
import "./conversion-generation-dom.ts";
import { createRoot, createSignal, flush, runWithOwner } from "solid-js";
import { createAppState, type AppState } from "@markdraw/ui/composables/create-app-state.ts";
import { createPaneManager, type PaneManager } from "@markdraw/ui/composables/create-pane-manager.ts";
import { createFileLoader } from "../../../apps/desktop/src/lib/file-loader.ts";
import { createTabActions } from "../../../apps/desktop/src/lib/tab-actions.ts";
import { FileWatcher } from "../../../apps/desktop/src/lib/watcher.ts";
import { createConverter } from "../../core/src/converter.ts";
import type { FSEntry } from "../../core/src/types.ts";

/** A Worker stand-in for the real converter: answers with the file's own
 *  text, or, when the next worker is armed to fail, dies on its first
 *  post. The converter, the loader and the app state are the real ones. */
class FakeWorker {
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: ErrorEvent) => void) | null = null;
  onmessageerror: ((e: MessageEvent) => void) | null = null;
  constructor(private readonly fails: boolean) {}
  postMessage(msg: Record<string, unknown>) {
    if (this.fails) {
      queueMicrotask(() => this.onerror?.({} as ErrorEvent));
      return;
    }
    const source = (msg.processedContent ?? msg.fileContent ?? "") as string;
    queueMicrotask(() => this.onmessage?.({ data: { id: msg.id, html: source === "" ? "" : `<p>${source}</p>`, error: null } } as MessageEvent));
  }
  terminate() {}
}

const ROOT = "root";
const ROOT_PATH = "/ws";
const OTHER_ROOT = "other";
const OTHER_PATH = "/other";
const MAX_STEPS = 24;

// The disk. `text` is what the editor must hold and `html` what the preview
// must hold once the file is open: written by hand, one line per file, never
// computed from the code under test.
const FILES = [
  { root: ROOT, name: "a.md", text: "alpha", html: "<p>alpha</p>" },
  { root: ROOT, name: "b.adoc", text: "beta", html: "<p>beta</p>" },
  { root: ROOT, name: "c.md", text: "gamma", html: "<p>gamma</p>" },
  // An empty document converts to nothing; a data file has no preview at all.
  { root: ROOT, name: "empty.md", text: "", html: "" },
  { root: ROOT, name: "data.json", text: "{}", html: "" },
  // An image never reads text: its viewer takes the file from the disk itself.
  { root: ROOT, name: "pic.png", text: "", html: "" },
  // The same relative path in the other folder: only the root tells them apart.
  { root: OTHER_ROOT, name: "a.md", text: "other alpha", html: "<p>other alpha</p>" },
] as const;
const diskPath = (f: (typeof FILES)[number]) => `${f.root === ROOT ? ROOT_PATH : OTHER_PATH}/${f.name}`;
const fileOf = (root: string, name: string) => FILES.find((f) => f.root === root && f.name === name)!;
const entryOf = (i: number): FSEntry => ({ kind: "file", name: FILES[i]!.name, path: FILES[i]!.name });

type Act =
  | { op: "click"; file: number }
  | { op: "secondClick"; file: number }
  | { op: "tabClick"; pane: number; index: number }
  | { op: "closeTab"; pane: number; index: number }
  | { op: "reopen" }
  | { op: "split" }
  | { op: "switchPane"; pane: number }
  | { op: "tick" }
  | { op: "read"; which: "oldest" | "newest" }
  | { op: "convert"; which: "oldest" | "newest" }
  | { op: "doubleClick"; file: number }
  | { op: "moveTab"; pane: number; index: number }
  | { op: "diskEvent"; file: number; source: "focused" | "recursive" }
  | { op: "history"; back: boolean }
  | { op: "openFolder" }
  | { op: "closeFolder" }
  | { op: "workerFails" }
  | { op: "settle" };

interface Pending { path: string; answer: () => void }
interface App {
  state: AppState;
  manager: PaneManager;
  actions: ReturnType<typeof createTabActions>;
  loader: ReturnType<typeof createFileLoader>;
  setRootPaths: (paths: Map<string, string>) => void;
  reads: Pending[];
  conversions: Pending[];
  readCount: number;
  /** Reads the gestures so far may cost: one for each file they have to load. */
  requests: number;
  settled: boolean;
  expectedRoots: Map<string, string | null>;
  clock: VirtualHostClock;
  /** Arms the next worker the converter creates to die on its first post. */
  failNextWorker: () => void;
  dispose: () => void;
}
interface PaneSnap {
  tabs: { file: string; needsLoad: boolean; pinned: boolean }[];
  active: string | null;
  activeRoot: string | null;
  needsLoad: boolean;
  loading: boolean;
  selected: string | null;
  root: string | null;
  /** The root the last gesture on this pane must leave selected, when known. */
  expectedRoot: string | null;
  editor: string;
  html: string;
}
interface Snap {
  panes: PaneSnap[];
  activePane: number;
  otherOpen: boolean;
  reads: string[];
  conversions: string[];
  readCount: number;
  requests: number;
  settled: boolean;
}

/** What a macrotask boundary does in the app: promise continuations run, then
 *  Solid's queued flush publishes the staged writes. */
async function endTask() {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
  flush();
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
  flush();
}

const appHost = host<App, Act, void, Snap>({
  clock: "virtual",
  open: (ctx) => {
    localStorage.clear();
    const reads: Pending[] = [];
    const conversions: Pending[] = [];
    let app!: App;
    const invoke = (command: string, args: Record<string, unknown>) => {
      if (command === "plugin:event|listen") return Promise.resolve(1);
      if (command !== "read_file") return Promise.resolve(undefined);
      app.readCount += 1;
      const path = args.path as string;
      return new Promise<string>((resolve) => {
        const file = FILES.find((f) => diskPath(f) === path)!;
        reads.push({ path, answer: () => resolve(file.text) });
      });
    };
    const w = globalThis as unknown as { window: Record<string, unknown> };
    w.window["__TAURI_INTERNALS__"] = { invoke, transformCallback: () => 1 };
    w.window["__TAURI_EVENT_PLUGIN_INTERNALS__"] = { unregisterListener: () => {} };
    let failNext = false;
    const { convertAdoc, convertMarkdown } = createConverter(
      () => new FakeWorker(failNext && (failNext = false)) as unknown as Worker,
    );
    app = createRoot((dispose) => {
      const manager: PaneManager = createPaneManager({
        onTabSelected: (pane, tab) => { void actions.selectTab(pane, tab); },
      });
      const state = createAppState({
        applyTheme: () => {},
        convertAdoc: convertAdoc as never,
        convertMarkdown: convertMarkdown as never,
        getStoredTheme: () => "system" as never,
        paneManager: manager,
      });
      const [rootPaths, setRootPaths] = createSignal(new Map([[ROOT, ROOT_PATH]]));
      const loader = createFileLoader({ rootPaths, state, watcher: new FileWatcher(() => {}) });
      const actions: ReturnType<typeof createTabActions> = createTabActions({
        state,
        rootPaths,
        syncWatcher: loader.syncWatcher,
        loadTabContent: loader.loadTabContent,
        loadFileContent: loader.loadFileContent,
      });
      return {
        loader, state, manager, actions, setRootPaths, reads, conversions, readCount: 0, requests: 0,
        settled: false, expectedRoots: new Map(), clock: ctx.clock!, dispose,
        failNextWorker: () => { failNext = true; },
      };
    });
    app.state.addRoot({ collapsed: false, entries: FILES.flatMap((f, i) => f.root === ROOT ? [entryOf(i)] : []), id: ROOT, name: "ws" });
    flush();
    return app;
  },
  act: async (app, a) => {
    app.settled = false;
    const run = (fn: () => unknown) => { runWithOwner(null, () => { void fn(); }); };
    const take = (list: Pending[], which: "oldest" | "newest") =>
      (which === "oldest" ? list.shift() : list.pop())?.answer();
    // A loaded tab with a preview is shown again without a read. A loaded file
    // that has no preview is read again when it is opened again.
    const cost = ({ root, name, html }: (typeof FILES)[number]) => {
      const tab = app.manager.activePane().tabs.findTabByFile(name, root);
      return tab && !tab.needsLoad && html !== "" ? 0 : 1;
    };
    const otherOpen = () => app.state.roots().has(OTHER_ROOT);
    // Opening a file selects its root, opening a folder selects the folder, and
    // no answer that comes later changes that.
    const expectRoot = (root: string | null, pane = app.manager.activePane()) => {
      app.expectedRoots.set(pane.paneId, root);
    };
    switch (a.op) {
      case "click":
        app.requests += cost(FILES[a.file]!);
        expectRoot(FILES[a.file]!.root);
        run(() => app.actions.openFile(entryOf(a.file), FILES[a.file]!.root));
        break;
      case "secondClick":
        app.requests += cost(FILES[a.file]!);
        expectRoot(FILES[a.file]!.root);
        run(() => app.actions.openFile(entryOf(a.file), FILES[a.file]!.root));
        await endTask();
        run(() => app.actions.openFile(entryOf(a.file), FILES[a.file]!.root, true));
        break;
      case "tabClick": {
        app.manager.setActivePane(a.pane);
        await endTask();
        const tab = app.manager.activePane().tabs.tabs()[a.index];
        if (tab?.needsLoad) app.requests += 1;
        if (tab) expectRoot(tab.rootId);
        if (tab) run(() => app.actions.activateTab(app.manager.activePane(), tab.id));
        break;
      }
      case "closeTab": {
        app.requests += 1;
        const pane = app.manager.panes()[a.pane];
        if (pane) expectRoot(null, pane);
        const tab = pane?.tabs.tabs()[a.index];
        if (pane && tab) run(() => app.actions.closeTabs(pane, [tab.id]));
        break;
      }
      case "reopen":
        expectRoot(null);
        app.requests += 1;
        run(() => app.manager.activePane().tabs.reopenClosedTab());
        await endTask();
        // A tab of a closed folder has nothing to show: it is closed again.
        run(() => {
          const pane = app.manager.activePane();
          const tab = pane.tabs.getActiveTab();
          if (tab?.rootId === OTHER_ROOT && !otherOpen()) app.actions.closeTabs(pane, [tab.id]);
        });
        break;
      case "split":
        run(() => app.manager.splitFromActive());
        break;
      case "switchPane":
        app.manager.setActivePane(a.pane);
        break;
      case "openFolder":
        if (!otherOpen()) {
          app.setRootPaths(new Map([[ROOT, ROOT_PATH], [OTHER_ROOT, OTHER_PATH]]));
          app.state.addRoot({ collapsed: false, entries: [entryOf(FILES.length - 1)], id: OTHER_ROOT, name: "other" });
        }
        app.state.setSelectedRootId(OTHER_ROOT);
        expectRoot(OTHER_ROOT);
        app.state.setLoading(false);
        break;
      case "closeFolder":
        // The neighbour each pane shows next may have to load.
        app.requests += app.manager.panes().length;
        run(() => { for (const pane of app.manager.panes()) pane.tabs.closeTabsByRoot(OTHER_ROOT); });
        await endTask();
        app.setRootPaths(new Map([[ROOT, ROOT_PATH]]));
        app.state.removeRoot(OTHER_ROOT);
        await endTask();
        // The tree goes back to the folder of the document that stayed.
        for (const pane of app.manager.panes()) expectRoot(pane.tabs.getActiveTab() ? ROOT : null, pane);
        break;
      case "tick":
        await app.clock.advanceMs(1);
        break;
      case "read":
        take(app.reads, a.which);
        break;
      case "convert":
        take(app.conversions, a.which);
        break;
      case "doubleClick":
        app.requests += cost(FILES[a.file]!);
        expectRoot(FILES[a.file]!.root);
        run(() => app.actions.openFile(entryOf(a.file), FILES[a.file]!.root));
        run(() => app.actions.openFile(entryOf(a.file), FILES[a.file]!.root));
        run(() => app.actions.openFile(entryOf(a.file), FILES[a.file]!.root, true));
        break;
      case "moveTab":
        app.expectedRoots.clear();
        app.requests += 2;
        run(() => { const t = app.manager.panes()[a.pane]?.tabs.tabs()[a.index]; if (t) app.actions.moveTab(t.id, a.pane); });
        break;
      case "diskEvent":
        // One refresh per pane, and one more for a load it catches half way.
        app.requests += 4;
        run(() => app.loader.handleWatcherChange([diskPath(FILES[a.file]!)], a.source));
        break;
      case "history":
        expectRoot(null);
        app.requests += 1;
        run(() => {
          // navigation.ts `navigateToStackEntry`.
          const index = app.state.navIndex() + (a.back ? -1 : 1);
          const target = app.state.navStack()[index];
          const entry = target && app.state.findEntryByPath(target.path, target.rootId);
          if (!entry) return;
          app.state.setNavIndex(index);
          const pane = app.manager.activePane();
          const tab = pane.tabs.findTabByFile(target.path, target.rootId);
          if (tab) return app.actions.activateTab(pane, tab.id);
          return app.actions.openFile(entry, target.rootId, false, false);
        });
        break;
      case "workerFails":
        app.failNextWorker();
        break;
      case "settle":
        for (let quiet = 0; quiet < 3;) {
          await app.clock.advanceMs(1);
          await endTask();
          if (app.reads.length + app.conversions.length === 0) { quiet += 1; continue; }
          quiet = 0;
          take(app.reads, "oldest");
          take(app.conversions, "oldest");
          await endTask();
        }
        app.settled = true;
        break;
    }
    await endTask();
  },
  observe: (app) => ({
    panes: app.manager.panes().map((p) => ({
      tabs: p.tabs.tabs().map((t) => ({ file: t.filePath, needsLoad: !!t.needsLoad, pinned: t.isPinned })),
      active: p.tabs.getActiveTab()?.filePath ?? null,
      activeRoot: p.tabs.getActiveTab()?.rootId ?? null,
      needsLoad: !!p.tabs.getActiveTab()?.needsLoad,
      loading: p.loading(),
      selected: p.selectedFile()?.path ?? null,
      root: p.selectedRootId(),
      expectedRoot: app.expectedRoots.get(p.paneId) ?? null,
      editor: p.editorContent(),
      html: p.html(),
    })),
    activePane: app.manager.activePaneIndex(),
    otherOpen: app.state.roots().has(OTHER_ROOT),
    reads: app.reads.map((r) => r.path),
    conversions: app.conversions.map((c) => c.path),
    readCount: app.readCount,
    requests: app.requests,
    settled: app.settled,
  }),
  close: (app) => { app.dispose(); },
});

interface State { lastClick: number | null }

export default test<Act, State, { app: typeof appHost }>({
  id: "open-file-from-tree: files opened in a row all show their own content [MRK-153]",
  maxSteps: MAX_STEPS,
  hosts: { app: appHost },
  state: (): State => ({ lastClick: null }),
  choices(w): Choice<Act>[] {
    if (w.step >= MAX_STEPS) return [choice<Act>({ op: "settle" })];
    const s = w.snapshots.app;
    const out: Choice<Act>[] = [];
    const files = FILES.flatMap((f, file) => f.root === ROOT || s.otherOpen ? [file] : []);
    files.forEach((file) => out.push(choice<Act>({ op: "click", file }, 2)));
    if (w.state.lastClick !== null) out.push(choice<Act>({ op: "secondClick", file: w.state.lastClick }, 8));
    s.panes.forEach((pane, pi) => {
      pane.tabs.forEach((_t, index) => {
        out.push(choice<Act>({ op: "tabClick", pane: pi, index }, 1));
        out.push(choice<Act>({ op: "closeTab", pane: pi, index }, 1));
        out.push(choice<Act>({ op: "moveTab", pane: pi, index }, 1));
      });
      if (s.panes.length > 1 && pi !== s.activePane) out.push(choice<Act>({ op: "switchPane", pane: pi }, 2));
    });
    if (s.panes.length === 1) out.push(choice<Act>({ op: "split" }, 1));
    out.push(choice<Act>({ op: "reopen" }, 1), choice<Act>({ op: "openFolder" }, 3));
    if (s.otherOpen) out.push(choice<Act>({ op: "closeFolder" }, 3));
    out.push(choice<Act>({ op: "tick" }, 8));
    if (s.reads.length) out.push(choice<Act>({ op: "read", which: "oldest" }, 5));
    if (s.reads.length > 1) out.push(choice<Act>({ op: "read", which: "newest" }, 4));
    if (s.conversions.length) out.push(choice<Act>({ op: "convert", which: "oldest" }, 5));
    if (s.conversions.length > 1) out.push(choice<Act>({ op: "convert", which: "newest" }, 4));
    files.forEach((file) => {
      out.push(choice<Act>({ op: "doubleClick", file }, 1));
      out.push(choice<Act>({ op: "diskEvent", file, source: "focused" }, 1));
      out.push(choice<Act>({ op: "diskEvent", file, source: "recursive" }, 1));
    });
    out.push(choice<Act>({ op: "history", back: true }, 1), choice<Act>({ op: "history", back: false }, 1));
    out.push(choice<Act>({ op: "workerFails" }, 2));
    out.push(choice<Act>({ op: "settle" }, 2));
    return out;
  },
  act(w, a) {
    if (a.op === "click") w.state.lastClick = a.file;
    else if (a.op !== "tick" && a.op !== "read" && a.op !== "convert") w.state.lastClick = null;
    w.hosts.app.send(a);
  },
  check(w) {
    const s = w.snapshots.app;
    s.panes.forEach((pane, i) => {
      const shown = `pane ${i}: ${JSON.stringify(pane)}`;
      assert(pane.root !== OTHER_ROOT || s.otherOpen, "selected-folder-is-open", shown);
      if (pane.active === null) return;
      const file = fileOf(pane.activeRoot!, pane.active);
      assert(pane.selected === pane.active, "selection-follows-tab", shown);
      if (pane.expectedRoot) assert(pane.root === pane.expectedRoot, "root-of-last-gesture", shown);
      // An old answer never lands in another tab, at any moment. A failed
      // conversion shows its error message instead of the preview.
      assert(pane.html === "" || pane.html === file.html || pane.html.startsWith('<div class="error">Error converting file:'), "preview-of-own-file", shown);
      if (!pane.needsLoad) assert(pane.editor === file.text, "editor-of-own-file", shown);
      if (!s.settled) return;
      // When nothing is loading, the tab in front has no `needsLoad` left:
      // a load that gave up starts again, and a failed conversion opens
      // the text in Edit with the buttons on instead of waiting forever.
      assert(!pane.loading && !pane.needsLoad, "front-tab-loaded-when-nothing-loading", shown);
      assert(!pane.needsLoad, "active-tab-loaded", shown);
      assert(!pane.loading, "loading-ends", shown);
      // A worker that failed leaves the error message, with the text kept;
      // the next open converts on a new worker.
      assert(pane.html === file.html || pane.html.startsWith('<div class="error">Error converting file:'), "preview-shown", shown);
    });
    assert(s.readCount <= s.requests, "one-read-per-open", `${s.readCount} reads for ${s.requests} requests`);
  },
});
