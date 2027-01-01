// MRK-202: who enters the history of "Go back" and "Go forward". The real state,
// loader, tab actions and navigation of the mounted app, without the screen: a
// click on a tab, Ctrl+Tab, a tab that closes, the focus that goes to the other
// pane and the file that opens enter; what the app does by itself does not. The
// disk-answering walk over entries no tree lists is in desktop-history.vtest.ts.
import { createRoot, createSignal, flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FSEntry } from "@markdraw/core/types.ts";
import { setTabSession } from "@markdraw/core/tabs.ts";
import { createFileLoader } from "../../../../apps/desktop/src/lib/file-loader.ts";
import { createTabActions } from "../../../../apps/desktop/src/lib/tab-actions.ts";
import { FileWatcher } from "../../../../apps/desktop/src/lib/watcher.ts";
import { makeScratchEntry, SCRATCH_ROOT_ID } from "../../../../apps/desktop/src/lib/scratch.ts";
import { createNavigation } from "../../../../apps/desktop/src/lib/navigation.ts";
import { createAppState } from "./create-app-state.ts";
import { createPaneManager } from "./create-pane-manager.ts";
import { createSessionRestore } from "./create-pane-store.ts";

const workspace = "/w";
const file = (name: string, path = name): FSEntry => ({ kind: "file", name, path });
const a = file("a.md");
const b = file("b.md");
const c = file("c.md");
const image = file("img.png");

const invoke = vi.fn<(command: string, args?: Record<string, unknown>) => Promise<unknown>>();
const disposers: (() => void)[] = [];

interface Setup {
  state: ReturnType<typeof createAppState>;
  paneManager: ReturnType<typeof createPaneManager>;
  actions: ReturnType<typeof createTabActions>;
  loader: ReturnType<typeof createFileLoader>;
  navigation: ReturnType<typeof createNavigation>;
  /** `handleActivateTab` of app.tsx: the tab bar, Ctrl+Tab and the walk all lead
   *  through it — the pane of the tab becomes the active one (apps/desktop/src/
   *  app.tsx:4156-4161). */
  handleActivateTab: (tabId: string, paneIndex: number) => Promise<void> | void;
  /** The tree-click open: a pinned tab of the pane in use (MRK-202 keeps the
   *  push of the loader, which names the pane it opened the file in). */
  open: (entry: FSEntry, pinned?: boolean) => Promise<void>;
  stack: () => string[];
}

function setup(): Setup {
  const watcher = new FileWatcher(() => {});
  const made = createRoot((dispose) => {
    disposers.push(dispose, () => { void watcher.destroy(); });
    const paneManager = createPaneManager({
      onTabSelected: (pane, tab) => { void actions.selectTab(pane, tab); },
    });
    const state = createAppState({
      paneManager,
      applyTheme: () => {},
      getStoredTheme: () => "system",
      convertAdoc: async () => ({ html: "", frontmatter: null }),
      convertMarkdown: async ({ fileContent }: { fileContent: string }) => ({ html: `<p>${fileContent}</p>`, frontmatter: null }),
    });
    const [rootPaths, setRootPaths] = createSignal(new Map([[workspace, workspace]]));
    const loader = createFileLoader({ state, rootPaths, watcher });
    const actions = createTabActions({
      state, rootPaths, syncWatcher: loader.syncWatcher,
      loadTabContent: loader.loadTabContent, loadFileContent: loader.loadFileContent,
    });
    // The wiring app.tsx gives the navigation (apps/desktop/src/app.tsx:1830-1843).
    const navigation = createNavigation({
      loadFileContent: loader.loadFileContent,
      rootPaths,
      state,
      tabStore: () => state.paneManager.activePane().tabs,
      onActivateTab: (tabId, paneId) => {
        const index = state.paneManager.panes().findIndex((pane) => pane.paneId === paneId);
        void handleActivateTab(tabId, index >= 0 ? index : state.paneManager.activePaneIndex());
      },
      onOpenFile: (entry, rootId, pinned, pushHistory) => actions.openFile(entry, rootId, pinned, pushHistory),
    });
    function handleActivateTab(tabId: string, paneIndex: number) {
      const pane = state.paneManager.panes()[paneIndex];
      if (!pane?.tabs.getTab(tabId)) return;
      state.paneManager.setActivePane(paneIndex);
      return actions.activateTab(pane, tabId);
    }
    return { state, actions, loader, navigation, handleActivateTab, setRootPaths };
  });
  const state = made.state;
  state.addRoot({ id: workspace, name: "w", collapsed: false, entries: [a, b, c, image] });
  made.setRootPaths(new Map([[workspace, workspace]]));
  const open = async (entry: FSEntry, pinned = true) => {
    const opened = made.actions.openFile(entry, workspace, pinned);
    await vi.advanceTimersByTimeAsync(10);
    await opened;
    flush();
  };
  flush();
  const stack = () => state.navStack().map((e) => `${e.path}@${e.paneId}`);
  return { state, ...state, actions: made.actions, loader: made.loader, navigation: made.navigation,
    handleActivateTab: made.handleActivateTab, open, stack } as Setup;
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  invoke.mockImplementation(async (command, args) => {
    if (command === "read_dir") return [a, b, c, image];
    if (command === "read_file") return `text of ${String(args?.path)}`;
    if (command === "plugin:event|listen") return 1;
    return undefined;
  });
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke, transformCallback: () => 1 });
  vi.stubGlobal("__TAURI_EVENT_PLUGIN_INTERNALS__", { unregisterListener: vi.fn() });
});

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  vi.clearAllTimers();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  invoke.mockReset();
});

describe("the history of \"Go back\" over the mounted app (MRK-202)", () => {
  it("A1: opening A, B and C and clicking the tab of A; the walk goes back to C and B and forward again", async () => {
    const { state, open, stack, handleActivateTab, navigation } = setup();
    await open(a);
    await open(b);
    await open(c);
    expect([stack(), state.navIndex()]).toEqual([["a.md@pane-0", "b.md@pane-0", "c.md@pane-0"], 2]);

    // A click on the tab of A (the tab bar leads through handleActivateTab).
    const pane = state.paneManager.activePane();
    await handleActivateTab(pane.tabs.findTabByFile("a.md", workspace)!.id, 0);
    expect([stack(), state.navIndex()]).toEqual(
      [["a.md@pane-0", "b.md@pane-0", "c.md@pane-0", "a.md@pane-0"], 3],
    );

    navigation.handleGoBack();
    flush();
    expect([stack(), state.navIndex(), pane.tabs.getActiveTab()?.fileName]).toEqual(
      [["a.md@pane-0", "b.md@pane-0", "c.md@pane-0", "a.md@pane-0"], 2, "c.md"],
    );
    navigation.handleGoBack();
    flush();
    expect([state.navIndex(), pane.tabs.getActiveTab()?.fileName]).toEqual([1, "b.md"]);
    // H7: the walk itself made no entry: the stack is what the gestures wrote.
    navigation.handleGoForward();
    flush();
    expect([state.navIndex(), pane.tabs.getActiveTab()?.fileName]).toEqual([2, "c.md"]);
    navigation.handleGoForward();
    flush();
    expect([stack(), state.navIndex(), pane.tabs.getActiveTab()?.fileName, state.canGoForward()]).toEqual(
      [["a.md@pane-0", "b.md@pane-0", "c.md@pane-0", "a.md@pane-0"], 3, "a.md", false],
    );
  });

  it("A2: Ctrl+Tab and a tab that closes enter; \"Go back\" opens the closed one again", async () => {
    const { state, paneManager, actions, open, stack, handleActivateTab, navigation } = setup();
    await open(a);
    await open(b);
    const pane = paneManager.activePane();

    // Ctrl+Tab: cycleTab ends in handleActivateTab (apps/desktop/src/app.tsx:4384-4391).
    await handleActivateTab(pane.tabs.findTabByFile("a.md", workspace)!.id, 0);
    expect([stack(), state.navIndex()]).toEqual(
      [["a.md@pane-0", "b.md@pane-0", "a.md@pane-0"], 2],
    );

    // The tab of just before closes: the one that takes its place enters.
    actions.closeTabs(pane, [pane.tabs.findTabByFile("a.md", workspace)!.id]);
    flush();
    expect([stack(), state.navIndex()]).toEqual(
      [["a.md@pane-0", "b.md@pane-0", "a.md@pane-0", "b.md@pane-0"], 3],
    );

    // "Go back" shows the document of just before: the closed A comes back,
    // through the preview surface, not as a pinned tab (MRK-71).
    navigation.handleGoBack();
    flush();
    await vi.advanceTimersByTimeAsync(10);
    flush();
    const shown = pane.tabs.getActiveTab();
    expect([state.navIndex(), pane.selectedFile()?.path, shown?.isPinned]).toEqual([2, "a.md", false]);
  });

  it("H5: after \"Go back\", a change of tab takes away what was ahead", async () => {
    const { state, open, stack, handleActivateTab, navigation } = setup();
    await open(a);
    await open(b);
    await open(c);
    const pane = state.paneManager.activePane();
    await handleActivateTab(pane.tabs.findTabByFile("a.md", workspace)!.id, 0);
    navigation.handleGoBack();
    // The click comes in a later turn than the walk.
    await vi.advanceTimersByTimeAsync(0);
    flush();
    expect(state.navIndex()).toBe(2);

    await handleActivateTab(pane.tabs.findTabByFile("b.md", workspace)!.id, 0);
    expect([stack(), state.navIndex(), state.canGoForward()]).toEqual(
      [["a.md@pane-0", "b.md@pane-0", "c.md@pane-0", "b.md@pane-0"], 3, false],
    );
  });

  it("A3/H2: \"Go back\" from the second pane takes the first one in use, and the image stays", async () => {
    const { state, paneManager, open, stack, navigation } = setup();
    await open(a);
    paneManager.splitFromActive();
    flush();
    await open(image);
    expect([stack(), state.navIndex(), paneManager.activePaneIndex()]).toEqual(
      [["a.md@pane-0", "img.png@pane-1"], 1, 1],
    );

    navigation.handleGoBack();
    flush();
    const [left, right] = paneManager.panes();
    expect([state.navIndex(), paneManager.activePaneIndex(), left!.selectedFile()?.path]).toEqual([0, 0, "a.md"]);
    // The image stays where it is: the second pane keeps it, in its own tab.
    expect(right!.tabs.getActiveTab()?.filePath).toBe("img.png");
    expect(right!.selectedFile()?.path).toBe("img.png");
  });

  it("H3: the same document in the two panes is two entries; walking to the other one takes its pane", async () => {
    const { state, paneManager, open, stack, navigation } = setup();
    await open(a);
    paneManager.splitFromActive();
    flush();
    await open(a);
    // Two equal entries do not follow each other: each one names its pane.
    expect([stack(), state.navIndex()]).toEqual([["a.md@pane-0", "a.md@pane-1"], 1]);

    // The focus that goes to the first pane enters, with that pane: the stack
    // ends there, so there is nothing ahead of it.
    paneManager.setActivePane(0);
    flush();
    expect([stack(), state.navIndex(), state.canGoForward()]).toEqual(
      [["a.md@pane-0", "a.md@pane-1", "a.md@pane-0"], 2, false],
    );

    // "Go back" lands on the entry of the other pane and puts it in use.
    navigation.handleGoBack();
    flush();
    expect([state.navIndex(), paneManager.activePaneIndex()]).toEqual([1, 1]);
  });

  it("an entry whose pane has no tab of it any more goes to the pane that shows it, and leads there once", async () => {
    const { state, paneManager, actions, open, stack, navigation } = setup();
    await open(a);
    paneManager.splitFromActive();
    flush();
    await open(a);
    for (const index of [0, 1]) {
      paneManager.setActivePane(index);
      flush();
    }
    expect(stack()).toEqual(["a.md@pane-0", "a.md@pane-1", "a.md@pane-0", "a.md@pane-1"]);
    const left = paneManager.panes()[0]!;
    actions.closeTabs(left, left.tabs.tabs().map(({ id }) => id));
    flush();

    navigation.handleGoBack();
    flush();
    expect([stack()[2], state.navIndex(), paneManager.activePaneIndex()]).toEqual(["a.md@pane-1", 2, 1]);
    // What is ahead is the document on the screen: there is nowhere to go.
    expect(state.canGoForward()).toBe(false);
  });

  it("A4: a tab that moves and a pane that closes take their entries along, and the walk still leads there", async () => {
    const { state, paneManager, actions, open, stack, navigation } = setup();
    await open(a);
    paneManager.splitFromActive();
    flush();
    await open(b);
    expect(stack()).toEqual(["a.md@pane-0", "b.md@pane-1"]);
    const [, right] = paneManager.panes();
    const tab = right!.tabs.findTabByFile("b.md", workspace)!;

    // The tab goes to the first pane: its entry goes with it (MRK-202).
    actions.moveTab(tab.id, 1);
    flush();
    expect(stack()).toEqual(["a.md@pane-0", "b.md@pane-0"]);

    // The second pane closes, empty: what it owned had come along, and nothing
    // new is asked to be remembered — the document in use did not change.
    paneManager.collapseRightPane();
    flush();
    expect(stack()).toEqual(["a.md@pane-0", "b.md@pane-0"]);

    // And the walk still leads to the document of the tab that moved.
    navigation.handleGoBack();
    flush();
    expect([state.navIndex(), state.paneManager.activePane().tabs.getActiveTab()?.filePath]).toEqual([0, "a.md"]);
  });

  it("A5: nothing of what the app does by itself enters", async () => {
    // The start with a session of several tabs: the real restore of app.tsx,
    // settled and activated the way activateRestoredTab does (apps/desktop/src/
    // app.tsx:3250-3264).
    const saved = [
      { id: `${workspace}::a.md`, rootId: workspace, filePath: "a.md", fileName: "a.md", isPinned: true, editorMode: "preview" as const },
      { id: `${workspace}::b.md`, rootId: workspace, filePath: "b.md", fileName: "b.md", isPinned: true, editorMode: "preview" as const },
    ];
    setTabSession({ tabs: saved, activeTabId: `${workspace}::b.md` }, "markdraw-tab-session-pane-0");
    const { state, paneManager, actions, loader, open, stack } = setup();
    const restore = createSessionRestore(paneManager.panes()[0]!, (p, r) => state.findEntryByPath(p, r));
    restore.rootsChanged([workspace]);
    flush();
    const activate = restore.settle([workspace]);
    expect(activate).toBe(`${workspace}::b.md`);
    // activateRestoredTab: what the session brought back is where the history
    // starts, and there is nowhere to go back to yet.
    state.withoutNavHistory(() => { void actions.activateTab(paneManager.panes()[0]!, activate!); });
    flush();
    await vi.advanceTimersByTimeAsync(10);
    flush();
    expect([stack(), state.canGoBack(), state.canGoForward()]).toEqual([["b.md@pane-0"], false, false]);

    // A file that is read again by a change on the disk.
    const refreshed = loader.refreshFromDisk!(b, workspace);
    await vi.advanceTimersByTimeAsync(10);
    await refreshed;
    flush();
    expect(stack()).toEqual(["b.md@pane-0"]);

    // A rename in the app: the entry follows the file, and is not made again
    // (the order folder.ts uses: moveNavHistory before the tab's rename).
    const after = file("kept.md", "kept.md");
    state.moveNavHistory(({ path }) => path === "b.md" ? { path: after.path } : undefined);
    actions.renameOpenTab(paneManager.panes()[0]!, workspace, "b.md", after);
    flush();
    await vi.advanceTimersByTimeAsync(10);
    flush();
    expect(stack()).toEqual(["kept.md@pane-0"]);

    // "Close All": the document in use leaves the screen, and nothing is asked
    // to be remembered.
    paneManager.panes()[0]!.tabs.closeAllTabs();
    flush();
    expect(stack()).toEqual(["kept.md@pane-0"]);

    // An empty "+" tab never counts (handleNewTab of app.tsx opens one and
    // clears the pane): it enters no entry of its own.
    await open(a);
    const emptyEntry: FSEntry = { name: "New Tab", kind: "file", path: "" };
    const pane = paneManager.panes()[0]!;
    pane.tabs.snapshotActiveTab();
    pane.tabs.openTab(emptyEntry, workspace);
    pane.setSelectedFile(null);
    flush();
    expect([stack(), state.navIndex()]).toEqual([["kept.md@pane-0", "a.md@pane-0"], 1]);
  });

  it.each(["a click on another tab", "a file that opens"])("after the start with a session and %s, \"Go back\" shows the document of the start", async (gesture) => {
    setTabSession({ tabs: ["a.md", "b.md"].map((name) => (
      { id: `${workspace}::${name}`, rootId: workspace, filePath: name, fileName: name, isPinned: true, editorMode: "preview" as const }
    )), activeTabId: `${workspace}::b.md` }, "markdraw-tab-session-pane-0");
    const { state, paneManager, actions, open, stack, handleActivateTab, navigation } = setup();
    const pane = paneManager.panes()[0]!;
    const restore = createSessionRestore(pane, (p, r) => state.findEntryByPath(p, r));
    restore.rootsChanged([workspace]);
    flush();
    const activate = restore.settle([workspace])!;
    state.withoutNavHistory(() => { void actions.activateTab(pane, activate); });
    await vi.advanceTimersByTimeAsync(10);
    flush();

    // The tab of A was not read yet: the click waits for the disk.
    const shown = gesture === "a file that opens" ? open(c) : handleActivateTab(`${workspace}::a.md`, 0);
    await vi.advanceTimersByTimeAsync(10);
    await shown;
    flush();
    expect(stack()).toEqual(["b.md@pane-0", gesture === "a file that opens" ? "c.md@pane-0" : "a.md@pane-0"]);
    navigation.handleGoBack();
    await vi.advanceTimersByTimeAsync(10);
    flush();
    expect(pane.tabs.getActiveTab()?.filePath).toBe("b.md");
  });

  it("H4: a draft counts while its tab is open, and is passed over after", async () => {
    const { state, paneManager, actions, open, stack, handleActivateTab, navigation } = setup();
    await open(a);
    const pane = paneManager.activePane();
    const draft = makeScratchEntry("markdown");
    const draftId = pane.tabs.openTab(draft, SCRATCH_ROOT_ID, { background: true });
    flush();

    // A click on the tab of the draft: it is the document in use, and enters.
    await handleActivateTab(draftId, 0);
    flush();
    expect(state.navStack().at(-1)?.rootId).toBe(SCRATCH_ROOT_ID);

    await open(b);
    const draftAt = state.navStack().findIndex((entry) => entry.rootId === SCRATCH_ROOT_ID);
    expect(draftAt).toBe(1);

    // While the tab is open, "Go back" shows the draft.
    navigation.handleGoBack();
    flush();
    expect([state.navIndex(), pane.tabs.getActiveTab()?.id]).toEqual([draftAt, draftId]);

    await open(b);
    // The draft's tab closes; the draft itself is gone with it.
    actions.closeTabs(pane, [draftId]);
    flush();

    // Behind it, the walk passes the draft over and lands on A.
    navigation.handleGoBack();
    flush();
    expect([stack(), state.navIndex()]).toEqual(
      [["a.md@pane-0", `${draft.path}@pane-0`, "b.md@pane-0"], 0],
    );
    // …and forward it too: the walk only lands on documents one can show.
    navigation.handleGoForward();
    flush();
    expect(state.navIndex()).toBe(2);
  });

  it("the last folder closes with a \"+\" tab in use: the draft that takes its place does not enter, and what was ahead stays", async () => {
    const { state, paneManager, open, stack, handleActivateTab, navigation } = setup();
    await open(a);
    await open(b);
    const pane = paneManager.activePane();
    const draft = makeScratchEntry("markdown");
    const draftId = pane.tabs.openTab(draft, SCRATCH_ROOT_ID, { background: true });
    flush();
    await handleActivateTab(draftId, 0);
    flush();
    const before = stack();
    expect(before).toEqual(["a.md@pane-0", "b.md@pane-0", `${draft.path}@pane-0`]);
    navigation.handleGoBack();
    await vi.advanceTimersByTimeAsync(10);
    flush();
    navigation.handleGoBack();
    await vi.advanceTimersByTimeAsync(10);
    flush();
    pane.tabs.snapshotActiveTab();
    pane.tabs.openTab({ name: "New Tab", kind: "file", path: "" }, workspace);
    pane.setSelectedFile(null);
    await vi.advanceTimersByTimeAsync(0);
    flush();
    expect(state.navIndex()).toBe(0);

    state.removeRoot(workspace);
    await vi.advanceTimersByTimeAsync(0);
    flush();
    expect(pane.tabs.getActiveTab()?.filePath).not.toBe("");
    expect([stack(), state.navIndex()]).toEqual([before, 0]);
  });

  it("the document of the session is gone from the disk: the history starts at the one that takes its place", async () => {
    setTabSession({ tabs: ["gone.md", "b.md"].map((name) => (
      { id: `${workspace}::${name}`, rootId: workspace, filePath: name, fileName: name, isPinned: true, editorMode: "preview" as const }
    )), activeTabId: `${workspace}::gone.md` }, "markdraw-tab-session-pane-0");
    const system = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_file" && String(args?.path).endsWith("gone.md")) throw "No such file or directory (os error 2)";
      return system(command, args);
    });
    const { state, paneManager, actions, stack } = setup();
    const pane = paneManager.panes()[0]!;
    const answer = Promise.withResolvers<boolean>();
    const restore = createSessionRestore(pane, (p, r) => state.findEntryByPath(p, r),
      () => answer.promise, () => paneManager.panes(), state.withoutNavHistory);
    restore.rootsChanged([workspace]);
    flush();
    const activate = restore.settle([workspace])!;
    state.withoutNavHistory(() => { void actions.activateTab(pane, activate); });
    await vi.advanceTimersByTimeAsync(10);
    flush();
    expect(stack()).toEqual(["gone.md@pane-0"]);

    answer.resolve(true);
    await vi.advanceTimersByTimeAsync(10);
    flush();
    expect([pane.tabs.getActiveTab()?.filePath, stack(), state.canGoBack()]).toEqual(["b.md", ["b.md@pane-0"], false]);
  });

  it("H6: the history holds the last 200 entries", () => {
    const { state } = setup();
    for (let i = 0; i < 205; i += 1) {
      state.pushNavHistory({ entry: file(`f${i}.md`), rootId: workspace });
      flush();
    }
    flush();
    expect([state.navStack().length, state.navIndex(), state.navStack()[0]!.path, state.navStack().at(-1)!.path])
      .toEqual([200, 199, "f5.md", "f204.md"]);
  });
});
