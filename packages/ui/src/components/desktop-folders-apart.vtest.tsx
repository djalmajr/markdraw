// Each open folder keeps its own files, when two of them have the same path, names
// with the same start, or one is inside the other: References (MRK-349), the trees
// and the tabs (MRK-352), and "Go back" over a file that is gone (MRK-356).
//
// The real `App`, mounted: only the system is simulated.
import { createComponent, flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { EditorView } from "@codemirror/view";
import { setStoredIndexingTier } from "@markdraw/core/ai-prefs.ts";
import { setOpenRoots, setTabSession } from "@markdraw/core/tabs.ts";
import type { FSEntry } from "@markdraw/core/types.ts";
import { switchLocale } from "@markdraw/i18n/solid";

const ONE = "/work/one";
const TWO = "/work/two";
const TIMEOUT = 60_000;
const MISSING = "No such file or directory (os error 2)";

// happy-dom dispatches `selectionchange` inside the update of a focused editor.
document.addEventListener("selectionchange", (event) => event.stopImmediatePropagation(), true);

let disk: Map<string, string>;
/** Links of the disk: the name, and the folder it leads to. */
let links: Record<string, string>;
/** The folders whose tree was read. */
let trees: string[];
/** Holds the answer about where a path really is. */
let hold: ((path: string) => Promise<void> | undefined) | undefined;
let listeners: Map<string, unknown[]>;
let unmount: (() => void) | undefined;

/** For the system, slashes that follow each other are one. */
function real(path: string): string {
  const names: string[] = [];
  for (const name of path.split(/\/+/)) {
    if (name === "..") names.pop();
    else names.push(name);
  }
  const plain = names.join("/");
  const link = Object.keys(links).find((from) => plain === from || plain.startsWith(`${from}/`));
  return link ? links[link]! + plain.slice(link.length) : plain;
}

function readDir(root: string, hidden: boolean, parent = ""): FSEntry[] {
  const start = real(`${root}/${parent}`).replace(/\/*$/, "/");
  const names = [...disk.keys()].filter((path) => path.startsWith(start)).map((path) => path.slice(start.length))
    .filter((name) => hidden || !name.startsWith("."));
  const folders = new Set(names.filter((name) => name.includes("/")).map((name) => name.split("/")[0]!));
  return [
    ...[...folders].map((name): FSEntry => ({ kind: "directory", name, path: parent + name, children: readDir(root, hidden, `${parent}${name}/`) })),
    ...names.filter((name) => !name.includes("/")).map((name): FSEntry => ({ kind: "file", name, path: parent + name })),
  ];
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  switchLocale("en");
  setStoredIndexingTier("off");
  localStorage.setItem("markdraw-file-tree-show-hidden", "false");
  links = {};
  trees = [];
  hold = undefined;
  listeners = new Map();
  const callbacks: unknown[] = [];
  const invoke = async (command: string, args: Record<string, never>) => {
    const at = (path: string) => real(path);
    switch (command) {
      case "read_dir":
        trees.push(args["path"]!);
        return readDir(args["path"]!, args["includeHiddenEntries"]!);
      case "read_file":
        if (!disk.has(at(args["path"]!))) throw MISSING;
        return disk.get(at(args["path"]!));
      case "write_file": disk.set(at(args["path"]!), args["content"]!); return;
      case "rename_file": {
        const [from, to] = [at(`${args["root"]}/${args["oldRelative"]}`), at(`${args["root"]}/${args["newRelative"]}`)];
        for (const [path, text] of [...disk]) {
          if (path !== from && !path.startsWith(`${from}/`)) continue;
          disk.delete(path);
          disk.set(to + path.slice(from.length), text);
        }
        return;
      }
      case "reply_link_destination": {
        const path = at((args["links"] as string[])[0]!);
        await hold?.(path);
        const folder = [...disk.keys()].some((file) => file.startsWith(path.replace(/\/*$/, "/")));
        return { path: path || "/", folder, exists: folder || disk.has(path), looked: true, inside: true, place: null, spelled: null };
      }
      case "get_startup_args":
      case "ai_mcp_list_servers":
      case "mcp_discover":
      case "skills_discover": return [];
      case "plugin:app|version": return "1.0.0";
      case "plugin:event|listen": listeners.set(args["event"]!, [...listeners.get(args["event"]!) ?? [], callbacks[Number(args["handler"]) - 1]]); return 1;
      case "plugin:window|is_visible": return true;
    }
  };
  vi.stubGlobal("__TAURI_INTERNALS__", {
    invoke, convertFileSrc: (path: string) => `asset://${path}`, transformCallback: (callback: unknown) => callbacks.push(callback),
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
  });
  vi.stubGlobal("__TAURI_EVENT_PLUGIN_INTERNALS__", { unregisterListener: vi.fn() });
  vi.stubGlobal("Worker", class {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    postMessage({ id, processedContent }: { id: number; processedContent: string }) {
      queueMicrotask(() => this.onmessage?.({ data: { id, html: `<p>${processedContent}</p>`, error: null } }));
    }
    terminate() {}
    addEventListener() {}
    removeEventListener() {}
  });
});

afterEach(async () => {
  try {
    await settle();
    unmount?.();
    cleanup();
    await settle();
    vi.clearAllTimers();
  } finally {
    unmount = undefined;
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});

async function settle(ms = 0) {
  for (let i = 0; i < 12; i++) {
    await vi.advanceTimersByTimeAsync(i === 0 ? ms : 0);
    flush();
  }
}

/** The app as it comes back with these folders, and a tab in each pane. */
async function mount(roots: string[], panes: { path: string; root: string }[] = []) {
  localStorage.setItem("markdraw-pane-layout", JSON.stringify({ paneCount: Math.max(panes.length, 1), activePaneIndex: 0 }));
  setOpenRoots(roots.map((path) => ({ id: path, path })));
  panes.forEach(({ path, root }, pane) => {
    const id = `${root}::${path}`;
    setTabSession(
      { tabs: [{ id, filePath: path, rootId: root, fileName: path.split("/").pop()!, isPinned: true, editorMode: "preview" }], activeTabId: id },
      `markdraw-tab-session-pane-${pane}`,
    );
  });
  const { App } = await import("../../../../apps/desktop/src/app.tsx");
  unmount = render(() => createComponent(App, {})).unmount;
  await settle(400);
  trees = [];
}

const all = (selector: string, root: ParentNode = document) => Array.from(root.querySelectorAll<HTMLElement>(selector));
const nameOf = (row: HTMLElement) => `${row.dataset.rootId}: ${row.dataset.path}`;
const rows = () => all(".tree-item").map(nameOf);
/** The file on the screen of the pane in use, as the tree marks it. */
const marked = () => all(".tree-item.selected").map(nameOf);
const paneAt = (pane: number) => document.querySelector<HTMLElement>(`[data-pane-index="${pane}"]`)!;
const tabsOf = (pane = 0) => all(".tab-bar-item-name", paneAt(pane)).map((tab) => tab.textContent!.trim());
const textOf = (pane = 0) => all(".content p", paneAt(pane)).map((line) => line.textContent).join();
async function click(el: HTMLElement) {
  fireEvent.pointerDown(el, { button: 0, pointerType: "mouse" });
  fireEvent.pointerUp(el, { button: 0, pointerType: "mouse" });
  fireEvent.click(el);
  await settle(400);
}
async function open(root: string, path: string) {
  const row = all(".tree-item").find((each) => nameOf(each) === `${root}: ${path}`);
  expect(row, `the tree of ${root} lists ${path}`).toBeDefined();
  await click(row!);
}
/** Shows what is in a folder of the tree. */
const expand = (root: string, path: string) =>
  click(all(".tree-item").find((each) => nameOf(each) === `${root}: ${path}`)!.querySelector<HTMLElement>(".tree-chevron")!);
const button = (name: string) => document.querySelector<HTMLElement>(`[aria-label="${name}"]`)!;
const isActive = (name: string) => button(name).getAttribute("aria-disabled") === "false";
const back = () => click(button("Go back"));
const forward = () => click(button("Go forward"));
/** The system tells that these paths changed. */
async function tell(...paths: string[]) {
  for (const call of listeners.get("fs-tree-change") ?? []) (call as (event: unknown) => void)({ payload: { paths } });
  await settle(1_000);
}
const dev = () => (window as unknown as { __DEV__: { openFolder: (path: string) => Promise<unknown>; toggleShowHidden: () => void } }).__DEV__;
/** Gives another name to the row that a click left in use. */
async function rename(name: string) {
  fireEvent.keyDown(all(".tree-item")[0]!.closest("nav")!, { key: "F2" });
  await settle(50);
  const field = document.querySelector<HTMLElement>(".tree-item [contenteditable]:not([contenteditable='false'])")!;
  field.textContent = name;
  fireEvent.input(field);
  fireEvent.keyDown(field, { key: "Enter" });
  await settle(1_000);
}
const files = (...paths: string[]) => new Map(paths.map((path) => [path, `text of ${path}`]));

describe("References, with the same path in two open folders (MRK-349)", () => {
  const references = () => all(".backlinks-link").map((el) => el.title);

  it("lists the files of the folder of the document, and a click opens the one of that folder", async () => {
    disk = files(`${ONE}/notes.md`, `${TWO}/notes.md`);
    disk.set(`${ONE}/a.md`, "[n](notes.md)");
    disk.set(`${TWO}/a.md`, "[n](notes.md)");
    disk.set(`${TWO}/only.md`, "[n](notes.md)");
    await mount([ONE, TWO], [{ path: "notes.md", root: ONE }, { path: "notes.md", root: TWO }]);
    expect(references()).toEqual(["a.md"]);
    fireEvent.mouseDown(paneAt(1));
    await settle();
    expect(references()).toEqual(["a.md", "only.md"]);
    await click(all(".backlinks-link")[0]!);
    expect([marked(), textOf(1), textOf(0)]).toEqual([[`${TWO}: a.md`], "[n](notes.md)", `text of ${ONE}/notes.md`]);
  }, TIMEOUT);

  it("a file of another folder that points here opens from its own folder", async () => {
    disk = files(`${TWO}/notes.md`, `${TWO}/a.md`);
    disk.set(`${ONE}/a.md`, "[n](notes.md)");
    await mount([ONE, TWO], [{ path: "notes.md", root: TWO }]);
    expect(references()).toEqual(["a.md"]);
    await click(all(".backlinks-link")[0]!);
    expect([marked(), textOf()]).toEqual([[`${ONE}: a.md`], "[n](notes.md)"]);
  }, TIMEOUT);
});

describe("a change of another program reaches every tree that has it (MRK-352)", () => {
  it.each<[string, string[], string, string[], Record<string, string>?]>([
    ["names with the same start", ["/w/notas", "/w/notas-2"], "/w/notas-2/new.md", ["/w/notas-2: new.md"]],
    ["one folder inside the other", ["/w", "/w/sub"], "/w/sub/new.md", ["/w/sub: new.md", "/w: sub/new.md"]],
    ["the inner folder opened first", ["/w/sub", "/w"], "/w/sub/new.md", ["/w/sub: new.md", "/w: sub/new.md"]],
    ["a drive and a folder of it", ["D:/", "D:/sub"], "D:/sub/new.md", ["D:/: sub/new.md", "D:/sub: new.md"]],
    ["one folder opened by a link too", ["/w/sub", "/link"], "/link/new.md", ["/link: new.md", "/w/sub: new.md"], { "/link": "/w/sub" }],
  ])("%s", async (_, roots, added, expected, disklinks = {}) => {
    links = disklinks;
    disk = files(...roots.map((root) => real(`${root}/old.md`)), `${roots.includes("D:/") ? "D:" : "/w"}/sub/old.md`);
    await mount(roots);
    // The folder that the parent shows is open: its files are rows.
    const parent = all(".tree-item").find((row) => row.dataset.path === "sub");
    if (parent) await expand(parent.dataset.rootId!, "sub");
    const before = rows();
    disk.set(real(added), "new");
    await tell(added, added);
    expect(rows().filter((row) => !before.includes(row)).toSorted()).toEqual(expected);
    // Each folder once, and no other one.
    expect(trees.toSorted()).toEqual(expected.map((row) => row.split(": ")[0]).toSorted());
  }, TIMEOUT);
});

describe("a tab follows the file that another open folder renames (MRK-352)", () => {
  it.each([["a folder", "/w", "/w/sub"], ["a drive", "D:/", "D:/sub"]])("%s and one inside it: what is typed goes to the new name", async (_, outer, inner) => {
    const at = (path: string) => real(`${outer}/${path}`);
    disk = files(at("sub/a.md"), at("top.md"));
    await mount([outer, inner], [{ path: "a.md", root: inner }, { path: "top.md", root: outer }]);
    fireEvent.mouseDown(paneAt(1));
    await settle();
    await expand(outer, "sub");
    await open(outer, "sub/a.md");
    await rename("b.md");
    expect([[...disk.keys()].toSorted(), tabsOf(0)]).toEqual([[at("sub/b.md"), at("top.md")], ["b.md"]]);
    fireEvent.mouseDown(paneAt(0));
    await settle();
    await click(all(".toolbar [role='tab']").find((el) => el.textContent!.trim() === "Edit")!);
    const view = EditorView.findFromDOM(paneAt(0).querySelector<HTMLElement>(".cm-editor")!)!;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "typed" } });
    await settle(3_000);
    expect([[...disk.keys()].toSorted(), disk.get(at("sub/b.md"))]).toEqual([[at("sub/b.md"), at("top.md")], "typed"]);
  }, TIMEOUT);
});

describe("\"Go back\" and \"Go forward\" over a file that no tree lists (MRK-356)", () => {
  const start = async (...paths: string[]) => {
    disk = files(...["a.md", "b.md", "c.md", ".hidden.md", "docs/d.md"].map((path) => `${ONE}/${path}`), `${TWO}/a.md`, `${TWO}/b.md`);
    await mount([ONE, TWO]);
    for (const path of paths) {
      const [root, name] = path.startsWith("two:") ? [TWO, path.slice(4)] : [ONE, path];
      await open(root, name);
    }
  };
  const shown = () => [marked(), textOf()];
  const on = (path: string, root = ONE) => [[`${root}: ${path}`], `text of ${root}/${path}`];

  it("a file that another program deleted is skipped, and forward comes back to where the person was", async () => {
    await start("a.md", "b.md", "c.md");
    disk.delete(`${ONE}/b.md`);
    await tell(`${ONE}/b.md`);
    await back();
    expect(shown()).toEqual(on("a.md"));
    expect([isActive("Go back"), isActive("Go forward")]).toEqual([false, true]);
    await forward();
    expect(shown()).toEqual(on("c.md"));
    expect(isActive("Go forward")).toBe(false);
  }, TIMEOUT);

  it("the button is not active when only files that are gone are left, and is again when one is made again", async () => {
    await start("b.md", "c.md");
    expect(isActive("Go back")).toBe(true);
    disk.delete(`${ONE}/b.md`);
    await tell(`${ONE}/b.md`);
    expect(isActive("Go back")).toBe(false);
    disk.set(`${ONE}/b.md`, `text of ${ONE}/b.md`);
    await tell(`${ONE}/b.md`);
    expect(isActive("Go back")).toBe(true);
    await back();
    expect(shown()).toEqual(on("b.md"));
  }, TIMEOUT);

  it("a hidden file opens, also from a tab that has it, and one deleted that nobody told about is skipped", async () => {
    await start("a.md");
    dev().toggleShowHidden();
    await settle(400);
    await open(ONE, ".hidden.md");
    await open(ONE, "c.md");
    dev().toggleShowHidden();
    await settle(400);
    expect(rows()).not.toContain(`${ONE}: .hidden.md`);
    expect(isActive("Go back")).toBe(true);
    await back();
    expect([textOf(), tabsOf()]).toEqual([`text of ${ONE}/.hidden.md`, [".hidden.md"]]);
    // A fixed tab keeps it while another file is on the screen.
    fireEvent.dblClick(all(".tab-bar-item-name", paneAt(0))[0]!);
    await settle(400);
    await forward();
    expect(shown()).toEqual(on("c.md"));
    await back();
    expect(textOf()).toBe(`text of ${ONE}/.hidden.md`);
    await forward();
    disk.delete(`${ONE}/.hidden.md`);
    await back();
    expect(shown()).toEqual(on("a.md"));
  }, TIMEOUT);

  it("a folder renamed in the app takes the entries of its files", async () => {
    await start();
    await expand(ONE, "docs");
    for (const path of ["docs/d.md", "c.md", "docs"]) await open(ONE, path);
    await rename("papers");
    expect([...disk.keys()]).toContain(`${ONE}/papers/d.md`);
    await back();
    expect(textOf()).toBe(`text of ${ONE}/docs/d.md`);
    expect(marked()).toEqual([`${ONE}: papers/d.md`]);
  }, TIMEOUT);

  it("the files of a closed folder are skipped, and count again when it is open again", async () => {
    await start("a.md", "two:b.md", "c.md");
    const root = all(".workspace-root-block").find((block) => block.querySelector(".workspace-root-name")!.textContent === "two")!;
    await click(root.querySelector<HTMLElement>(".workspace-root-btn")!);
    await click(all('[role="menuitem"]').find((el) => el.textContent!.includes("Close"))!);
    expect(all(".workspace-root-name").map((el) => el.textContent)).toEqual(["one"]);
    await back();
    expect(shown()).toEqual(on("a.md"));
    expect(isActive("Go back")).toBe(false);
    await forward();
    expect(shown()).toEqual(on("c.md"));
    await dev().openFolder(TWO);
    await settle(400);
    await back();
    expect(shown()).toEqual(on("b.md", TWO));
  }, TIMEOUT);

  it("the same path in two folders is two entries, and one of them can be gone", async () => {
    await start("c.md", "a.md", "two:a.md", "b.md");
    disk.delete(`${TWO}/a.md`);
    await tell(`${TWO}/a.md`);
    await back();
    expect(shown()).toEqual(on("a.md"));
    await back();
    expect(shown()).toEqual(on("c.md"));
  }, TIMEOUT);

  it("the file on the screen, met again after a gap, is not a step", async () => {
    await start("c.md", "a.md", "b.md", "a.md");
    disk.delete(`${ONE}/b.md`);
    await tell(`${ONE}/b.md`);
    await back();
    expect(shown()).toEqual(on("c.md"));
  }, TIMEOUT);

  describe("while the disk did not answer yet", () => {
    /** The history is a, a hidden file, c; the look at the hidden one waits. */
    async function waiting() {
      await start("a.md");
      dev().toggleShowHidden();
      await settle(400);
      await open(ONE, ".hidden.md");
      await open(ONE, "c.md");
      dev().toggleShowHidden();
      await settle(400);
      const answer = Promise.withResolvers<void>();
      hold = (path) => (path.endsWith(".hidden.md") ? answer.promise : undefined);
      await back();
      expect(shown()).toEqual(on("c.md"));
      return async () => {
        answer.resolve();
        await settle(400);
      };
    }

    it("a second click is a second step", async () => {
      const answer = await waiting();
      await back();
      await answer();
      expect(shown()).toEqual(on("a.md"));
    }, TIMEOUT);

    it("a file that the person opens meanwhile stays", async () => {
      const answer = await waiting();
      await open(ONE, "b.md");
      await answer();
      expect(shown()).toEqual(on("b.md"));
      expect(isActive("Go forward")).toBe(false);
    }, TIMEOUT);

    it("so does the pane that the person goes to", async () => {
      const answer = await waiting();
      fireEvent.keyDown(document.body, { key: "\\", code: "Backslash", ctrlKey: true });
      await settle(400);
      expect(paneAt(1), "the split is open").not.toBeNull();
      const before = [textOf(0), textOf(1)];
      await answer();
      expect([textOf(0), textOf(1)]).toEqual(before);
    }, TIMEOUT);
  });

  it("one history for both panes: it opens in the pane in use", async () => {
    disk = files(`${ONE}/a.md`, `${ONE}/b.md`, `${ONE}/c.md`);
    await mount([ONE], [{ path: "a.md", root: ONE }, { path: "a.md", root: ONE }]);
    await open(ONE, "b.md");
    fireEvent.mouseDown(paneAt(1));
    await settle();
    await open(ONE, "c.md");
    await open(ONE, "a.md");
    disk.delete(`${ONE}/c.md`);
    await tell(`${ONE}/c.md`);
    await back();
    expect([textOf(0), textOf(1)]).toEqual([`text of ${ONE}/b.md`, `text of ${ONE}/b.md`]);
  }, TIMEOUT);
});
