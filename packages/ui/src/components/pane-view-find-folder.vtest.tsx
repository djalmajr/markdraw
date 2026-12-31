// The search of a document goes when its folder closes, through the real way out:
// `requestCloseRoot` and `requestCloseAllRoots` of folder.ts, which close the tabs
// of the folder before the folder, over the real tabs, panes and find bars. Only
// the disk and the question about unsaved text are simulated.
import { createRoot, flush, For } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import type { FSEntry } from "@markdraw/core/types.ts";
import type { PaneStore } from "../composables/create-pane-store.ts";

/** Moves the file or the folder `from`, as the disk does. */
const moveOnDisk = vi.hoisted(() => (files: Record<string, Record<string, string>>, root: string, from: string, target: string, to: string) => {
  for (const [name, text] of Object.entries(files[root]!)) {
    if (name !== from && !name.startsWith(`${from}/`)) continue;
    delete files[root]![name];
    files[target]![to + name.slice(from.length)] = text;
  }
});
const disk = vi.hoisted(() => ({
  files: {} as Record<string, Record<string, string>>,
  /** The registry of open folders answers when it ends. */
  registry: undefined as Promise<void> | undefined,
}));
/** One level of folders is enough here. */
const entriesOf = vi.hoisted(() => (paths: string[]) => [...new Set(paths.map((path) => path.split("/")[0]!))].map((name) => {
  const inside = paths.filter((path) => path.startsWith(`${name}/`));
  return inside.length === 0 ? { name, path: name, kind: "file" as const } : {
    name, path: name, kind: "directory" as const,
    children: inside.map((path) => ({ name: path.slice(name.length + 1), path, kind: "file" as const })),
  };
}));
vi.mock("../../../../apps/desktop/src/lib/fs.ts", () => ({
  readTree: async (root: string) =>
    entriesOf(Object.keys(disk.files[root]!)),
  readFileContent: async (path: string) => {
    const root = Object.keys(disk.files).find((each) => path.startsWith(`${each}/`))!;
    const text = disk.files[root]?.[path.slice(root.length + 1)];
    if (text === undefined) throw "Is a directory (os error 21)";
    return text;
  },
  readFileByPath: async () => null,
  readFilesRelative: async () => new Map(),
  writeFile: async () => {}, trashPath: async () => {}, openDirectory: async () => null,
  createFile: async () => {}, createDir: async () => {}, copyPath: async () => {},
  renameFile: async (root: string, from: string, to: string) => moveOnDisk(disk.files, root, from, root, to),
  movePath: async (root: string, from: string, target: string, to: string) => moveOnDisk(disk.files, root, from, target, to),
}));
vi.mock("../../../../apps/desktop/src/lib/chaos-invoke.ts", () => ({ invoke: async () => { await disk.registry; } }));
vi.mock("../lib/dnd/index.ts", async (original) => ({
  ...await original<typeof import("../lib/dnd/index.ts")>(),
  useDroppable: () => ({ ref: () => {}, isDropTarget: () => false }),
}));

import { createFileLoader } from "../../../../apps/desktop/src/lib/file-loader.ts";
import { createFolder } from "../../../../apps/desktop/src/lib/folder.ts";
import { SCRATCH_ROOT_ID, scratchPath } from "../../../../apps/desktop/src/lib/scratch.ts";
import { createTabActions } from "../../../../apps/desktop/src/lib/tab-actions.ts";
import { createAppState } from "../composables/create-app-state.ts";
import { createPaneManager } from "../composables/create-pane-manager.ts";
import { PaneView } from "./pane-view.tsx";

let dispose: (() => void) | undefined;
beforeEach(() => {
  localStorage.clear();
  disk.registry = undefined;
  disk.files = {
    "/a": { "secret.md": "secret one\nsecret two\nsecret three", "docs/deep.md": "secret one\nsecret two\nsecret three" },
    "/b": { "plain.md": "plain one\nplain two, no secret", "more.md": "plain" },
  };
  vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  dispose?.();
  dispose = undefined;
  vi.restoreAllMocks();
  localStorage.clear();
});

async function until(done: () => void) {
  await vi.waitFor(() => { flush(); done(); }, { timeout: 3000, interval: 10 });
}
/** Longer than the wait of the bar before it marks the text. */
const settled = async () => {
  await new Promise((resolve) => setTimeout(resolve, 200));
  flush();
};

const entry = (path: string): FSEntry => ({ name: path.slice(path.lastIndexOf("/") + 1), path, kind: "file" });
const folderEntry = (name: string): FSEntry => ({ name, path: name, kind: "directory" });

/** The app with these folders open, and its panes on the screen. */
async function open(folders: string[], { panes: count = 1 } = {}) {
  const answer = vi.fn(async (): Promise<"confirm" | "deny" | "cancel"> => "cancel");
  const app = createRoot((stop) => {
    dispose = stop;
    let roots = new Map<string, string>();
    let actions!: ReturnType<typeof createTabActions>;
    const manager = createPaneManager({ onTabSelected: (pane, tab) => { void actions.selectTab(pane, tab); } });
    const state = createAppState({
      paneManager: manager,
      applyTheme: () => {},
      convertAdoc: async () => ({ html: "", frontmatter: null }),
      convertMarkdown: async ({ fileContent }) => ({
        html: fileContent.split("\n").map((line) => `<p>${line}</p>`).join(""), frontmatter: null,
      }),
      getStoredTheme: () => "system",
    });
    const watcher = { setTarget() {}, start: async () => {}, stop: async () => {}, destroy: async () => {} };
    const loader = createFileLoader({ state, rootPaths: () => roots, watcher } as unknown as Parameters<typeof createFileLoader>[0]);
    actions = createTabActions({ state, rootPaths: () => roots, ...loader } as Parameters<typeof createTabActions>[0]);
    const folder = createFolder({
      rootPaths: () => roots,
      setRootPaths: (next: unknown) => { roots = (typeof next === "function" ? next(roots) : next) as typeof roots; },
      state, watcher,
      onRootClosed: (id: string, pane?: PaneStore) => actions.closeRootTabs(id, pane),
      onFileRenamed: actions.renameOpenTab,
      confirmUnsavedRootClose: answer,
    } as unknown as Parameters<typeof createFolder>[0]);
    return { state, manager, actions, folder };
  });
  for (const root of folders) await app.folder.openFolderPath(root);
  if (count === 2) app.manager.splitFromActive();
  flush();
  render(() => (
    <For each={app.manager.panes()}>
      {(pane, index) => (
        <PaneView
          pane={pane} state={app.state} paneIndex={index()} showToolbar
          isActive={app.manager.activePaneIndex() === index()}
          onActivate={() => app.manager.setActivePane(index())}
        />
      )}
    </For>
  ));
  const panes = app.manager.panes();
  return {
    ...app, answer, panes, pane: panes[0]!,
    async show(root: string, name: string, index = 0) {
      app.manager.setActivePane(index);
      flush();
      await app.actions.openFile(entry(name), root, true);
      const text = disk.files[root]![name]!;
      await until(() => expect([panes[index]!.editorContent(), panes[index]!.html()]).toEqual([text, expect.stringContaining("<p>")]));
      panes[index]!.setEditorMode("split");
      flush();
    },
    /** What each bar holds: of the pane, and not only of the screen. */
    searches: (index = 0) => [panes[index]!.editorSearch.query(), panes[index]!.previewSearch.query()],
    bars: () => [app.state.editorSearchOpen(), app.state.previewSearchOpen()],
    openBars() {
      app.state.setEditorSearchOpen(true);
      app.state.setPreviewSearchOpen(true);
      flush();
    },
    /** The "+" of the tab bar (app.tsx `handleNewTab`). */
    newTab(index = 0) {
      const pane = panes[index]!;
      pane.tabs.snapshotActiveTab();
      pane.tabs.openTab({ name: "New Tab", kind: "file", path: "" }, pane.selectedRootId() ?? "");
      pane.setSelectedFile(null);
      pane.setHtml("");
      pane.setEditorContent("");
      pane.setSavedContent("");
      pane.setEditorMode("preview");
      flush();
    },
  };
}

const bar = (which: "editor" | "preview", index = 0) =>
  document.querySelector<HTMLElement>(`[data-pane-index="${index}"] .search-overlay-${which}`)!;
const field = (which: "editor" | "preview", index = 0) => bar(which, index).querySelector("input")!;
const counter = (which: "editor" | "preview", index = 0) => bar(which, index).querySelector(".search-count")!.textContent!.trim();
const click = (which: "editor" | "preview", name: string, index = 0) => {
  fireEvent.click(bar(which, index).querySelector(`button[aria-label="${name}"]`)!);
  flush();
};
const accents = (which: "editor" | "preview") =>
  bar(which).querySelector('button[aria-label="Ignore accents"]')!.getAttribute("aria-pressed");

async function search(app: Awaited<ReturnType<typeof open>>, term: string, index = 0) {
  app.openBars();
  for (const which of ["editor", "preview"] as const) {
    fireEvent.input(field(which, index), { target: { value: term } });
  }
  flush();
  await settled();
}

describe("the folder of the search closes", () => {
  it.each([
    { name: "the only folder", folders: ["/a"], all: false },
    { name: "one of two", folders: ["/a", "/b"], all: false },
    { name: "all of them", folders: ["/a", "/b"], all: true },
  ])("$name: no term, no option, no place, closed bars, and nothing back with the folder", async ({ folders, all }) => {
    const app = await open(folders);
    if (folders.length > 1) await app.show("/b", "plain.md");
    await app.show("/a", "secret.md");
    await search(app, "secret");
    for (const which of ["editor", "preview"] as const) {
      click(which, "Ignore accents");
      await settled();
      click(which, "Next");
      expect([field(which).value, counter(which)]).toEqual(["secret", "2/3"]);
    }

    if (all) await app.folder.requestCloseAllRoots();
    else expect(await app.folder.requestCloseRoot("/a")).toBe(true);
    await settled();

    expect([...app.state.roots().keys()]).toEqual(all ? [] : folders.slice(1));
    expect(app.searches()).toEqual(["", ""]);
    expect(app.bars()).toEqual([false, false]);
    expect([app.pane.editorSearch.place, app.pane.previewSearch.place]).toEqual([null, null]);

    await app.folder.openFolderPath("/a");
    await app.show("/a", "secret.md");
    app.openBars();
    await settled();
    for (const which of ["editor", "preview"] as const) {
      expect([field(which).value, accents(which), counter(which)]).toEqual(["", "true", "0/0"]);
    }
  });

  it("with a New Tab in front", async () => {
    const app = await open(["/a", "/b"]);
    await app.show("/a", "secret.md");
    await search(app, "secret");
    app.newTab();
    expect(bar("preview")).toBeNull();
    await app.folder.requestCloseRoot("/a");
    flush();
    expect(app.searches()).toEqual(["", ""]);
    expect(app.bars()).toEqual([false, false]);
  });

  it("in the pane not in use: the other pane keeps its search, and so the bars", async () => {
    const app = await open(["/a", "/b"], { panes: 2 });
    await app.show("/a", "secret.md", 0);
    await search(app, "secret", 0);
    await app.show("/b", "plain.md", 1);
    await search(app, "plain", 1);
    click("preview", "Next", 1);
    expect(app.manager.activePaneIndex()).toBe(1);

    await app.folder.requestCloseRoot("/a");
    await settled();
    expect(app.searches(0)).toEqual(["", ""]);
    expect(app.searches(1)).toEqual(["plain", "plain"]);
    expect(app.bars()).toEqual([true, true]);
    expect(counter("preview", 1)).toBe("2/2");

    await app.folder.requestCloseRoot("/b");
    await settled();
    expect(app.searches(1)).toEqual(["", ""]);
    expect(app.bars()).toEqual([false, false]);
  });

  it("an open bar without a term closes too, and one of another folder does not", async () => {
    const app = await open(["/a", "/b"]);
    await app.show("/b", "plain.md");
    app.openBars();
    await app.folder.requestCloseRoot("/a");
    await settled();
    expect(app.bars()).toEqual([true, true]);
    await app.folder.requestCloseRoot("/b");
    await settled();
    expect(app.bars()).toEqual([false, false]);
  });
});

describe("one pane, a document of each folder", () => {
  /** "secret" searched in a document of A, and then a document of B shown. */
  async function fromAToB() {
    const app = await open(["/a", "/b"]);
    await app.show("/a", "secret.md");
    await search(app, "secret");
    await app.show("/b", "plain.md");
    await settled();
    expect([field("preview").value, counter("preview")]).toEqual(["secret", "1/1"]);
    return app;
  }

  it("the term of A over a document of B goes with A", async () => {
    const app = await fromAToB();
    await app.folder.requestCloseRoot("/a");
    await settled();
    expect(app.pane.editorContent()).toBe(disk.files["/b"]!["plain.md"]);
    expect(app.searches()).toEqual(["", ""]);
    expect(app.bars()).toEqual([false, false]);
  });

  it("the term of A stays when B closes, without the place it had in B", async () => {
    const app = await fromAToB();
    app.pane.tabs.closeTab("/a::secret.md");
    flush();
    app.newTab();
    expect(app.pane.previewSearch.place?.key).toBe("/b::plain.md");
    await app.folder.requestCloseRoot("/b");
    flush();
    expect(app.searches()).toEqual(["secret", "secret"]);
    expect(app.bars()).toEqual([true, true]);
    expect([app.pane.editorSearch.place, app.pane.previewSearch.place]).toEqual([null, null]);
  });

  it("another term typed in B stays when A closes, and goes with B", async () => {
    const app = await fromAToB();
    await search(app, "plain");
    for (const which of ["editor", "preview"] as const) click(which, "Next");
    await app.folder.requestCloseRoot("/a");
    await settled();
    expect(app.searches()).toEqual(["plain", "plain"]);
    expect(app.bars()).toEqual([true, true]);
    expect([counter("editor"), counter("preview")]).toEqual(["2/2", "2/2"]);

    await app.folder.requestCloseRoot("/b");
    await settled();
    expect(app.searches()).toEqual(["", ""]);
    expect(app.bars()).toEqual([false, false]);
  });
});

describe("what stays after the close", () => {
  it("a close that the person cancels changes nothing", async () => {
    const app = await open(["/a"]);
    await app.show("/a", "secret.md");
    await search(app, "secret");
    click("preview", "Next");
    app.pane.setEditorContent("secret one\nsecret two\nsecret three, edited");
    flush();
    expect(await app.folder.requestCloseRoot("/a")).toBe(false);
    await app.folder.requestCloseAllRoots();
    await settled();
    expect(app.answer).toHaveBeenCalledTimes(2);
    expect(app.searches()).toEqual(["secret", "secret"]);
    expect(app.bars()).toEqual([true, true]);
    expect(counter("preview")).toBe("2/3");
  });

  it("a draft keeps the search made in it", async () => {
    const app = await open(["/a"]);
    await app.show("/a", "secret.md");
    const draft = entry(scratchPath("Untitled-1.md"));
    app.pane.tabs.snapshotActiveTab();
    app.pane.tabs.openTab(draft, SCRATCH_ROOT_ID);
    app.pane.setSelectedFile(draft);
    app.pane.setSelectedRootId(SCRATCH_ROOT_ID);
    app.pane.setEditorContent("draft, draft");
    app.pane.setSavedContent("");
    app.pane.setHtml("<p>draft, draft</p>");
    app.pane.setEditorMode("split");
    flush();
    await search(app, "draft");
    click("preview", "Next");
    await app.folder.requestCloseRoot("/a");
    await settled();
    expect(app.state.roots().size).toBe(0);
    expect(app.pane.editorContent()).toBe("draft, draft");
    expect(app.searches()).toEqual(["draft", "draft"]);
    expect(app.bars()).toEqual([true, true]);
    expect(counter("preview")).toBe("2/2");
  });

  it("a document with text not saved stays, without the search", async () => {
    const app = await open(["/a"]);
    await app.show("/a", "secret.md");
    await search(app, "secret");
    // The document is opened again and edited while the close is on its way.
    let answered!: () => void;
    disk.registry = new Promise((resolve) => { answered = resolve; });
    const closing = app.folder.requestCloseRoot("/a");
    await until(() => expect(app.pane.tabs.tabs()).toEqual([]));
    await app.show("/a", "secret.md");
    app.pane.setEditorContent("secret, not saved");
    flush();
    expect(app.searches()).toEqual(["secret", "secret"]);
    answered();
    expect(await closing).toBe(true);
    await settled();
    expect(app.state.roots().size).toBe(0);
    expect(app.pane.editorContent()).toBe("secret, not saved");
    expect(app.searches()).toEqual(["", ""]);
    expect(app.bars()).toEqual([false, false]);
  });
});

describe("the document of the search has another name or folder", () => {
  type App = Awaited<ReturnType<typeof open>>;
  const DEEP = "docs/deep.md";
  /** Each way a document takes another identity, and the folder it is in after. */
  const WAYS: [string, string, string, string, (app: App) => Promise<void>][] = [
    ["renamed", "secret.md", "/a", "/a::other.md", (app) => app.folder.handleRename(entry("secret.md"), "/a", "other.md")],
    ["moved inside its folder", "secret.md", "/a", "/a::docs/secret.md", (app) => app.folder.handleMove(entry("secret.md"), "docs", "/a")],
    ["moved to another folder", "secret.md", "/b", "/b::secret.md", (app) => app.folder.handleMove(entry("secret.md"), "", "/a", "/b")],
    ["its directory renamed", DEEP, "/a", "/a::texts/deep.md", (app) => app.folder.handleRename(folderEntry("docs"), "/a", "texts")],
    ["its directory moved to another folder", DEEP, "/b", "/b::docs/deep.md", (app) => app.folder.handleMove(folderEntry("docs"), "", "/a", "/b")],
  ];

  async function searched(name: string, panes = 1) {
    const app = await open(["/a", "/b"], { panes });
    await app.show("/a", name);
    await search(app, "secret");
    for (const which of ["editor", "preview"] as const) {
      click(which, "Next");
      expect(counter(which)).toBe("2/3");
    }
    return app;
  }
  const other = (root: string) => (root === "/a" ? "/b" : "/a");

  it.each(WAYS)("%s: the same result, without a scroll, and the search goes with its folder", async (_way, name, root, id, change) => {
    const app = await searched(name);
    const scroll = vi.mocked(HTMLElement.prototype.scrollTo);
    scroll.mockClear();
    await change(app);
    await settled();
    expect(app.pane.tabs.activeTabId()).toBe(id);
    expect([counter("editor"), counter("preview")]).toEqual(["2/3", "2/3"]);
    expect(scroll).not.toHaveBeenCalled();

    await app.folder.requestCloseRoot(other(root));
    await settled();
    expect(app.searches()).toEqual(["secret", "secret"]);
    expect(app.bars()).toEqual([true, true]);
    expect([counter("editor"), counter("preview")]).toEqual(["2/3", "2/3"]);

    await app.folder.requestCloseRoot(root);
    await settled();
    expect(app.searches()).toEqual(["", ""]);
    expect(app.bars()).toEqual([false, false]);
  });

  it.each(WAYS)("%s with its tab closed: the search goes with the folder of now", async (_way, name, root, _id, change) => {
    const app = await searched(name);
    await app.show("/b", "plain.md");
    app.pane.tabs.closeTab(`/a::${name}`);
    flush();
    await change(app);
    await app.folder.requestCloseRoot(other(root));
    await settled();
    expect(app.searches()).toEqual(["secret", "secret"]);
    await app.folder.requestCloseRoot(root);
    await settled();
    expect(app.searches()).toEqual(["", ""]);
    expect(app.bars()).toEqual([false, false]);
  });

  it("a second tab of the file, closed, and the file moved: the search goes with the new folder", async () => {
    const app = await open(["/a", "/b"]);
    await app.show("/a", "secret.md");
    const twin = app.pane.tabs.openTab(entry("secret.md"), "/a");
    flush();
    expect(twin).not.toBe("/a::secret.md");
    app.pane.setEditorMode("split");
    app.pane.setHtml("<p>secret</p>");
    flush();
    await search(app, "secret");
    await app.show("/b", "plain.md");
    app.pane.tabs.closeTabs([twin, "/a::secret.md"]);
    flush();
    await app.folder.handleMove(entry("secret.md"), "", "/a", "/b");
    await app.folder.requestCloseRoot("/a");
    await settled();
    expect(app.searches()).toEqual(["secret", "secret"]);
    await app.folder.requestCloseRoot("/b");
    await settled();
    expect(app.searches()).toEqual(["", ""]);
  });

  it.each(WAYS)("%s, its tab in the other pane: the search of this pane follows it", async (_way, name, root, _id, change) => {
    const app = await searched(name, 2);
    await app.show("/b", "plain.md", 0);
    app.actions.moveTab(`/a::${name}`, 0);
    await settled();
    expect(app.panes[0]!.tabs.getTab(`/a::${name}`)).toBeUndefined();
    expect(app.panes[1]!.tabs.activeTabId()).toBe(`/a::${name}`);
    await change(app);
    await app.folder.requestCloseRoot(other(root));
    await settled();
    expect(app.searches(0)).toEqual(["secret", "secret"]);
    await app.folder.requestCloseRoot(root);
    await settled();
    expect(app.searches(0)).toEqual(["", ""]);
    expect(app.bars()).toEqual([false, false]);
  });

  it("the file open in the two panes: each one keeps its own result", async () => {
    const app = await searched("secret.md", 2);
    await app.show("/a", "secret.md", 1);
    await search(app, "secret", 1);
    click("preview", "Next", 1);
    click("preview", "Next", 1);
    expect([counter("preview", 0), counter("preview", 1)]).toEqual(["2/3", "3/3"]);
    await app.folder.handleRename(entry("secret.md"), "/a", "other.md");
    await settled();
    expect([counter("preview", 0), counter("preview", 1)]).toEqual(["2/3", "3/3"]);
  });

  it("moved over a file that this pane has open too: the tab behind a New Tab comes back at its result", async () => {
    disk.files["/a"]!["docs/secret.md"] = "replaced";
    const app = await searched("secret.md", 2);
    await app.show("/a", "docs/secret.md", 1);
    await app.show("/a", "secret.md", 1);
    await search(app, "secret", 1);
    click("preview", "Next", 1);
    expect(counter("preview", 1)).toBe("2/3");
    app.newTab(1);
    await app.folder.handleMove(entry("secret.md"), "docs", "/a");
    // This pane keeps the two texts, so the moved one has an id of its own.
    const moved = app.panes[1]!.tabs.tabs().find((tab) => tab.editorContent.startsWith("secret"))!;
    expect(moved.id).not.toBe("/a::docs/secret.md");
    await app.actions.activateTab(app.panes[1]!, moved.id);
    await settled();
    expect(counter("preview", 1)).toBe("2/3");
  });

  it("a new file with the old name is another document", async () => {
    const app = await searched("secret.md");
    await app.folder.handleMove(entry("secret.md"), "", "/a", "/b");
    disk.files["/a"]!["secret.md"] = "secret again";
    await app.show("/a", "secret.md");
    await search(app, "again");
    await app.folder.requestCloseRoot("/b");
    await settled();
    expect(app.searches()).toEqual(["again", "again"]);
    await app.folder.requestCloseRoot("/a");
    await settled();
    expect(app.searches()).toEqual(["", ""]);
  });
});

describe("nothing open, nothing left", () => {
  const draft = entry(scratchPath("Untitled-1.md"));
  async function withDraft(folders: string[]) {
    const app = await open(folders);
    app.pane.tabs.openTab(draft, SCRATCH_ROOT_ID);
    app.pane.setSelectedFile(draft);
    app.pane.setSelectedRootId(SCRATCH_ROOT_ID);
    app.pane.setEditorContent("draft, draft");
    app.pane.setHtml("<p>draft, draft</p>");
    app.pane.setEditorMode("split");
    flush();
    return app;
  }
  const closeDraft = (app: Awaited<ReturnType<typeof open>>) => {
    app.pane.tabs.closeTab(app.pane.tabs.activeTabId()!);
    flush();
  };

  it.each([["no folder", []], ["a folder", ["/a"]]])("a draft closed, with %s open, takes the search made in it", async (_with, folders) => {
    const app = await withDraft(folders);
    await search(app, "draft");
    expect(app.searches()).toEqual(["draft", "draft"]);
    closeDraft(app);
    await settled();
    expect(app.searches()).toEqual(["", ""]);
    expect(app.bars()).toEqual([false, false]);
  });

  it("empty bars close with the last document", async () => {
    const app = await withDraft([]);
    app.openBars();
    closeDraft(app);
    await settled();
    expect(app.bars()).toEqual([false, false]);
  });

  it("a file searched after its folder closed takes the search when its tab closes", async () => {
    const app = await open(["/a", "/b"]);
    await app.show("/a", "secret.md");
    let answered!: () => void;
    disk.registry = new Promise((resolve) => { answered = resolve; });
    const closing = app.folder.requestCloseRoot("/a");
    await until(() => expect(app.pane.tabs.tabs()).toEqual([]));
    await app.show("/a", "secret.md");
    app.pane.setEditorContent("secret, not saved");
    flush();
    answered();
    await closing;
    await search(app, "secret");
    await app.folder.requestCloseRoot("/b");
    await settled();
    expect(app.searches()).toEqual(["secret", "secret"]);
    closeDraft(app);
    await settled();
    expect(app.searches()).toEqual(["", ""]);
    expect(app.bars()).toEqual([false, false]);
  });
});

describe("the two bars, empty, do the same", () => {
  it("opened over A, with B in front now: both stay when A closes, and close with B", async () => {
    const app = await open(["/a", "/b"]);
    await app.show("/a", "secret.md");
    app.openBars();
    await settled();
    await app.show("/b", "plain.md");
    await app.folder.requestCloseRoot("/a");
    await settled();
    expect(app.bars()).toEqual([true, true]);
    await app.folder.requestCloseRoot("/b");
    await settled();
    expect(app.bars()).toEqual([false, false]);
  });

  it("with a New Tab in front of the last document, both close", async () => {
    const app = await open(["/a", "/b"]);
    await app.show("/a", "secret.md");
    app.openBars();
    app.newTab();
    await app.folder.requestCloseRoot("/a");
    await settled();
    expect(app.bars()).toEqual([false, false]);
  });
});

describe("split and collapse", () => {
  it("the split closed: the pane that stays keeps its search, with its document in its folder", async () => {
    const app = await open(["/a", "/b"], { panes: 2 });
    await app.show("/a", "secret.md", 0);
    await search(app, "secret", 0);
    await app.show("/b", "plain.md", 1);
    await search(app, "plain", 1);
    app.manager.collapseRightPane();
    await settled();
    expect(app.searches(0)).toEqual(["secret", "secret"]);
    await app.folder.requestCloseRoot("/b");
    await settled();
    expect([app.searches(0), app.bars()]).toEqual([["secret", "secret"], [true, true]]);
    await app.folder.requestCloseRoot("/a");
    await settled();
    expect([app.searches(0), app.bars()]).toEqual([["", ""], [false, false]]);
  });
});

describe("the size chosen for an image", () => {
  it("is of its pane, and follows the document to a new name", async () => {
    disk.files["/a"]!["pictures.md"] = 'one <img src="a.png">';
    const app = await open(["/a"], { panes: 2 });
    const sizes = () => app.panes.map((_, index) => {
      const view = document.querySelectorAll(".pane-view")[index]!;
      return view.querySelector<HTMLImageElement>("article img")?.dataset.size ?? "fit";
    });
    await app.show("/a", "pictures.md", 0);
    await app.show("/a", "pictures.md", 1);
    const [id] = app.panes.map((pane) => pane.tabs.activeTabId());
    expect(app.panes[1]!.tabs.activeTabId()).toBe(id);
    await until(() => expect(document.querySelectorAll("article img")).toHaveLength(2));
    document.querySelector<HTMLElement>("article img")!.click();
    await until(() => expect(document.querySelector(".img-size-btn")).not.toBeNull());
    [...document.querySelectorAll<HTMLElement>(".img-size-btn")].find((one) => one.title === "Small")!.click();
    // The person types in both.
    for (const pane of app.panes) pane.setHtml('<p>two <img src="a.png"></p>');
    await until(() => expect([...document.querySelectorAll("article")].map((one) => one.textContent)).toEqual(["two ", "two "]));
    expect(sizes()).toEqual(["small", "fit"]);
    app.actions.renameOpenTab(app.panes[0]!, "/a", "pictures.md", entry("photos.md"));
    flush();
    app.panes[0]!.setHtml('<p>three <img src="a.png"></p>');
    await until(() => expect(document.querySelector("article")!.textContent).toBe("three "));
    expect(sizes()[0]).toBe("small");
    // Another file with the old name, and an image with the same address.
    await app.show("/a", "pictures.md", 0);
    expect(app.panes[0]!.tabs.activeTabId()).toBe(id);
    await until(() => expect(document.querySelector("article")!.textContent).toBe("one "));
    expect(sizes()[0]).toBe("fit");
  });
});
