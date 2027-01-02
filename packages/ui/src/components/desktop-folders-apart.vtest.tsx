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
/** What the disk was asked about: is this path there, and where is it really. */
let asked: string[];
/** How many of these the start of the app had. */
let askedAtStart: number;
/** Holds the answer about where a path really is. */
let hold: ((path: string) => Promise<void> | undefined) | undefined;
/** The disk cannot tell if a file is there. */
let isBlind: boolean;
/** The disk refuses to write these. */
let refuses: ((path: string) => boolean) | undefined;
/** The files that the watcher of the open document follows, at each change of it. */
let watched: string[][];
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
  asked = [];
  hold = undefined;
  isBlind = false;
  refuses = undefined;
  watched = [];
  listeners = new Map();
  const callbacks: unknown[] = [];
  const invoke = async (command: string, args: Record<string, never>) => {
    const at = (path: string) => real(path);
    switch (command) {
      // The answer that asks for a whole read: this disk has no reader of a part.
      case "read_dir_changes": return { whole: true, folders: [] };
      case "read_dir":
        trees.push(args["path"]!);
        return readDir(args["path"]!, args["includeHiddenEntries"]!);
      case "read_file":
        if (!disk.has(at(args["path"]!))) throw MISSING;
        return disk.get(at(args["path"]!));
      case "watch_paths": watched.push(args["paths"]!); return;
      case "write_file":
        if (refuses?.(at(args["path"]!))) throw "Input/output error (os error 5)";
        disk.set(at(args["path"]!), args["content"]!); return;
      case "rename_file": {
        const [from, to] = [at(`${args["root"]}/${args["oldRelative"]}`), at(`${args["root"]}/${args["newRelative"]}`)];
        if (![...disk.keys()].some((path) => path === from || path.startsWith(`${from}/`))) throw MISSING;
        for (const [path, text] of [...disk]) {
          if (path !== from && !path.startsWith(`${from}/`)) continue;
          disk.delete(path);
          disk.set(to + path.slice(from.length), text);
        }
        return;
      }
      case "trash_path": {
        const gone = at(`${args["root"]}/${args["relative"]}`);
        for (const path of [...disk.keys()]) if (path === gone || path.startsWith(`${gone}/`)) disk.delete(path);
        return;
      }
      case "reply_link_destination": {
        const path = at((args["links"] as string[])[0]!);
        asked.push((args["links"] as string[])[0]!);
        const folder = [...disk.keys()].some((file) => file.startsWith(path.replace(/\/*$/, "/")));
        // The answer is of the moment of the question, also when it comes late.
        const [isThere, waits] = [disk.has(path), hold?.(path)];
        await waits;
        return { path: path || "/", folder, exists: folder || (isThere && disk.has(path)), looked: !isBlind, inside: true, place: null, spelled: null };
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
async function mount(roots: string[], panes: { path: string; root: string }[] = [], session?: Parameters<typeof setTabSession>[0]) {
  localStorage.setItem("markdraw-pane-layout", JSON.stringify({ paneCount: Math.max(panes.length, 1), activePaneIndex: 0 }));
  setOpenRoots(roots.map((path) => ({ id: path, path })));
  panes.forEach(({ path, root }, pane) => {
    const id = `${root}::${path}`;
    setTabSession(
      { tabs: [{ id, filePath: path, rootId: root, fileName: path.split("/").pop()!, isPinned: true, editorMode: "preview" }], activeTabId: id },
      `markdraw-tab-session-pane-${pane}`,
    );
  });
  if (session) setTabSession(session, "markdraw-tab-session-pane-0");
  const { App } = await import("../../../../apps/desktop/src/app.tsx");
  unmount = render(() => createComponent(App, {})).unmount;
  await settle(400);
  trees = [];
  askedAtStart = asked.length;
  asked = [];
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
const dev = () => (window as unknown as { __DEV__: { openFolder: (path: string) => Promise<unknown>; toggleShowHidden: () => void; moveTab: (tabId: string, fromPane: number) => void } }).__DEV__;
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
/** Shows the editor of the pane in use, and types this over what it has. */
async function type(text: string, pane = 0) {
  await click(all(".toolbar [role='tab']").find((el) => el.textContent!.trim() === "Edit")!);
  const view = EditorView.findFromDOM(paneAt(pane).querySelector<HTMLElement>(".cm-editor")!)!;
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
  await settle();
}
/** The text of the editor on the screen, or null when there is none. */
const editorText = (pane = 0) => {
  const editor = paneAt(pane).querySelector<HTMLElement>(".cm-editor");
  return editor && EditorView.findFromDOM(editor)!.state.doc.toString();
};
/** The file that the pane in use says it shows. */
const selectedPath = () => document.querySelector(".status-breadcrumb")!.textContent!.split("/").at(-1)!.trim();
const tabNamed = (name: string, pane = 0) => all(".tab-bar-item-name", paneAt(pane)).find((tab) => tab.textContent!.trim() === name)!;
/** A double click fixes the tab, which then stays when another file is opened. */
async function fix(name: string) {
  fireEvent.dblClick(tabNamed(name));
  await settle(400);
}
const mode = (name: string) => all(".toolbar [role='tab']").find((el) => el.textContent!.trim() === name)!;
async function toggleHidden() {
  dev().toggleShowHidden();
  await settle(400);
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

// The one rule: what is on the screen goes away only when the disk says it is gone.
describe("a file that no tree lists stays open (MRK-362)", () => {
  const HIDDEN = `${ONE}/.hidden.md`;
  /** `.hidden.md` is in a fixed tab and on the screen, and the tree does not list it. */
  async function hidden() {
    disk = files(HIDDEN, `${ONE}/a.md`, `${ONE}/c.md`);
    await mount([ONE]);
    await toggleHidden();
    await open(ONE, ".hidden.md");
    await fix(".hidden.md");
    await toggleHidden();
    expect(rows()).toEqual([`${ONE}: a.md`, `${ONE}: c.md`]);
    expect(textOf()).toBe(`text of ${HIDDEN}`);
  }
  /** The person sees `c.md`, and `.hidden.md` waits in its tab. */
  async function parked() {
    await hidden();
    await open(ONE, "c.md");
    expect(textOf()).toBe(`text of ${ONE}/c.md`);
  }

  it("after a change in the folder", async () => {
    await hidden();
    disk.set(`${ONE}/new.md`, "new");
    await tell(`${ONE}/new.md`);
    expect(rows()).toContain(`${ONE}: new.md`);
    expect(textOf()).toBe(`text of ${HIDDEN}`);
  }, TIMEOUT);

  it.each([
    ["a change in the folder", () => tell(`${ONE}/a.md`)],
    ["a click on its tab", async () => { await open(ONE, "c.md"); await click(tabNamed(".hidden.md")); }],
  ])("the disk cannot tell if it is there: it stays after %s", async (_, act) => {
    await hidden();
    isBlind = true;
    disk.delete(HIDDEN);
    await act();
    expect(textOf()).toBe(`text of ${HIDDEN}`);
  }, TIMEOUT);

  it("the folder changed, and it was made again by a save before the old answer of the disk: it stays", async () => {
    await hidden();
    const answer = Promise.withResolvers<void>();
    hold = (path) => (path === HIDDEN ? answer.promise : undefined);
    disk.delete(HIDDEN);
    await tell(`${ONE}/a.md`);
    await type("typed meanwhile");
    await settle(3_000);
    expect(disk.get(HIDDEN)).toBe("typed meanwhile");
    answer.resolve();
    await settle(400);
    expect(editorText()).toBe("typed meanwhile");
    expect(watched.at(-1)).toContain(HIDDEN);
    expect(selectedPath()).toBe(".hidden.md");
  }, TIMEOUT);

  it("a click on its tab, and the text it had was saved before the old answer of the disk: it stays", async () => {
    await hidden();
    await type("typed before");
    await open(ONE, "c.md");
    const answer = Promise.withResolvers<void>();
    hold = (path) => (path === HIDDEN ? answer.promise : undefined);
    disk.delete(HIDDEN);
    await click(tabNamed(".hidden.md"));
    await settle(3_000);
    expect(disk.get(HIDDEN)).toBe("typed before");
    answer.resolve();
    await settle(400);
    expect([editorText(), selectedPath()]).toEqual(["typed before", ".hidden.md"]);
  }, TIMEOUT);

  it("gone, with text that was not saved: \"Preview\" shows the text after a click on its tab", async () => {
    await hidden();
    await type("mine");
    refuses = (path) => path === HIDDEN;
    await click(mode("Preview"));
    expect(textOf()).toBe("mine");
    await open(ONE, "c.md");
    disk.delete(HIDDEN);
    await click(tabNamed(".hidden.md"));
    expect(textOf()).toBe("mine");
  }, TIMEOUT);

  it("a click on its tab aims the watcher of the open document at it", async () => {
    await parked();
    expect(watched.at(-1)).toContain(`${ONE}/c.md`);
    await click(tabNamed(".hidden.md"));
    expect(watched.at(-1)).toContain(HIDDEN);
  }, TIMEOUT);

  it("opened again by a link while its tab is there, it is one more step of the history", async () => {
    await hidden();
    disk.set(`${ONE}/a.md`, '<a href=".hidden.md">hidden</a>');
    await open(ONE, "c.md");
    await open(ONE, "a.md");
    const link = all(".content a", paneAt(0))[0]!;
    fireEvent.mouseDown(link);
    fireEvent.click(link);
    await settle(400);
    expect(textOf()).toBe(`text of ${HIDDEN}`);
    await back();
    expect(marked()).toEqual([`${ONE}: a.md`]);
  }, TIMEOUT);

  it("after it is typed in and saved by itself, and the typing goes on", async () => {
    await hidden();
    await type("one word");
    await settle(3_000);
    expect(disk.get(HIDDEN)).toBe("one word");
    await tell(HIDDEN);
    expect(editorText()).toBe("one word");
    await type("two words");
    await settle(3_000);
    await tell(HIDDEN);
    expect([disk.get(HIDDEN), editorText()]).toEqual(["two words", "two words"]);
  }, TIMEOUT);

  it("after a click on its tab, with the text that was not saved", async () => {
    await hidden();
    await type("not saved");
    await open(ONE, "c.md");
    await click(tabNamed(".hidden.md"));
    expect(editorText()).toBe("not saved");
    await settle(3_000);
    expect(disk.get(HIDDEN)).toBe("not saved");
  }, TIMEOUT);

  it("while the disk does not answer, its text is there; when the file is gone, it leaves", async () => {
    await parked();
    const answer = Promise.withResolvers<void>();
    hold = (path) => (path === HIDDEN ? answer.promise : undefined);
    await click(tabNamed(".hidden.md"));
    expect(textOf()).toBe(`text of ${HIDDEN}`);
    disk.delete(HIDDEN);
    answer.resolve();
    await settle(400);
    expect(textOf()).not.toContain("text of");
    expect(tabsOf()).toContain(".hidden.md");
  }, TIMEOUT);

  it("an answer that comes after the person went to another tab changes nothing there", async () => {
    await parked();
    const answer = Promise.withResolvers<void>();
    hold = (path) => (path === HIDDEN ? answer.promise : undefined);
    await click(tabNamed(".hidden.md"));
    disk.delete(HIDDEN);
    await click(tabNamed("c.md"));
    answer.resolve();
    await settle(400);
    expect([marked(), textOf()]).toEqual([[`${ONE}: c.md`], `text of ${ONE}/c.md`]);
  }, TIMEOUT);

  it("the folder changed, and the person opened another file before the disk answered: that one stays", async () => {
    await hidden();
    const answer = Promise.withResolvers<void>();
    hold = (path) => (path === HIDDEN ? answer.promise : undefined);
    disk.delete(HIDDEN);
    await tell(`${ONE}/a.md`);
    expect(textOf()).toBe(`text of ${HIDDEN}`);
    await open(ONE, "c.md");
    answer.resolve();
    await settle(400);
    expect([marked(), textOf()]).toEqual([[`${ONE}: c.md`], `text of ${ONE}/c.md`]);
  }, TIMEOUT);

  it("one that is gone leaves the screen when the folder changes, and its text that was not saved stays", async () => {
    await hidden();
    disk.delete(HIDDEN);
    await tell(`${ONE}/a.md`);
    expect(textOf()).not.toContain("text of");
    disk.set(HIDDEN, "again");
    await open(ONE, "c.md");
    await click(tabNamed(".hidden.md"));
    await type("mine");
    disk.delete(HIDDEN);
    // The autosave did not run yet.
    for (const call of listeners.get("fs-tree-change") ?? []) (call as (event: unknown) => void)({ payload: { paths: [`${ONE}/a.md`] } });
    await settle(400);
    expect(editorText()).toBe("mine");
  }, TIMEOUT);

  it.each([
    ["a click on its tab", () => click(tabNamed(".hidden.md"))],
    ["\"Go back\"", () => back()],
  ])("%s shows what another program wrote in it meanwhile", async (_, show) => {
    await parked();
    disk.set(HIDDEN, "NEW TEXT");
    await tell(HIDDEN);
    await show();
    expect(textOf()).toBe("NEW TEXT");
  }, TIMEOUT);

  it("with text that was not saved, the notice says that the file changed", async () => {
    await hidden();
    await type("mine");
    await open(ONE, "c.md");
    disk.set(HIDDEN, "of another program");
    await tell(HIDDEN);
    await click(tabNamed(".hidden.md"));
    await settle(3_000);
    expect([editorText(), disk.get(HIDDEN)]).toEqual(["mine", "of another program"]);
    expect(paneAt(0).querySelector('[role="alert"], [role="status"]')?.textContent).toContain(".hidden.md");
  }, TIMEOUT);

  it("a tab that was not read yet is read", async () => {
    disk = files(HIDDEN, `${ONE}/c.md`);
    localStorage.setItem("markdraw-file-tree-show-hidden", "true");
    const tab = (path: string) => ({ id: `${ONE}::${path}`, filePath: path, rootId: ONE, fileName: path, isPinned: true, editorMode: "preview" as const });
    await mount([ONE], [], { tabs: [tab(".hidden.md"), tab("c.md")], activeTabId: `${ONE}::c.md` });
    await toggleHidden();
    expect([rows(), tabsOf()]).toEqual([[`${ONE}: c.md`], [".hidden.md", "c.md"]]);
    await click(tabNamed(".hidden.md"));
    expect(textOf()).toBe(`text of ${HIDDEN}`);
  }, TIMEOUT);

  it("its tab goes to the other pane, and the one of a file that is gone does not", async () => {
    await parked();
    dev().moveTab(`${ONE}::.hidden.md`, 0);
    await settle(400);
    expect([tabsOf(0), tabsOf(1), textOf(1)]).toEqual([["c.md"], [".hidden.md"], `text of ${HIDDEN}`]);
    disk.delete(HIDDEN);
    dev().moveTab(`${ONE}::.hidden.md`, 1);
    await settle(400);
    expect([tabsOf(0), tabsOf(1)]).toEqual([["c.md"], [".hidden.md"]]);
  }, TIMEOUT);

  it.each([[".hidden.md", true], [".gone.md", false]])("in the list of recent files, %s: opens is %s", async (name, opens) => {
    disk = files(HIDDEN, `${ONE}/c.md`);
    localStorage.setItem("markdraw-recent-files-v2", JSON.stringify([{ name, path: name, rootName: "one", rootPath: ONE }]));
    await mount([]);
    await click(all(".recent-item-main").find((el) => el.textContent!.includes(name))!);
    expect(tabsOf()).toEqual(opens ? [name] : []);
    if (opens) expect(textOf()).toBe(`text of ${HIDDEN}`);
    expect(JSON.parse(localStorage.getItem("markdraw-recent-files-v2")!)).toHaveLength(opens ? 1 : 0);
  }, TIMEOUT);
});

describe("the line ends of a file that another open folder renames", () => {
  it("are the ones it had, also when the file must be made again", async () => {
    disk = files("D:/top.md");
    disk.set("D:/sub/a.md", "one\r\ntwo\r\n");
    await mount(["D:/", "D:/sub"], [{ path: "a.md", root: "D:/sub" }, { path: "top.md", root: "D:/" }]);
    fireEvent.mouseDown(paneAt(1));
    await settle();
    await expand("D:/", "sub");
    await open("D:/", "sub/a.md");
    await rename("b.md");
    fireEvent.mouseDown(paneAt(0));
    await settle();
    await type("three\nfour\n");
    disk.delete("D:/sub/b.md");
    await settle(3_000);
    expect(disk.get("D:/sub/b.md")).toBe("three\r\nfour\r\n");
  }, TIMEOUT);
});

describe("\"Move to Trash\" by one of two folders that have the file", () => {
  it("the folder and a link to it: the tab of the link closes", async () => {
    links = { "/link": "/real" };
    disk = files("/real/a.md", "/real/z.md");
    await mount(["/real", "/link"], [{ path: "a.md", root: "/link" }]);
    fireEvent.contextMenu(all(".tree-item").find((each) => nameOf(each) === "/real: a.md")!);
    await settle(50);
    fireEvent.click(all('[role="menuitem"]').find((el) => el.textContent!.includes("Trash"))!);
    await settle(50);
    fireEvent.click(all('[role="alertdialog"] button, [role="dialog"] button').find((el) => el.textContent!.includes("Trash"))!);
    await settle(400);
    expect([disk.has("/real/a.md"), tabsOf()]).toEqual([false, []]);
  }, TIMEOUT);

  it.each([["a folder", "/w", "/w/sub"], ["a drive", "D:/", "D:/sub"]])("%s: the tab of the other one closes, and one with text that was not saved stays", async (_, outer, inner) => {
    const at = (path: string) => real(`${outer}/${path}`);
    for (const unsaved of [false, true]) {
      disk = files(at("sub/a.md"), at("top.md"));
      await mount([outer, inner], [{ path: "a.md", root: inner }, { path: "top.md", root: outer }]);
      if (unsaved) await type("mine");
      fireEvent.mouseDown(paneAt(1));
      await settle();
      if (!rows().includes(`${outer}: sub/a.md`)) await expand(outer, "sub");
      const row = all(".tree-item").find((each) => nameOf(each) === `${outer}: sub/a.md`)!;
      fireEvent.contextMenu(row);
      await settle(50);
      fireEvent.click(all('[role="menuitem"]').find((el) => el.textContent!.includes("Trash"))!);
      await settle(50);
      fireEvent.click(all('[role="alertdialog"] button, [role="dialog"] button').find((el) => el.textContent!.includes("Trash"))!);
      await settle(400);
      expect(disk.has(at("sub/a.md"))).toBe(false);
      expect([tabsOf(0), tabsOf(1)], `unsaved: ${unsaved}`).toEqual([unsaved ? ["a.md"] : [], ["top.md"]]);
      if (unsaved) expect(editorText()).toBe("mine");
      unmount!();
      localStorage.clear();
      localStorage.setItem("markdraw-file-tree-show-hidden", "false");
    }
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

  it.each([
    ["capitals", ".hidden.md", ".Hidden.md"],
    ["an accent in two parts", ".caf\u00e9.md", ".cafe\u0301.md"],
  ])("the button follows a file that the disk writes with %s", async (_, name, written) => {
    await start();
    disk.set(`${ONE}/${name}`, "text");
    await tell(`${ONE}/${name}`);
    await toggleHidden();
    await open(ONE, name);
    await open(ONE, "c.md");
    await toggleHidden();
    expect(isActive("Go back")).toBe(true);
    disk.delete(`${ONE}/${name}`);
    await tell(`${ONE}/${written}`);
    expect(isActive("Go back")).toBe(false);
  }, TIMEOUT);

  it("the button follows a file that the tree does not list: deleted, and made again", async () => {
    await start();
    await toggleHidden();
    await open(ONE, ".hidden.md");
    await open(ONE, "c.md");
    await toggleHidden();
    expect(isActive("Go back")).toBe(true);
    disk.delete(`${ONE}/.hidden.md`);
    await tell(`${ONE}/.hidden.md`);
    expect(isActive("Go back")).toBe(false);
    disk.set(`${ONE}/.hidden.md`, "again");
    await tell(`${ONE}/.hidden.md`);
    expect(isActive("Go back")).toBe(true);
  }, TIMEOUT);

  it("a change asks the disk only about the files that it names, or all in the folder that it names", async () => {
    links = { "/link": ONE };
    disk = files(`${ONE}/.one.md`, `${ONE}/sub/.two.md`, `${ONE}/a.md`);
    await mount([ONE, "/link"]);
    await toggleHidden();
    await expand(ONE, "sub");
    await open(ONE, ".one.md");
    await open(ONE, "sub/.two.md");
    await open("/link", ".one.md");
    await open(ONE, "a.md");
    await toggleHidden();
    await type("typed");
    asked = [];
    const askedBy = async (...paths: string[]) => {
      asked = [];
      await tell(...paths);
      return asked.toSorted();
    };
    await settle(3_000);
    expect(disk.get(`${ONE}/a.md`)).toBe("typed");
    // The autosave of a file that the tree lists.
    expect(await askedBy(`${ONE}/a.md`)).toEqual([]);
    // By any of its names.
    const one = ["/link/.one.md", `${ONE}/.one.md`];
    expect(await askedBy(`${ONE}/.one.md`)).toEqual(one);
    expect(await askedBy("/link/.one.md")).toEqual(one);
    expect(await askedBy(`${ONE}/sub/.two.md`)).toEqual([`${ONE}/sub/.two.md`]);
    expect(await askedBy(`${ONE}/sub`)).toEqual([`${ONE}/sub/.two.md`]);
    expect(await askedBy(ONE)).toEqual([...one, `${ONE}/sub/.two.md`]);
  }, TIMEOUT);

  it("a file opened by a link, that no tree lists, is looked for when it enters the history", async () => {
    disk = files(`${ONE}/.hidden.md`, `${ONE}/c.md`);
    disk.set(`${ONE}/a.md`, '<a href=".hidden.md">hidden</a>');
    await mount([ONE], [{ path: "a.md", root: ONE }]);
    // The click on the link asks first: only what comes after the file is on the
    // screen is of the history.
    let reads = 0;
    hold = (path) => { if (path === `${ONE}/.hidden.md`) reads += 1; return undefined; };
    const link = all(".content a", paneAt(0))[0]!;
    fireEvent.mouseDown(link);
    fireEvent.click(link);
    await settle(400);
    expect(textOf()).toBe(`text of ${ONE}/.hidden.md`);
    expect([reads, asked.at(-1)]).toEqual([1, `${ONE}/.hidden.md`]);
  }, TIMEOUT);

  it.each([2, 10, 50])("with %i folders and 20 files that are gone, the disk is asked only about what is new", async (count) => {
    const gone = Array.from({ length: 20 }, (_, i) => `gone-${i}.md`);
    const others = Array.from({ length: count - 1 }, (_, i) => `/work/other-${i}`);
    disk = files(...[...gone, "a.md", "b.md"].map((path) => `${ONE}/${path}`), ...others.map((folder) => `${folder}/x.md`));
    await mount([ONE, ...others]);
    // Where each folder really is.
    expect(askedAtStart).toBe(count);
    for (const path of [...gone, "a.md"]) await open(ONE, path);
    for (const path of gone) disk.delete(`${ONE}/${path}`);
    asked = [];
    await tell(...gone.map((path) => `${ONE}/${path}`));
    const counts = [asked.length];
    const during = async (action: () => Promise<void>) => {
      asked = [];
      await action();
      counts.push(asked.length);
    };
    await during(async () => { disk.set(`${others[0]}/new.md`, "new"); await tell(`${others[0]}/new.md`); });
    await during(() => open(ONE, "b.md"));
    await during(async () => { disk.set(`${ONE}/new.md`, "new"); await tell(`${ONE}/new.md`); });
    // Told gone, a new file in another folder, one click, a new file in this folder.
    expect(counts).toEqual([20, 0, 0, 0]);
    expect(isActive("Go back")).toBe(true);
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

  it("a folder that closes with its document on the screen takes nothing away from what was ahead", async () => {
    await start();
    for (const [root, path] of [[ONE, "c.md"], [ONE, "a.md"], [TWO, "b.md"]] as const) {
      await open(root, path);
      await fix(path);
    }
    await click(tabNamed("c.md"));
    await back();
    expect(shown()).toEqual(on("b.md", TWO));
    const root = all(".workspace-root-block").find((block) => block.querySelector(".workspace-root-name")!.textContent === "two")!;
    await click(root.querySelector<HTMLElement>(".workspace-root-btn")!);
    await click(all('[role="menuitem"]').find((el) => el.textContent!.includes("Close"))!);
    // The app shows the tab beside it, which the person did not choose.
    expect(shown()).toEqual(on("a.md"));
    await forward();
    expect(shown()).toEqual(on("c.md"));
  }, TIMEOUT);

  it("the file of the session is gone when the app starts: there is nowhere to go back to", async () => {
    disk = files(`${ONE}/b.md`);
    const tab = (path: string) => ({ id: `${ONE}::${path}`, filePath: path, rootId: ONE, fileName: path, isPinned: true, editorMode: "preview" as const });
    await mount([ONE], [], { tabs: [tab("gone.md"), tab("b.md")], activeTabId: `${ONE}::gone.md` });
    await settle(1_000);
    expect([tabsOf(), isActive("Go back")]).toEqual([["b.md"], false]);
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

    it("so does the tab that the person goes to", async () => {
      await start("a.md");
      await fix("a.md");
      await toggleHidden();
      await open(ONE, ".hidden.md");
      await open(ONE, "c.md");
      await toggleHidden();
      const answer = Promise.withResolvers<void>();
      hold = (path) => (path.endsWith(".hidden.md") ? answer.promise : undefined);
      await back();
      await click(tabNamed("a.md"));
      answer.resolve();
      await settle(400);
      expect(shown()).toEqual(on("a.md"));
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

  it("one history for both panes: each document comes back in its own, and the other pane keeps what it shows", async () => {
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
    expect([textOf(0), textOf(1)]).toEqual([`text of ${ONE}/b.md`, `text of ${ONE}/a.md`]);
    expect(document.querySelector(".pane-view-active")!.getAttribute("data-pane-index")).toBe("0");
  }, TIMEOUT);
});
