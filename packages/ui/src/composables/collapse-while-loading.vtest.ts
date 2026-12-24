// MRK-164: the split collapses while a file is still being read. The real pane
// manager, app state, loader, tab actions and save run together; only the disk
// (the IPC) is a double, and each test decides when a read ends.
import { createRoot, createSignal, flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FSEntry } from "@markdraw/core/types.ts";
import { createFileLoader } from "../../../../apps/desktop/src/lib/file-loader.ts";
import { createFolder } from "../../../../apps/desktop/src/lib/folder.ts";
import { createTabActions } from "../../../../apps/desktop/src/lib/tab-actions.ts";
import { FileWatcher } from "../../../../apps/desktop/src/lib/watcher.ts";
import { createAppState } from "./create-app-state.ts";
import { createPaneManager } from "./create-pane-manager.ts";
import type { PaneStore } from "./create-pane-store.ts";

const A = "/a";
const B = "/b";
const file = (name: string): FSEntry => ({ kind: "file", name, path: name });
const doc = file("doc.md");
const other = file("other.md");
const notes = file("notes.txt");

const invoke = vi.fn<(command: string, args: Record<string, unknown>) => Promise<unknown>>();
const disk = new Map<string, string>();
const held = new Map<string, PromiseWithResolvers<void>[]>();
/** Conversions waiting: the next one takes the first. */
const conversions: PromiseWithResolvers<void>[] = [];
const disposers: (() => Promise<void>)[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  disk.clear();
  for (const root of [A, B]) {
    for (const { path } of [doc, other, notes]) disk.set(`${root}/${path}`, `disk ${root}/${path}`);
  }
  invoke.mockImplementation(async (command, args) => {
    const path = args?.path as string;
    if (command === "read_dir") return [doc, other, notes];
    if (command === "plugin:event|listen") return 1;
    if (command === "read_files_relative") return {};
    if (command === "write_file") disk.set(path, args.content as string);
    if (command === "read_file") {
      // The text is the one on disk when the read began, like a slow read.
      const text = disk.get(path);
      await held.get(path)?.shift()?.promise;
      return text;
    }
  });
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke, transformCallback: () => 1 });
  vi.stubGlobal("__TAURI_EVENT_PLUGIN_INTERNALS__", { unregisterListener: vi.fn() });
});

afterEach(async () => {
  try {
    for (const dispose of disposers.splice(0)) await dispose();
    vi.clearAllTimers();
  } finally {
    held.clear();
    conversions.length = 0;
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    invoke.mockReset();
    vi.restoreAllMocks();
  }
});

const settle = () => vi.advanceTimersByTimeAsync(50);

/** The next read of `path` waits for the returned promise. */
function holdRead(path: string) {
  const read = Promise.withResolvers<void>();
  held.set(path, [...(held.get(path) ?? []), read]);
  return read;
}

async function openSplit() {
  const watcher = new FileWatcher(() => {});
  const app = createRoot((dispose) => {
    disposers.push(async () => {
      dispose();
      await watcher.destroy();
    });
    const manager: ReturnType<typeof createPaneManager> = createPaneManager({
      onTabSelected: (pane, tab) => { void actions.selectTab(pane, tab); },
    });
    const state = createAppState({
      paneManager: manager,
      getStoredTheme: () => "system",
      applyTheme: () => {},
      convertAdoc: async () => { throw new Error("Unexpected conversion"); },
      convertMarkdown: async ({ fileContent }) => {
        await conversions.shift()?.promise;
        return { html: `<p>${fileContent}</p>`, frontmatter: null, toc: null, meta: {} };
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
    return { manager, actions, folder, loader };
  });
  await app.folder.openFolderPath(B);
  await app.folder.openFolderPath(A);
  app.manager.splitFromActive();
  flush();
  const [left, right] = app.manager.panes() as [PaneStore, PaneStore];

  /** Opens a file in a pane the way a click in the tree does. */
  const open = async (index: 0 | 1, entry: FSEntry, { root = A, pinned = true } = {}) => {
    app.manager.setActivePane(index);
    flush();
    void app.actions.openFile(entry, root, pinned);
    await settle();
  };
  const type = (pane: PaneStore, text: string) => {
    pane.setEditorContent(text);
    pane.tabs.pinTab(pane.tabs.activeTabId()!);
    flush();
  };
  const collapse = async () => {
    app.manager.collapseRightPane();
    await settle();
  };
  const save = async () => {
    await app.folder.handleEditorSave();
    await settle();
  };
  const activate = async (id: string) => {
    void app.actions.activateTab(left, id);
    await settle();
  };
  return { ...app, left, right, open, type, collapse, save, activate };
}

const writes = () => invoke.mock.calls
  .filter(([command]) => command === "write_file")
  .map(([, args]) => ({ path: args.path, content: args.content }));

/** What the pane shows and how its active tab stands. */
const shown = (pane: PaneStore) => ({
  text: pane.editorContent(),
  saved: pane.savedContent(),
  html: pane.html(),
  loading: pane.loading(),
  needsLoad: pane.tabs.getActiveTab()?.needsLoad,
});
const list = (pane: PaneStore) => pane.tabs.tabs().map((tab) => tab.id);

const DISK = "disk /a/doc.md";
const EDITED = { text: "edited", saved: DISK, html: `<p>${DISK}</p>`, loading: false, needsLoad: false };
const CLEAN = { text: DISK, saved: DISK, html: `<p>${DISK}</p>`, loading: false, needsLoad: false };

describe("collapsing the split while a file loads (MRK-164)", () => {
  for (const pinned of [true, false]) {
    it(`an edit moved into the ${pinned ? "pinned" : "preview"} tab still loading survives the late read, and Save writes it`, async () => {
      const app = await openSplit();
      await app.open(1, doc);
      app.type(app.right, "edited");
      const read = holdRead("/a/doc.md");
      await app.open(0, doc, { pinned });
      expect(shown(app.left)).toMatchObject({ text: "", loading: true, needsLoad: true });

      await app.collapse();
      expect(shown(app.left)).toEqual(EDITED);

      read.resolve();
      await settle();
      expect(shown(app.left)).toEqual(EDITED);
      expect(list(app.left)).toEqual(["/a::doc.md"]);
      expect(app.left.tabs.getActiveTab()?.isPinned).toBe(true);
      expect(writes()).toEqual([]);
      const watched = invoke.mock.calls.filter(([command]) => command === "watch_paths" || command === "stop_watching");
      expect(watched.at(-1)?.slice(0, 2)).toEqual(["watch_paths", { paths: ["/a/doc.md"] }]);

      await app.save();
      expect(writes()).toEqual([{ path: "/a/doc.md", content: "edited" }]);
      expect(app.left.savedContent()).toBe("edited");
    });
  }

  it("an edit saved between the collapse and the end of the read is not replaced by the older text", async () => {
    const app = await openSplit();
    await app.open(1, doc);
    app.type(app.right, "edited");
    const read = holdRead("/a/doc.md");
    await app.open(0, doc);
    await app.collapse();
    await app.save();
    read.resolve();
    await settle();

    expect(shown(app.left)).toMatchObject({ text: "edited", saved: "edited", needsLoad: false });
    expect(disk.get("/a/doc.md")).toBe("edited");
  });

  it("an edit moved in before the read is even asked for survives it", async () => {
    const app = await openSplit();
    await app.open(1, doc);
    app.type(app.right, "edited");
    app.manager.setActivePane(0);
    flush();
    void app.actions.openFile(doc, A, true);
    flush();
    await app.collapse();

    expect(shown(app.left)).toEqual(EDITED);
  });

  it("an edit moved in while the includes are read survives that read", async () => {
    const app = await openSplit();
    await app.open(1, doc);
    app.type(app.right, "edited");
    const include = Promise.withResolvers<void>();
    disk.set("/a/doc.md", "include::part.md[]\n<!-- include: part.md -->");
    const answer = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command, args) => {
      if (command !== "read_files_relative") return answer(command, args);
      await include.promise;
      return { "part.md": "part" };
    });
    await app.open(0, doc);
    expect(invoke.mock.calls.filter(([command]) => command === "read_files_relative")).toHaveLength(1);
    expect(app.left.loading()).toBe(true);
    await app.collapse();
    include.resolve();
    await settle();

    expect(shown(app.left)).toEqual(EDITED);
  });

  for (const outcome of ["ends", "fails"] as const) {
    it(`an edit moved in while the document converts survives when the conversion ${outcome}`, async () => {
      const app = await openSplit();
      await app.open(1, doc);
      app.type(app.right, "edited");
      const conversion = Promise.withResolvers<void>();
      conversions.push(conversion);
      await app.open(0, doc);
      expect(conversions).toEqual([]);
      expect(shown(app.left)).toMatchObject({ text: "", loading: true, needsLoad: true });
      await app.collapse();
      if (outcome === "ends") conversion.resolve();
      else conversion.reject(new Error("Conversion failed"));
      await settle();

      expect(shown(app.left)).toEqual(EDITED);
    });
  }

  it("after the late read the watcher follows the includes of the text that moved in", async () => {
    const app = await openSplit();
    disk.set("/a/doc.md", "<!-- include: part.md -->");
    await app.open(1, doc);
    expect(app.right.tabs.getActiveTab()?.includePaths).toEqual(["part.md"]);
    app.type(app.right, "edited");
    const read = holdRead("/a/doc.md");
    await app.open(0, doc);
    await app.collapse();
    read.resolve();
    await settle();

    const watched = invoke.mock.calls.filter(([command]) => command === "watch_paths");
    expect(watched.at(-1)?.[1]).toEqual({ paths: ["/a/doc.md", "/a/part.md"] });
  });

  it("the edit stays when the loading tab is in the pane that closes", async () => {
    const app = await openSplit();
    await app.open(0, doc);
    app.type(app.left, "edited");
    const read = holdRead("/a/doc.md");
    await app.open(1, doc);
    expect(shown(app.right)).toMatchObject({ loading: true, needsLoad: true });

    await app.collapse();
    read.resolve();
    await settle();
    expect(shown(app.left)).toEqual(EDITED);
    expect(list(app.left)).toEqual(["/a::doc.md"]);

    await app.save();
    expect(writes()).toEqual([{ path: "/a/doc.md", content: "edited" }]);
  });

  it("the tab shows the disk when both panes were loading it", async () => {
    const app = await openSplit();
    const right = holdRead("/a/doc.md");
    const left = holdRead("/a/doc.md");
    await app.open(1, doc);
    await app.open(0, doc);
    expect([app.left.loading(), app.right.loading()]).toEqual([true, true]);
    await app.collapse();
    expect(shown(app.left)).toMatchObject({ text: "", loading: true, needsLoad: true });
    await app.save();
    right.resolve();
    left.resolve();
    await settle();

    expect(shown(app.left)).toEqual(CLEAN);
    expect(list(app.left)).toEqual(["/a::doc.md"]);
    await app.save();
    expect(writes()).toEqual([]);
  });

  it("a read that fails after the collapse leaves the edit, its preview and Save alone", async () => {
    const app = await openSplit();
    await app.open(1, doc);
    app.type(app.right, "edited");
    const read = holdRead("/a/doc.md");
    await app.open(0, doc);
    await app.collapse();
    read.reject(new Error("Reading failed"));
    await settle();

    expect(shown(app.left)).toEqual(EDITED);
    await app.save();
    expect(writes()).toEqual([{ path: "/a/doc.md", content: "edited" }]);
  });

  it("a read that fails with no edit moved in shows the error and never saves", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const app = await openSplit();
    await app.open(1, doc);
    const read = holdRead("/a/doc.md");
    await app.open(0, doc);
    await app.collapse();
    read.reject(new Error("Reading failed"));
    await settle();

    expect(shown(app.left)).toMatchObject({ text: "", loading: false, needsLoad: true });
    expect(app.left.html()).toContain("Reading failed");
    expect(errors).toHaveBeenCalledTimes(1);
    await app.save();
    expect(writes()).toEqual([]);
  });

  it("a clean copy in the pane that closes does not stop the read: the tab gets the newer disk text", async () => {
    const app = await openSplit();
    await app.open(1, doc);
    disk.set("/a/doc.md", "newer");
    const read = holdRead("/a/doc.md");
    await app.open(0, doc);
    await app.collapse();
    expect(shown(app.left)).toMatchObject({ text: "", loading: true, needsLoad: true });
    read.resolve();
    await settle();

    expect(shown(app.left)).toEqual({ text: "newer", saved: "newer", html: "<p>newer</p>", loading: false, needsLoad: false });
    await app.save();
    expect(writes()).toEqual([]);
  });

  it("the edit brings its disk mark: back to the saved text, the tab reads the newer disk", async () => {
    const app = await openSplit();
    await app.open(0, other);
    await app.open(1, doc);
    app.type(app.right, "edited");
    disk.set("/a/doc.md", "newer");
    await app.loader.markDiskChanges(["/a/doc.md"]);
    flush();
    const read = holdRead("/a/doc.md");
    await app.open(0, doc);
    await app.collapse();
    read.resolve();
    await settle();
    expect(shown(app.left)).toEqual(EDITED);

    app.type(app.left, DISK);
    await app.activate("/a::other.md");
    await app.activate("/a::doc.md");
    expect(shown(app.left)).toEqual({ text: "newer", saved: "newer", html: "<p>newer</p>", loading: false, needsLoad: false });
  });

  it("a restored tab never read takes the edit, and opening it reads nothing", async () => {
    const app = await openSplit();
    await app.open(0, other);
    const id = app.left.tabs.openTab(doc, A, { background: true });
    app.left.tabs.markTabNeedsLoad(id);
    flush();
    await app.open(1, doc);
    app.type(app.right, "edited");
    await app.collapse();
    expect(app.left.editorContent()).toBe("disk /a/other.md");
    invoke.mockClear();
    await app.activate(id);

    expect(shown(app.left)).toEqual(EDITED);
    expect(invoke.mock.calls.filter(([command]) => command === "read_file")).toEqual([]);
    await app.save();
    expect(writes()).toEqual([{ path: "/a/doc.md", content: "edited" }]);
  });

  it("a restored tab never read, in the pane that closes, is read when it is opened", async () => {
    const app = await openSplit();
    await app.open(0, other);
    const id = app.right.tabs.openTab(doc, A, { background: true });
    app.right.tabs.markTabNeedsLoad(id);
    flush();
    await app.collapse();
    await app.activate(id);

    expect(shown(app.left)).toEqual(CLEAN);
  });

  it("a tab left while it loads takes the edit, and the old read does not replace it when it is back on screen", async () => {
    const app = await openSplit();
    await app.open(0, other);
    await app.open(1, doc);
    app.type(app.right, "edited");
    const read = holdRead("/a/doc.md");
    await app.open(0, doc);
    await app.activate("/a::other.md");
    await app.collapse();
    await app.activate("/a::doc.md");
    read.resolve();
    await settle();

    expect(shown(app.left)).toEqual(EDITED);
  });

  it("a tab dragged to the left pane while it loads takes the edit of the right pane", async () => {
    const app = await openSplit();
    const first = holdRead("/a/doc.md");
    const second = holdRead("/a/doc.md");
    await app.open(1, doc);
    app.actions.moveTab("/a::doc.md", 1);
    await settle();
    expect(shown(app.left)).toMatchObject({ loading: true, needsLoad: true });
    await app.open(1, doc);
    app.type(app.right, "edited");
    await app.collapse();
    first.resolve();
    second.resolve();
    await settle();

    expect(shown(app.left)).toEqual(EDITED);
    expect(list(app.left)).toEqual(["/a::doc.md"]);
  });

  it("a tab dragged to the right pane while it loads comes back unread and is read when opened", async () => {
    const app = await openSplit();
    await app.open(0, other);
    const first = holdRead("/a/doc.md");
    const second = holdRead("/a/doc.md");
    await app.open(0, doc);
    app.actions.moveTab("/a::doc.md", 0);
    await settle();
    expect(shown(app.right)).toMatchObject({ loading: true, needsLoad: true });
    await app.collapse();
    first.resolve();
    second.resolve();
    await settle();
    expect(shown(app.left)).toMatchObject({ text: "disk /a/other.md", loading: false });
    await app.activate("/a::doc.md");

    expect(shown(app.left)).toEqual(CLEAN);
    expect(list(app.left)).toEqual(["/a::other.md", "/a::doc.md"]);
  });

  it("different edits of the same file in both panes still end in two tabs", async () => {
    const app = await openSplit();
    await app.open(0, doc);
    app.type(app.left, "left edit");
    await app.open(1, doc);
    app.type(app.right, "right edit");
    await app.collapse();

    expect(app.left.editorContent()).toBe("left edit");
    const [kept, added] = app.left.tabs.tabs();
    expect(kept!.id).toBe("/a::doc.md");
    expect(added).toMatchObject({ filePath: "doc.md", editorContent: "right edit", savedContent: DISK });
  });

  it("an edit of a file with the same path in another folder never enters the loading tab", async () => {
    const app = await openSplit();
    await app.open(1, doc, { root: B });
    app.type(app.right, "edited in b");
    const read = holdRead("/a/doc.md");
    await app.open(0, doc);
    await app.collapse();
    expect(shown(app.left)).toMatchObject({ text: "", loading: true, needsLoad: true });
    read.resolve();
    await settle();

    expect(shown(app.left)).toEqual(CLEAN);
    await app.activate("/b::doc.md");
    expect(shown(app.left)).toMatchObject({ text: "edited in b", saved: "disk /b/doc.md" });
    await app.save();
    expect(writes()).toEqual([{ path: "/b/doc.md", content: "edited in b" }]);
  });

  it("text left in a reopened tab does not count as its text: the edit moves in even when both are equal", async () => {
    const app = await openSplit();
    await app.open(0, doc);
    app.type(app.left, "edited");
    app.actions.closeTabs(app.left, ["/a::doc.md"]);
    flush();
    await app.open(1, doc);
    app.type(app.right, "edited");
    const read = holdRead("/a/doc.md");
    app.left.tabs.reopenClosedTab();
    await settle();
    expect(shown(app.left)).toMatchObject({ loading: true, needsLoad: true });
    await app.collapse();
    read.resolve();
    await settle();

    expect(shown(app.left)).toEqual(EDITED);
    expect(list(app.left)).toEqual(["/a::doc.md"]);
  });

  it("text left in a reopened tab of the pane that closes does not enter a clean tab as an edit", async () => {
    const app = await openSplit();
    await app.open(0, doc);
    await app.open(1, doc);
    app.type(app.right, "discarded");
    app.actions.closeTabs(app.right, ["/a::doc.md"]);
    flush();
    const read = holdRead("/a/doc.md");
    app.right.tabs.reopenClosedTab();
    await settle();
    expect(app.right.tabs.getActiveTab()?.needsLoad).toBe(true);
    await app.collapse();
    read.resolve();
    await settle();

    expect(shown(app.left)).toEqual(CLEAN);
    await app.save();
    expect(writes()).toEqual([]);
  });

  // A text file has no preview, so choosing its open tab in the tree reads it again.
  it("an edit moved into a text file being read again survives that read", async () => {
    const app = await openSplit();
    await app.open(0, notes);
    await app.open(0, doc);
    await app.open(1, notes);
    app.type(app.right, "edited notes");
    const read = holdRead("/a/notes.txt");
    await app.open(0, notes);
    expect(shown(app.left)).toMatchObject({ text: "disk /a/notes.txt", loading: true, needsLoad: false });
    await app.collapse();
    read.resolve();
    await settle();

    expect(shown(app.left)).toMatchObject({ text: "edited notes", saved: "disk /a/notes.txt", loading: false });
    await app.save();
    expect(writes()).toEqual([{ path: "/a/notes.txt", content: "edited notes" }]);
  });

  it("an edit moved into a text file survives when reading it again fails", async () => {
    const app = await openSplit();
    await app.open(0, notes);
    await app.open(0, doc);
    await app.open(1, notes);
    app.type(app.right, "edited notes");
    const read = holdRead("/a/notes.txt");
    await app.open(0, notes);
    await app.collapse();
    read.reject(new Error("Reading failed"));
    await settle();

    expect(shown(app.left)).toMatchObject({ text: "edited notes", saved: "disk /a/notes.txt", loading: false });
  });

  it("a clean text file being read again still gets the newer disk text", async () => {
    const app = await openSplit();
    await app.open(0, notes);
    await app.open(0, doc);
    disk.set("/a/notes.txt", "newer notes");
    const read = holdRead("/a/notes.txt");
    await app.open(0, notes);
    await app.collapse();
    read.resolve();
    await settle();

    expect(shown(app.left)).toMatchObject({ text: "newer notes", saved: "newer notes", loading: false });
  });

  it("an edit moved into a text file being read again, and saved before the read ends, stays on screen", async () => {
    const app = await openSplit();
    await app.open(0, notes);
    await app.open(0, doc);
    await app.open(1, notes);
    app.type(app.right, "edited notes");
    const read = holdRead("/a/notes.txt");
    await app.open(0, notes);
    await app.collapse();
    await app.save();
    read.resolve();
    await settle();

    expect(shown(app.left)).toMatchObject({ text: "edited notes", saved: "edited notes", loading: false });
    expect(disk.get("/a/notes.txt")).toBe("edited notes");
  });

  it("an edit that moves into a background tab does not end the loading of the tab on screen", async () => {
    const app = await openSplit();
    await app.open(0, doc);
    await app.open(1, doc);
    app.type(app.right, "edited");
    const read = holdRead("/a/other.md");
    await app.open(0, other);
    await app.collapse();
    expect(shown(app.left)).toMatchObject({ loading: true, needsLoad: true });
    read.resolve();
    await settle();

    expect(shown(app.left)).toMatchObject({ text: "disk /a/other.md", loading: false });
  });

  it("a clean tab that changed on disk keeps its mark when an edit moves in", async () => {
    const app = await openSplit();
    await app.open(0, doc);
    await app.open(0, other);
    app.left.tabs.updateTabContent("/a::doc.md", { diskChange: Symbol() });
    flush();
    await app.open(1, doc);
    app.type(app.right, "edited");
    await app.collapse();

    expect(app.left.tabs.getTab("/a::doc.md")?.diskChange).toBeDefined();
  });
});
