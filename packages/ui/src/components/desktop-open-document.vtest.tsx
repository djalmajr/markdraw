// MRK-181 — with two folders open, the tree and the chat follow the document on
// the screen, in its own folder, and not the folder selected in the tree.
// MRK-210 — Ctrl+1 and Ctrl+2 take the keyboard to the document of the pane.
//
// The real `App`, mounted: only the system (the disk, the dialogs, the window)
// is simulated. happy-dom has no layout: what a scroll moves and the ring of the
// focus are seen only in the app (tests/e2e/tauri/document-keeps-its-folder.e2e.ts
// and split-typing-after-focus-shortcut.e2e.ts).
import { createComponent, flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { EditorView } from "@codemirror/view";
import { setOpenRoots, setTabSession } from "@markdraw/core/tabs.ts";
import type { FSEntry } from "@markdraw/core/types.ts";
import { switchLocale } from "@markdraw/i18n/solid";

const A = "/work/one";
const B = "/work/two";
const C = "/work/three";
/** The first import transforms the whole app. */
const TIMEOUT = 60_000;

// happy-dom dispatches `selectionchange` inside the update of a focused editor;
// a real browser queues it. Same guard as lib/dnd-html5-drop.vtest.ts.
document.addEventListener("selectionchange", (event) => event.stopImmediatePropagation(), true);

let disk: Map<string, string>;
let holds: Map<string, Promise<void>>;
let pickedFolder: string | null;
let scrolled: string[];
/** What a document shows in the preview. */
let html: string;
/** The version that the check for updates finds. */
let update: string | null;
let unmount: (() => void) | undefined;

function readDir(root: string, parent = ""): FSEntry[] {
  const start = `${root}/${parent}`;
  const names = [...disk.keys()].filter((path) => path.startsWith(start)).map((path) => path.slice(start.length));
  const folders = new Set(names.filter((name) => name.includes("/")).map((name) => name.split("/")[0]!));
  return [
    ...[...folders].map((name): FSEntry => ({ kind: "directory", name, path: parent + name, children: readDir(root, `${parent}${name}/`) })),
    ...names.filter((name) => !name.includes("/")).map((name): FSEntry => ({ kind: "file", name, path: parent + name })),
  ];
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  switchLocale("en");
  pickedFolder = null;
  scrolled = [];
  html = "<p>content</p>";
  update = null;
  holds = new Map();
  disk = new Map([
    [`${A}/README.md`, "readme of one"], [`${A}/docs/page.md`, "page of one"], [`${A}/other.md`, "other of one"],
    [`${A}/data.txt`, "data of one"], [`${A}/photo.png`, ""], [`${A}/paper.pdf`, ""], [`${A}/page.html`, "<p>page</p>"],
    [`${A}/sketch.excalidraw`, '{"type":"excalidraw","elements":[]}'],
    [`${B}/README.md`, "readme of two"], [`${B}/docs/page.md`, "page of two"],
  ]);
  const callbacks: unknown[] = [];
  const invoke = async (command: string, args: Record<string, string>) => {
    switch (command) {
      case "read_dir": return readDir(args.path!);
      // The only link of these documents to a folder.
      case "reply_link_destination":
        return { path: `${A}/docs`, folder: true, exists: true, looked: true, inside: true, spelled: "docs", place: { root: 0, path: "docs" } };
      case "read_file":
        await holds.get(args.path!);
        if (!disk.has(args.path!)) throw "No such file or directory (os error 2)";
        return disk.get(args.path!);
      case "write_file": disk.set(args.path!, args.content!); return;
      case "open_directory_dialog": return pickedFolder;
      case "get_startup_args":
      case "ai_mcp_list_servers":
      case "mcp_discover":
      case "skills_discover": return [];
      case "plugin:app|version": return "1.0.0";
      case "plugin:updater|check": return update && { rid: 1, currentVersion: "1.0.0", version: update, rawJson: {} };
      case "plugin:event|listen": return 1;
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
    postMessage({ id }: { id: number }) {
      queueMicrotask(() => this.onmessage?.({ data: { id, html, error: null } }));
    }
    terminate() {}
    addEventListener() {}
    removeEventListener() {}
  });
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains("tree-item")) scrolled.push(label(this));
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

type Mode = "edit" | "split" | "preview";
interface Shown { path: string; root?: string; mode?: Mode }

/** The app as it comes back with these folders, and a tab in each pane. */
async function mount(roots: string[], panes: (Shown | null)[], active = 0) {
  localStorage.setItem("markdraw-pane-layout", JSON.stringify({ paneCount: panes.length, activePaneIndex: active }));
  setOpenRoots(roots.map((path) => ({ id: path, path })));
  panes.forEach((shown, pane) => {
    if (!shown) return;
    const { path, root = A } = shown;
    const id = `${root}::${path}`;
    setTabSession(
      { tabs: [{ id, filePath: path, rootId: root, fileName: path.split("/").pop()!, isPinned: true, editorMode: "preview" }], activeTabId: id },
      `markdraw-tab-session-pane-${pane}`,
    );
  });
  const { App } = await import("../../../../apps/desktop/src/app.tsx");
  unmount = render(() => createComponent(App, {})).unmount;
  await settle(400);
  // A restored tab starts in Preview.
  for (const [pane, shown] of panes.entries()) {
    if (!shown?.mode || shown.mode === "preview") continue;
    await press(paneAt(pane));
    await click(all(".toolbar [role='tab']").find((el) => el.textContent!.trim() === (shown.mode === "edit" ? "Edit" : "Edit & Preview"))!);
  }
  await press(paneAt(active));
}

/** A press activates the pane. */
async function press(pane: HTMLElement) {
  fireEvent.mouseDown(pane);
  await settle();
}
const label = (el: HTMLElement) => `${el.dataset.rootId}/${el.dataset.path}`;
const all = (selector: string, root: ParentNode = document) => Array.from(root.querySelectorAll<HTMLElement>(selector));
const marked = () => all(".tree-item.selected").map(label);
const row = (path: string) => {
  const found = all(".tree-item").filter((el) => label(el) === path);
  expect(found, `one row ${path}`).toHaveLength(1);
  return found[0]!;
};
const paneAt = (pane: number) => document.querySelector<HTMLElement>(`[data-pane-index="${pane}"]`)!;
const activePane = () => document.querySelector<HTMLElement>(".pane-view-active")?.dataset.paneIndex;
const editorOf = (pane: number) => EditorView.findFromDOM(paneAt(pane).querySelector<HTMLElement>(".cm-editor")!)!;

async function click(el: HTMLElement) {
  fireEvent.pointerDown(el, { button: 0, pointerType: "mouse" });
  fireEvent.pointerUp(el, { button: 0, pointerType: "mouse" });
  fireEvent.click(el);
  await settle(400);
}
/** A key pressed where the focus is. */
async function ctrl(key: string, shiftKey = false) {
  fireEvent.keyDown(document.activeElement ?? document.body, { key, ctrlKey: true, shiftKey });
  await settle();
}
/** Opens a file by its name, away from the tree. */
async function runCommandForFile(name: string) {
  await ctrl("p");
  await settle(50);
  fireEvent.mouseDown(all('[role="option"]').find((el) => el.textContent?.includes(name))!, { button: 0 });
  await settle(400);
}
async function runCommand(title: string) {
  await ctrl("p", true);
  const option = all('[role="option"]').find((el) => el.textContent?.includes(title));
  expect(option, `the palette lists "${title}"`).toBeDefined();
  fireEvent.mouseDown(option!, { button: 0 });
  await settle(50);
}
/** Where the name field of a new entry is: its workspace, and the folder in it. */
const place = () => {
  const field = document.querySelector<HTMLElement>(".tree-create-input");
  if (!field) return null;
  return [
    field.closest(".workspace-root-block")!.querySelector(".workspace-root-name")!.textContent,
    field.closest(".tree-item-wrapper")?.querySelector<HTMLElement>(".tree-item")?.dataset.path ?? "",
  ];
};
const workspace = (name: string) =>
  all(".workspace-root-block").find((block) => block.querySelector(".workspace-root-name")!.textContent === name)!;
/** A command of the menu that the button of a workspace opens. */
async function runInWorkspace(name: string, title: string) {
  await click(workspace(name).querySelector<HTMLElement>(".workspace-root-btn")!);
  await click(all('[role="menuitem"]').find((el) => el.textContent!.includes(title))!);
}
async function openFolder(path: string) {
  pickedFolder = path;
  await runCommand("Open Folder");
  await settle(400);
}
/** Types where the focus is, as the keyboard does. */
async function type(text: string) {
  const view = EditorView.findFromDOM(document.activeElement as HTMLElement);
  expect(view, "the focus is in an editor").not.toBeNull();
  expect(document.activeElement!.closest('[hidden], [inert], [style*="display: none"]'), "the editor is on the screen").toBeNull();
  view!.dispatch({ changes: { from: view!.state.doc.length, insert: text } });
  await settle(3_000);
}

describe("the keys of a French keyboard (MRK-430)", () => {
  const tabs = () => all("[data-tab-id]").length;
  const pressed = async (key: string, code: string) => {
    fireEvent.keyDown(document.activeElement!, { key, code, ctrlKey: true });
    await settle(400);
  };

  it("Ctrl+Z undoes and keeps the tab, and Ctrl+W closes it", async () => {
    await mount([A], [{ path: "README.md", mode: "edit" }, { path: "other.md", mode: "edit" }]);
    const view = EditorView.findFromDOM(paneAt(0).querySelector<HTMLElement>(".cm-editor")!)!;
    const before = view.state.doc.toString();
    view.focus();
    view.dispatch({ changes: { from: 0, insert: "new " }, userEvent: "input.type" });
    await pressed("z", "KeyW");
    expect([tabs(), view.state.doc.toString()]).toEqual([2, before]);
    await pressed("w", "KeyZ");
    expect(tabs()).toBe(1);
  }, TIMEOUT);
});

describe("closing the workspaces (MRK-132)", () => {
  const names = () => all(".workspace-root-name").map((el) => el.textContent);
  const question = () => document.querySelector<HTMLElement>('[role="alertdialog"]');
  const answer = async (label: string) => {
    await click(all("button", question()!).find((el) => el.textContent!.trim() === label)!);
    await settle(400);
  };
  /** The commands of the palette that close a workspace, without the name of their
   *  group, and the palette closed again. */
  async function closing() {
    await ctrl("p", true);
    const found = all('[role="option"]').map((el) => el.textContent!.replace(/Workspace$/, "")).filter((text) => /^Close.*Workspace/.test(text));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await settle(400);
    return found;
  }

  it("the palette closes one of them by its name, or by its path when another has the same name", async () => {
    await mount([A, B], [{ path: "README.md" }]);
    expect(await closing()).toEqual(["Close All Workspaces", "Close Workspace: one", "Close Workspace: two"]);
    await runCommand("Close Workspace: two");
    await settle(400);
    expect([names(), question()]).toEqual([["one"], null]);
    await openFolder("/other/one");
    expect(await closing()).toEqual(["Close All Workspaces", "Close Workspace: /other/one", "Close Workspace: /work/one"]);
    await runCommand("Close Workspace: /work/one");
    await settle(400);
    expect(all(".workspace-root-block").map((el) => el.querySelector<HTMLElement>("[data-root-id]")!.dataset.rootId)).toEqual(["/other/one"]);
  }, TIMEOUT);

  const ALL: [string, () => Promise<void>][] = [
    ["the palette", () => runCommand("Close All Workspaces")],
    ["the menu of a workspace", () => runInWorkspace("two", "Close All Workspaces")],
  ];
  it.each(ALL)("all of them from %s, after a question that says how many", async (_, ask) => {
    await mount([A, B], [{ path: "README.md" }]);
    await ask();
    expect(question()!.textContent).toContain("2 workspaces will be closed");
    await answer("Cancel");
    expect([names(), question()]).toEqual([["one", "two"], null]);
    await ask();
    await answer("Close All");
    expect(names()).toEqual([]);
    expect(await closing()).toEqual([]);
  }, TIMEOUT);

  it("the keyboard goes to the tree when the button that had it is gone with its workspace", async () => {
    await mount([A, B], [{ path: "README.md" }]);
    workspace("two").querySelector<HTMLElement>(".workspace-root-btn")!.focus();
    await runCommand("Close Workspace: two");
    await settle(400);
    expect(names()).toEqual(["one"]);
    expect(document.activeElement).toBe(document.querySelector("nav.file-tree"));
  }, TIMEOUT);

  it.each(ALL)("with all of them closed from %s, it goes to the first recent one, and not to the button that clears the list", async (_, ask) => {
    await mount([A, B], [{ path: "README.md" }]);
    workspace("two").querySelector<HTMLElement>(".workspace-root-btn")!.focus();
    await ask();
    await answer("Close All");
    expect(names()).toEqual([]);
    expect(document.activeElement!.className).toBe("recent-item-main");
  }, TIMEOUT);

  it("and stays in the document when it was there", async () => {
    await mount([A, B], [{ path: "README.md", mode: "edit" }]);
    const editor = paneAt(0).querySelector<HTMLElement>(".cm-content")!;
    editor.focus();
    await runCommand("Close Workspace: two");
    await settle(400);
    expect([names(), document.activeElement === editor]).toEqual([["one"], true]);
  }, TIMEOUT);

  it("with one open, its menu closes only it", async () => {
    await mount([A], [{ path: "README.md" }]);
    await click(workspace("one").querySelector<HTMLElement>(".workspace-root-btn")!);
    expect(all('[role="menuitem"]').map((el) => el.textContent!.trim()).filter((text) => text.startsWith("Close"))).toEqual(["Close Workspace"]);
  }, TIMEOUT);
});

describe("the row of the open document (MRK-181)", () => {
  it.each([
    { what: "the folder of the document first", first: A, second: B, open: "README.md" },
    { what: "the folders in the other order", first: B, second: A, open: "README.md" },
    { what: "a file inside a folder", first: A, second: B, open: "docs/page.md" },
  ])("stays when a second folder with the same file opens: $what", async ({ first, second, open }) => {
    await mount([first], [{ path: open, root: first }]);
    expect(marked()).toEqual([`${first}/${open}`]);
    scrolled = [];
    await openFolder(second);
    expect(all(".workspace-root-name")).toHaveLength(2);
    expect(marked()).toEqual([`${first}/${open}`]);
    expect(scrolled).toEqual([]);
    // The folder of the same name in the second one was not opened by the app.
    if (open.includes("/")) expect(row(`${second}/docs`).dataset.expanded).toBe("false");
  }, TIMEOUT);

  it("stays when the second folder does not have the file", async () => {
    await mount([A], [{ path: "other.md" }]);
    await openFolder(B);
    expect(marked()).toEqual([`${A}/other.md`]);
  }, TIMEOUT);

  it("is the one of its own folder when a folder inside it is open too", async () => {
    await mount([A], [{ path: "docs/page.md" }]);
    await openFolder(`${A}/docs`);
    expect(marked()).toEqual([`${A}/docs/page.md`]);
    expect(all(".tree-item.selected")[0]!.dataset.rootId).toBe(A);
    await click(all(".tree-item").find((el) => el.dataset.rootId === `${A}/docs` && el.dataset.path === "page.md")!);
    expect(all(".tree-item.selected").map((el) => el.dataset.rootId)).toEqual([`${A}/docs`]);
  }, TIMEOUT);

  it("follows the pane in use, also after another folder was selected", async () => {
    await mount([A, B], [{ path: "README.md" }, { path: "README.md", root: B }]);
    expect(marked()).toEqual([`${A}/README.md`]);
    scrolled = [];
    await ctrl("2");
    expect(marked()).toEqual([`${B}/README.md`]);
    expect(scrolled).toEqual([`${B}/README.md`]);
    await ctrl("1");
    expect(marked()).toEqual([`${A}/README.md`]);
  }, TIMEOUT);

  it("is none for a draft, also beside a folder", async () => {
    await mount([A, B], [{ path: "README.md" }]);
    await runCommand("New Scratch: Markdown");
    expect(marked()).toEqual([]);
    await openFolder(B);
    expect(marked()).toEqual([]);
  }, TIMEOUT);

  it("does not move back to the document while the person types in it", async () => {
    await mount([A, B], [{ path: "README.md" }]);
    // A tab that the first key fixes: the list of tabs changes with it.
    await click(row(`${A}/other.md`));
    await click(all(".toolbar [role='tab']").find((el) => el.textContent!.trim() === "Edit")!);
    expect(all(".tab-bar-item")).toHaveLength(2);
    await click(row(`${B}/docs`));
    expect(marked()).toEqual([`${B}/docs`]);
    editorOf(0).focus();
    await type(" typed");
    expect(disk.get(`${A}/other.md`)).toBe("other of one typed");
    expect(marked()).toEqual([`${B}/docs`]);
  }, TIMEOUT);

  it("a new file still goes to the folder just opened, and to the row that the person chose", async () => {
    await mount([A], [{ path: "docs/page.md" }]);
    await openFolder(B);
    await ctrl("n");
    expect(place()).toEqual(["two", ""]);
    fireEvent.keyDown(document.querySelector(".tree-create-input")!, { key: "Escape" });
    await settle();
    await click(row(`${A}/docs`));
    await ctrl("n");
    expect(place()).toEqual(["one", "docs"]);
  }, TIMEOUT);
});

describe("New File after another folder opens (MRK-181)", () => {
  const nav = () => document.querySelector<HTMLElement>("nav.file-tree")!;
  const BEFORE: [string, () => Promise<void>][] = [
    ["nothing", async () => {}],
    ["a click on a folder", () => click(row(`${A}/docs`))],
    ["a click on the open file", () => click(row(`${A}/README.md`))],
    ["a click on another file", () => click(row(`${A}/other.md`))],
    ["an arrow key", async () => {
      nav().focus();
      fireEvent.keyDown(nav(), { key: "ArrowDown" });
      await settle();
    }],
    ["a click on the header", () => click(workspace("one").querySelector<HTMLElement>(".workspace-root-header")!)],
  ];
  const WAYS: [string, () => Promise<void>][] = [
    ["Ctrl+N", () => ctrl("n")],
    ["Ctrl+Shift+N", () => ctrl("N", true)],
    ["the palette", () => runCommand("New File")],
    ["the button of the tree", () => runInWorkspace("two", "New File")],
  ];

  it.each(BEFORE.flatMap(([what, before]) => WAYS.map(([way, create]) => ({ what, before, way, create }))))(
    "goes to the top of that folder, by $way, after $what",
    async ({ before, create }) => {
      await mount([A], [{ path: "README.md" }]);
      await before();
      await openFolder(B);
      await create();
      expect(place()).toEqual(["two", ""]);
    }, TIMEOUT);

  it.each(BEFORE)("goes to a folder without files too, and to the third one, after %s", async (_what, before) => {
    for (const path of [...disk.keys()]) if (path.startsWith(`${B}/`)) disk.delete(path);
    await mount([A], [{ path: "README.md" }]);
    await before();
    await openFolder(B);
    await ctrl("n");
    expect(place()).toEqual(["two", ""]);
    fireEvent.keyDown(document.querySelector(".tree-create-input")!, { key: "Escape" });
    await settle();
    await openFolder(C);
    await ctrl("n");
    expect(place()).toEqual(["three", ""]);
  }, TIMEOUT);

  it.each([
    ["another one", B, ["two", ""]],
    ["the one of the document", A, ["one", ""]],
  ])("goes to the top of a folder that was open already: %s", async (_what, folder, expected) => {
    await mount([A], [{ path: "docs/page.md" }]);
    await openFolder(B);
    await click(row(`${A}/docs`));
    await openFolder(folder);
    await ctrl("n");
    expect(place()).toEqual(expected);
  }, TIMEOUT);

  it.each([
    ["a click on a folder", () => click(row(`${A}/docs`)), ["one", "docs"]],
    ["a click on the open file", () => click(row(`${A}/docs/page.md`)), ["one", "docs"]],
    ["a click on a header", () => click(workspace("one").querySelector<HTMLElement>(".workspace-root-header")!), ["one", ""]],
    ["an arrow key", async () => {
      nav().focus();
      fireEvent.keyDown(nav(), { key: "ArrowUp" });
      await settle();
    }, ["one", "docs"]],
    ["another document", () => runCommandForFile("other.md"), ["one", ""]],
  ])("goes where the person chose after the folder opened: %s", async (_what, choose, expected) => {
    await mount([A], [{ path: "docs/page.md" }]);
    await openFolder(B);
    await choose();
    await ctrl("n");
    expect(place()).toEqual(expected);
  }, TIMEOUT);

  it("goes to that folder also after the sidebar was hidden and shown", async () => {
    await mount([A], [{ path: "docs/page.md" }]);
    await openFolder(B);
    await openFolder(A);
    await runCommand("Toggle Sidebar");
    expect(document.querySelector("nav.file-tree")).toBeNull();
    await runCommand("Toggle Sidebar");
    await ctrl("n");
    expect(place()).toEqual(["one", ""]);
  }, TIMEOUT);

  it("goes to that folder with two panes, from the one that opened it", async () => {
    await mount([A], [{ path: "README.md" }, { path: "docs/page.md" }], 1);
    await click(row(`${A}/docs`));
    await openFolder(B);
    await ctrl("n");
    expect(place()).toEqual(["two", ""]);
  }, TIMEOUT);

  it("goes to the folder that opens after the one of the chosen row closed", async () => {
    await mount([A, B], [{ path: "README.md" }]);
    await click(row(`${B}/docs`));
    await runInWorkspace("two", "Close Workspace");
    expect(all(".workspace-root-name").map((el) => el.textContent)).toEqual(["one"]);
    // The row of the document is the current one now, and nobody chose it.
    await openFolder(C);
    await ctrl("n");
    expect(place()).toEqual(["three", ""]);
  }, TIMEOUT);

  it("goes beside a recent file opened after it, also when that file is the one on the screen", async () => {
    await mount([A], [{ path: "other.md" }]);
    await runCommandForFile("page.md");
    await openFolder(B);
    await click(document.querySelector<HTMLElement>('.toolbar [aria-label="Menu"]')!);
    await click(all('[role="menuitem"]').find((el) => el.textContent!.includes("Open Recent"))!);
    await click(all('[role="menuitem"]').find((el) => el.textContent!.trim() === "page.md")!);
    await ctrl("n");
    expect(place()).toEqual(["one", "docs"]);
  }, TIMEOUT);

  it("goes to the folder that opened before the one of the chosen row closed", async () => {
    await mount([A, B], [{ path: "docs/page.md" }]);
    await click(row(`${B}/docs`));
    await openFolder(C);
    await runInWorkspace("two", "Close Workspace");
    expect(marked()).toEqual([`${A}/docs/page.md`]);
    await ctrl("n");
    expect(place()).toEqual(["three", ""]);
  }, TIMEOUT);

  it("goes to that folder also after a visit to the other pane", async () => {
    await mount([A], [{ path: "docs/page.md" }, { path: "README.md" }]);
    await openFolder(B);
    await ctrl("2");
    await ctrl("1");
    await ctrl("n");
    expect(place()).toEqual(["two", ""]);
  }, TIMEOUT);

  it("goes beside the document when the app starts with its folder, which the person did not open", async () => {
    await mount([A, B], [{ path: "docs/page.md" }]);
    await ctrl("n");
    expect(place()).toEqual(["one", "docs"]);
  }, TIMEOUT);

  it("goes beside a document that opened while the sidebar was hidden", async () => {
    await mount([A], [{ path: "other.md" }]);
    await openFolder(B);
    await openFolder(A);
    await runCommand("Toggle Sidebar");
    await runCommandForFile("page.md");
    await runCommand("Toggle Sidebar");
    await ctrl("n");
    expect(place()).toEqual(["one", "docs"]);
  }, TIMEOUT);

  it("goes on from the document when the folder just opened closes", async () => {
    await mount([A], [{ path: "docs/page.md" }]);
    await openFolder(B);
    await runInWorkspace("two", "Close Workspace");
    await ctrl("n");
    expect(place()).toEqual(["one", "docs"]);
  }, TIMEOUT);
});

describe("New File after the person went back to the document (MRK-181)", () => {
  const PAGE: Shown = { path: "docs/page.md" };
  const tab = () => (document.querySelector(".pane-view-active") ?? document).querySelector<HTMLElement>(".tab-bar-item-active")!;
  const header = () => click(workspace("one").querySelector<HTMLElement>(".workspace-root-header")!);
  const BACK: { what: string; panes?: Shown[]; back: () => Promise<void> }[] = [
    { what: "a click on its tab", back: () => click(tab()) },
    { what: "a click on its tab, with two panes", panes: [PAGE, { path: "README.md" }], back: () => click(tab()) },
    { what: "Quick Open", back: () => runCommandForFile("page.md") },
    { what: "another file and back, with the sidebar hidden", back: async () => {
      await runCommand("Toggle Sidebar");
      expect(document.querySelector("nav.file-tree")).toBeNull();
      await runCommandForFile("other.md");
      await runCommandForFile("page.md");
      await runCommand("Toggle Sidebar");
    } },
    { what: "its tab, with the sidebar hidden", back: async () => {
      await runCommand("Toggle Sidebar");
      await click(tab());
      await runCommand("Toggle Sidebar");
    } },
    { what: "Ctrl+2 to a pane with the same document", panes: [PAGE, PAGE], back: () => ctrl("2") },
    { what: "another file and back", back: async () => {
      await runCommandForFile("other.md");
      await runCommandForFile("page.md");
    } },
  ];

  it.each(BACK)("goes beside it: $what", async ({ panes = [PAGE], back }) => {
    await mount([A], panes);
    await openFolder(B);
    await back();
    expect(marked()).toEqual([`${A}/docs/page.md`]);
    await ctrl("n");
    expect(place()).toEqual(["one", "docs"]);
  }, TIMEOUT);

  it.each(BACK)("goes beside it, and not to the row chosen before the folder opened, for a folder too: $what", async ({ panes = [PAGE], back }) => {
    await mount([A], panes);
    await header();
    await openFolder(B);
    await back();
    await ctrl("N", true);
    expect(place()).toEqual(["one", "docs"]);
  }, TIMEOUT);

  it("still goes to the folder just opened when the person only writes in the document", async () => {
    await mount([A], [{ ...PAGE, mode: "edit" }]);
    await openFolder(B);
    await press(paneAt(0));
    editorOf(0).focus();
    await type(" typed");
    expect(disk.get(`${A}/docs/page.md`)).toBe("page of one typed");
    await ctrl("n");
    expect(place()).toEqual(["two", ""]);
  }, TIMEOUT);

  it("goes to the folder that opens after that", async () => {
    await mount([A], [PAGE]);
    await openFolder(B);
    await click(tab());
    await openFolder(C);
    await ctrl("n");
    expect(place()).toEqual(["three", ""]);
  }, TIMEOUT);

  it("stays at the row chosen before, when the folder just opened only closes", async () => {
    await mount([A], [PAGE]);
    await header();
    await openFolder(B);
    await runInWorkspace("two", "Close Workspace");
    await ctrl("n");
    expect(place()).toEqual(["one", ""]);
  }, TIMEOUT);

  it("goes to the folder just opened when the person goes back to a draft, which has no folder", async () => {
    await mount([A], [PAGE]);
    await runCommand("New Scratch: Markdown");
    await openFolder(B);
    await click(tab());
    await ctrl("n");
    expect(place()).toEqual(["two", ""]);
  }, TIMEOUT);

  it.each([
    ["nothing", async () => {}],
    ["a click on the row of the document", () => click(row(`${A}/README.md`))],
  ])("goes to the folder that a link of the document leads to, after %s", async (_what, before) => {
    html = '<p><a href="docs">folder</a></p>';
    await mount([A], [{ path: "README.md" }]);
    await before();
    await click(document.querySelector<HTMLElement>(".doc-body a")!);
    expect(all(".workspace-root-name").map((el) => el.textContent)).toEqual(["one"]);
    await ctrl("n");
    expect(place()).toEqual(["one", "docs"]);
  }, TIMEOUT);
});

describe("the chip of the open document in the chat (MRK-181)", () => {
  const chip = () => all(".ai-context-chip-active").map((el) => el.textContent!.trim());

  // Another document is on the screen then, with a chip of its own (MRK-66).
  it("the file with the same path in the other folder brings its own chip", async () => {
    await mount([A, B], [{ path: "README.md" }]);
    await ctrl("l");
    expect(chip()).toEqual(["README.md"]);
    await click(document.querySelector<HTMLElement>(".ai-context-chip-active .ai-context-chip-x")!);
    expect(chip()).toEqual([]);
    await click(row(`${B}/README.md`));
    expect(marked()).toEqual([`${B}/README.md`]);
    expect(chip()).toEqual(["README.md"]);
  }, TIMEOUT);

  it("comes back by a click on the open file, also after another folder opened", async () => {
    await mount([A], [{ path: "README.md" }]);
    await ctrl("l");
    await click(document.querySelector<HTMLElement>(".ai-context-chip-active .ai-context-chip-x")!);
    await openFolder(B);
    expect(chip()).toEqual([]);
    await click(row(`${A}/README.md`));
    expect(chip()).toEqual(["README.md"]);
  }, TIMEOUT);
});

describe("Ctrl+1 and Ctrl+2 (MRK-210)", () => {
  const README: Shown = { path: "README.md", mode: "edit" };
  const OTHER: Shown = { path: "other.md", mode: "edit" };
  const inPane = () => document.activeElement?.closest<HTMLElement>("[data-pane-index]")?.dataset.paneIndex;

  it.each(["edit", "split"] as const)("take the keyboard to the editor of the pane, in %s", async (mode) => {
    await mount([A, B], [{ ...README, mode }, { ...README, root: B, mode }]);
    editorOf(0).focus();
    await ctrl("2");
    expect(activePane()).toBe("1");
    expect(editorOf(1).hasFocus).toBe(true);
    await type(" second");
    await ctrl("1");
    expect(activePane()).toBe("0");
    expect(editorOf(0).hasFocus).toBe(true);
    await type(" first");
    expect(disk.get(`${A}/README.md`)).toBe("readme of one first");
    expect(disk.get(`${B}/README.md`)).toBe("readme of two second");
  }, TIMEOUT);

  it("in Preview go to the document, never to the editor that is hidden behind it", async () => {
    await mount([A], [README, { path: "other.md", mode: "preview" }]);
    editorOf(0).focus();
    await ctrl("2");
    expect(paneAt(1).querySelector(".editor-panel")!.hasAttribute("hidden")).toBe(true);
    expect(document.activeElement).toBe(paneAt(1).querySelector(".content"));
    // The area says the name of the document on the screen.
    expect(document.activeElement!.getAttribute("role")).toBe("document");
    expect(document.activeElement!.getAttribute("aria-label")).toBe("other.md");
  }, TIMEOUT);

  it.each([
    ["an empty pane", null], ["an image", "photo.png"], ["a PDF", "paper.pdf"],
    ["a drawing", "sketch.excalidraw"], ["a page", "page.html"],
  ])("%s gets the focus on the pane, without an error", async (_what, path) => {
    await mount([A], [README, path ? { path, mode: "preview" } : null]);
    editorOf(0).focus();
    const errors = vi.spyOn(console, "error");
    await ctrl("2");
    expect([activePane(), inPane()]).toEqual(["1", "1"]);
    expect(document.activeElement!.matches(".content, .content-panels")).toBe(true);
    // The focus is on an area that says what it shows: the file, or that the pane is empty.
    expect(document.activeElement!.getAttribute("role")).toBe("document");
    expect(document.activeElement!.getAttribute("aria-label")).toBe(path ?? "Empty pane");
    expect(errors).not.toHaveBeenCalled();
    await ctrl("1");
    expect(editorOf(0).hasFocus).toBe(true);
  }, TIMEOUT);

  it("the document is announced once in a pane: the role is only on what takes the keyboard", async () => {
    await mount([A], [{ path: "photo.png" }, { path: "other.md", mode: "preview" }], 1);
    const image = paneAt(0);
    expect(image.querySelectorAll('[role="document"]')).toHaveLength(1);
    expect(image.querySelector(".content-panels")?.getAttribute("role")).toBe("document");
    expect(image.querySelector(".content-panels")?.getAttribute("aria-label")).toBe("photo.png");
    const preview = paneAt(1);
    expect(preview.querySelectorAll('[role="document"]')).toHaveLength(1);
    expect(preview.querySelector(".content")?.getAttribute("role")).toBe("document");
    expect(preview.querySelector(".content")?.getAttribute("aria-label")).toBe("other.md");
    expect(preview.querySelector(".content-panels")?.hasAttribute("role")).toBe(false);
  }, TIMEOUT);

  /** Pane 2 has a file whose text did not come yet. */
  async function mountReading(path: string) {
    const read = Promise.withResolvers<void>();
    holds.set(`${A}/${path}`, read.promise);
    await mount([A], [README, { path }]);
    editorOf(0).focus();
    await ctrl("2");
    expect([activePane(), inPane()]).toEqual(["1", "1"]);
    expect(paneAt(1).querySelector(".cm-content"), "no text yet").toBeNull();
    return () => { read.resolve(); return settle(400); };
  }

  // A file that has no preview is in Edit from the start.
  it("a pane that is still loading gives the keyboard to its editor when the text comes", async () => {
    const come = await mountReading("data.txt");
    await come();
    expect(editorOf(1).hasFocus).toBe(true);
    await type(" typed");
    expect(disk.get(`${A}/data.txt`)).toBe("data of one typed");
    expect(disk.get(`${A}/README.md`)).toBe("readme of one");
  }, TIMEOUT);

  it("a pane that is still loading, in Preview, keeps the keyboard on the document", async () => {
    const come = await mountReading("other.md");
    await come();
    expect(document.activeElement).toBe(paneAt(1).querySelector(".content"));
  }, TIMEOUT);

  it("the text that comes late does not take the keyboard from where the person went", async () => {
    const come = await mountReading("data.txt");
    const filter = document.querySelector<HTMLElement>(".file-tree-search")!;
    filter.focus();
    await come();
    expect(editorOf(1).state.doc.toString()).toBe("data of one");
    expect(document.activeElement).toBe(filter);
  }, TIMEOUT);

  it("nor from the other pane", async () => {
    const come = await mountReading("data.txt");
    await ctrl("1");
    await come();
    expect(editorOf(0).hasFocus).toBe(true);
  }, TIMEOUT);

  it("nor after a press on the empty part of the other pane", async () => {
    const come = await mountReading("data.txt");
    (document.activeElement as HTMLElement).blur();
    await press(paneAt(0));
    await come();
    expect(activePane()).toBe("0");
    expect(document.activeElement).toBe(document.body);
  }, TIMEOUT);

  it.each([
    ["the filter of the tree", ".file-tree-search"],
    ["the tree", "nav.file-tree"],
    ["the chat", ".ai-composer textarea, .ai-panel textarea, textarea"],
  ])("from %s, go to the editor", async (_what, selector) => {
    await mount([A], [README, OTHER]);
    if (selector.includes("textarea")) await ctrl("l");
    const from = document.querySelector<HTMLElement>(selector)!;
    from.focus();
    expect(document.activeElement).toBe(from);
    await ctrl("2");
    expect(editorOf(1).hasFocus).toBe(true);
  }, TIMEOUT);

  it("from the search of the other pane, go to the editor", async () => {
    await mount([A], [README, OTHER]);
    editorOf(0).focus();
    await ctrl("f");
    await settle(50);
    const search = paneAt(0).querySelector<HTMLElement>(".search-overlay input")!;
    search.focus();
    expect(document.activeElement).toBe(search);
    await ctrl("2");
    expect(editorOf(1).hasFocus).toBe(true);
  }, TIMEOUT);

  it("the commands of the palette do the same", async () => {
    await mount([A], [README, OTHER]);
    editorOf(0).focus();
    await runCommand("Focus Second Pane");
    expect(activePane()).toBe("1");
    expect(editorOf(1).hasFocus).toBe(true);
    await runCommand("Focus First Pane");
    expect(activePane()).toBe("0");
    expect(editorOf(0).hasFocus).toBe(true);
  }, TIMEOUT);

  it.each([
    { what: "a palette", open: () => ctrl("p", true), field: ".quick-open-backdrop input" },
    { what: "Find in Files", open: () => ctrl("F", true), field: ".quick-open-backdrop input" },
    { what: "Settings", open: () => ctrl(","), field: '[role="alertdialog"]' },
    { what: "About", open: () => runCommand("Help: About Markdraw"), field: '[role="alertdialog"]' },
  ])("$what that is open keeps the keyboard, and gives it to the pane when it closes", async ({ open, field }) => {
    await mount([A], [README, OTHER]);
    editorOf(0).focus();
    await open();
    await settle(50);
    const overlay = document.querySelector<HTMLElement>(field)!;
    if (!overlay.contains(document.activeElement)) overlay.focus();
    const before = document.activeElement;
    await ctrl("2");
    expect(document.activeElement).toBe(before);
    expect(activePane()).toBe("1");
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await settle(400);
    expect(document.querySelector(field)).toBeNull();
    expect(editorOf(1).hasFocus).toBe(true);
    // Only for that time: the next one goes back to where it was opened.
    editorOf(0).focus();
    await open();
    await settle(50);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await settle(400);
    expect(editorOf(0).hasFocus).toBe(true);
  }, TIMEOUT);

  /** Opens the viewer of `kind` from the preview of the active pane. */
  async function openViewer(kind: "image" | "diagram") {
    const article = document.querySelector<HTMLElement>(".pane-view-active .doc-body")!;
    if (kind === "image") {
      await click(article.querySelector<HTMLElement>("img")!);
      await click(document.querySelector<HTMLElement>('.img-size-btn[title^="Zoom"]')!);
    } else {
      const diagram = document.createElement("div");
      diagram.className = "mermaid";
      diagram.dataset.processed = "true";
      diagram.innerHTML = '<svg viewBox="0 0 10 10"><rect width="5" height="5"/></svg>';
      article.append(diagram);
      await click(diagram);
    }
    expect(viewer()!.contains(document.activeElement)).toBe(true);
  }
  const viewer = () => document.querySelector<HTMLElement>(".diagram-viewer-overlay");
  const CLOSES: [string, () => Promise<void>][] = [
    ["Esc", async () => { fireEvent.keyDown(document.activeElement!, { key: "Escape" }); await settle(400); }],
    ["its button", () => click(viewer()!.querySelector<HTMLElement>('[title$="(Esc)"]')!)],
    ["a click outside", () => click(viewer()!)],
  ];
  const VIEWERS = (["image", "diagram"] as const).flatMap((kind) => CLOSES.map(([how, close]) => ({ kind, how, close })));

  it.each(VIEWERS)("the $kind viewer keeps the keyboard, and $how gives it to the pane asked for", async ({ kind, close }) => {
    html = '<p><img src="photo.png"></p>';
    await mount([A], [README, { path: "other.md", mode: "preview" }], 1);
    await openViewer(kind);
    const before = document.activeElement;
    await ctrl("1");
    expect(activePane()).toBe("0");
    expect(viewer()).not.toBeNull();
    expect(document.activeElement).toBe(before);
    await close();
    expect(viewer()).toBeNull();
    expect(editorOf(0).hasFocus).toBe(true);
    await type(" typed");
    expect(disk.get(`${A}/README.md`)).toBe("readme of one typed");
    expect(document.body.style.overflow).toBe("");
  }, TIMEOUT);

  it.each(VIEWERS)("the $kind viewer gives the keyboard back to the chat, by $how, when no pane was asked for", async ({ kind, close }) => {
    html = '<p><img src="photo.png"></p>';
    await mount([A], [README, { path: "other.md", mode: "preview" }], 1);
    await ctrl("l");
    const chat = document.querySelector<HTMLElement>(".ai-panel textarea, textarea")!;
    chat.focus();
    if (kind === "image") {
      await click(document.querySelector<HTMLElement>(".pane-view-active .doc-body img")!);
      expect(document.activeElement).toBe(chat);
      await click(document.querySelector<HTMLElement>('.img-size-btn[title^="Zoom"]')!);
    } else await openViewer(kind);
    expect(viewer()!.contains(document.activeElement)).toBe(true);
    await close();
    expect(document.activeElement).toBe(chat);
  }, TIMEOUT);

  it("the last pane asked for in a viewer is the one that gets the keyboard, also after a press that left the focus with nobody", async () => {
    html = '<p><img src="photo.png"></p>';
    await mount([A], [README, { path: "other.md", mode: "preview" }], 1);
    await openViewer("image");
    (document.activeElement as HTMLElement).blur();
    await ctrl("1");
    await ctrl("1");
    expect(document.activeElement).toBe(document.body);
    await ctrl("2");
    expect(activePane()).toBe("1");
    await CLOSES[0]![1]();
    expect(document.activeElement).toBe(paneAt(1).querySelector(".content"));
  }, TIMEOUT);

  it("a palette over a viewer goes back to the viewer, and the viewer to the pane asked for in the palette", async () => {
    html = '<p><img src="photo.png"></p>';
    await mount([A], [README, { path: "other.md", mode: "preview" }], 1);
    await openViewer("image");
    const inViewer = document.activeElement;
    await ctrl("p", true);
    await settle(50);
    await ctrl("1");
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await settle(400);
    expect(viewer()).not.toBeNull();
    expect(document.activeElement).toBe(inViewer);
    await CLOSES[0]![1]();
    expect(editorOf(0).hasFocus).toBe(true);
  }, TIMEOUT);

  it.each(["image", "diagram"] as const)("Tab goes around inside the %s viewer", async (kind) => {
    html = '<p><img src="photo.png"></p>';
    await mount([A], [README, { path: "other.md", mode: "preview" }], 1);
    await openViewer(kind);
    const buttons = all("button", viewer()!);
    const tab = (shiftKey = false) => fireEvent.keyDown(document.activeElement!, { key: "Tab", shiftKey });
    expect(tab()).toBe(false);
    expect(document.activeElement).toBe(buttons[0]);
    // Between two buttons the browser moves it.
    expect(tab()).toBe(true);
    expect(tab(true)).toBe(false);
    expect(document.activeElement).toBe(buttons.at(-1));
    expect(tab()).toBe(false);
    expect(document.activeElement).toBe(buttons[0]);
  }, TIMEOUT);

  const DIALOG = '[role="alertdialog"]';
  const PALETTE = ".quick-open-backdrop";
  // `left`: a Tab at the edge is left to the browser, or by the dialog. The
  // layers that hold the keyboard consume it to go round inside: a one-stop
  // panel always, a two-stop one only at the real edges (the browser steps).
  const OVER: { what: string; open: () => Promise<void>; over: string; left: boolean; stops?: string }[] = [
    { what: "Settings", open: () => ctrl(","), over: DIALOG, left: true },
    { what: "About", open: () => runCommand("Help: About Markdraw"), over: DIALOG, left: true },
    { what: "the notice of an update", open: async () => { update = "2.0.0"; await runCommand("Check for Updates"); }, over: DIALOG, left: true },
    { what: "the confirmation of unsaved text", open: async () => {
      // Ctrl+W is behind the viewer and does nothing: the press of the tab
      // brings the same question without a key.
      editorOf(1).dispatch({ changes: { from: 0, insert: "unsaved " } });
      await settle();
      await click(paneAt(1).querySelector<HTMLElement>(".tab-bar-item-close")!);
    }, over: DIALOG, left: true },
    { what: "the commands", open: () => ctrl("p", true), over: PALETTE, left: false },
    { what: "Quick Open", open: () => ctrl("p"), over: PALETTE, left: false },
    { what: "Find in Files", open: () => ctrl("F", true), over: PALETTE, left: true },
    { what: "the help", open: () => runCommand("Show Keyboard Shortcuts"), over: ".shortcuts-help-backdrop", left: false, stops: ".shortcuts-help-body" },
  ];

  // happy-dom does not move the focus by Tab: the key that is not canceled is
  // the one that the browser, or the dialog, answers.
  it.each((["image", "diagram"] as const).flatMap((kind) => OVER.map((over) => ({ kind, ...over }))))(
    "Tab is left to what is open over the $kind viewer: $what",
    async ({ kind, open, over, left, stops: stopQuery }) => {
      html = '<p><img src="photo.png"></p>';
      await mount([A], [README, { path: "other.md", mode: "split" }], 1);
      await openViewer(kind);
      await open();
      await settle(400);
      const overlay = document.querySelector<HTMLElement>(over)!;
      expect(viewer()).not.toBeNull();
      try {
        const stops = stopQuery
          ? all(stopQuery, overlay)
          : all("button:not(:disabled), a[href], input", overlay).filter((el) => el.tabIndex >= 0);
        const tab = (from: HTMLElement, shiftKey: boolean) => {
          from.focus();
          expect(document.activeElement).toBe(from);
          return fireEvent.keyDown(from, { key: "Tab", shiftKey });
        };
        expect(tab(stops[0]!, false)).toBe(left);
        expect(document.activeElement).toBe(stops[0]);
        expect(tab(stops.at(-1)!, true)).toBe(left);
        expect(document.activeElement).toBe(stops.at(-1));
        // At its edges a dialog goes around by itself, a palette goes round inside.
        for (const [edge, shiftKey] of [[stops[0]!, true], [stops.at(-1)!, false]] as const) {
          tab(edge, shiftKey);
          await settle();
          expect(overlay.contains(document.activeElement)).toBe(true);
        }
      } finally {
        fireEvent.keyDown(document.activeElement!, { key: "Escape" });
        await settle(400);
      }
      expect(document.querySelector(over)).toBeNull();
    }, TIMEOUT);

  it("Tab does not go from a palette that lost the focus to the viewer behind it", async () => {
    html = '<p><img src="photo.png"></p>';
    await mount([A], [README, { path: "other.md", mode: "preview" }], 1);
    await openViewer("image");
    await ctrl("p", true);
    await settle(50);
    (document.activeElement as HTMLElement).blur();
    expect(fireEvent.keyDown(document.body, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toHaveClass("quick-open-input");
  }, TIMEOUT);

  it("Tab goes into a viewer that lost the focus", async () => {
    html = '<p><img src="photo.png"></p>';
    await mount([A], [README, { path: "other.md", mode: "preview" }], 1);
    await openViewer("image");
    (document.activeElement as HTMLElement).blur();
    expect(fireEvent.keyDown(document.body, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(all("button", viewer()!)[0]);
  }, TIMEOUT);

  it.each(["image", "diagram"] as const)(
    "the %s viewer keeps the class behind it: no tab closes, no key takes the keyboard away",
    async (kind) => {
      html = '<p><img src="photo.png"></p>';
      await mount([A], [README, { path: "other.md", mode: "preview" }], 1);
      await openViewer(kind);
      editorOf(1).dispatch({ changes: { from: 0, insert: "unsaved " } });
      await settle();
      const tabs = () => all(".tab-bar-item").length;
      const questions = () => document.querySelectorAll('[role="alertdialog"]').length;
      const inViewer = () => viewer()!.contains(document.activeElement);
      expect([tabs(), inViewer()]).toEqual([2, true]);
      // Ctrl+W closes no tab and does not even bring the question of the
      // text; the key is swallowed, so the web view does nothing of its own.
      expect(fireEvent.keyDown(viewer()!, { key: "w", ctrlKey: true })).toBe(false);
      await settle();
      expect([tabs(), questions(), inViewer()]).toEqual([2, 0, true]);
      // Ctrl+L leaves the keyboard where it is.
      await ctrl("l");
      expect(inViewer()).toBe(true);
      // Ctrl+F opens no find behind the viewer, and the key is swallowed.
      expect(fireEvent.keyDown(viewer()!, { key: "f", ctrlKey: true })).toBe(false);
      await settle();
      // The bar exists closed in every pane: none of them opened.
      expect(document.querySelector(".search-overlay-preview:not(.search-overlay-hidden)")).toBeNull();
      // Ctrl+S saves: it changes no document, no tab, no pane.
      expect(disk.get(`${A}/other.md`)).toBe("other of one");
      await ctrl("s");
      await settle(400);
      expect(disk.get(`${A}/other.md`)).toBe("unsaved other of one");
      expect(inViewer()).toBe(true);
      // What belongs to the viewer still answers.
      await CLOSES[0]![1]();
      expect(viewer()).toBeNull();
      expect(tabs()).toBe(2);
    }, TIMEOUT);

  it("a palette that lost the focus still keeps the keyboard, and gives it to the pane when it closes", async () => {
    await mount([A], [README, OTHER]);
    editorOf(0).focus();
    await ctrl("p", true);
    await settle(50);
    (document.activeElement as HTMLElement).blur();
    await ctrl("2");
    expect(activePane()).toBe("1");
    expect(document.activeElement).toBe(document.body);
    fireEvent.mouseDown(document.querySelector(PALETTE)!);
    await settle(400);
    expect(document.querySelector(PALETTE)).toBeNull();
    expect(editorOf(1).hasFocus).toBe(true);
  }, TIMEOUT);

  // Behind a viewer Ctrl+W does nothing: the document leaves by the button of
  // its tab, and the viewer leaves with it.
  it.each([
    { what: "the filter of the tree, where it was", before: async () => document.querySelector<HTMLElement>(".file-tree-search")!.focus(), asked: [], to: () => document.querySelector(".file-tree-search") },
    { what: "the pane, when it was in the document that closed", before: () => ctrl("2"), asked: [], to: () => paneAt(1).querySelector(".content, .content-panels") },
    { what: "the pane asked for", before: () => ctrl("2"), asked: ["2", "1", "2"], to: () => paneAt(1).querySelector(".content, .content-panels") },
  ])("the document of a viewer closes, and the keyboard goes to $what", async ({ before, asked, to }) => {
    html = '<p><img src="photo.png"></p>';
    await mount([A], [README, { path: "other.md", mode: "preview" }], 1);
    await before();
    await openViewer("image");
    for (const key of asked) await ctrl(key);
    // Ctrl+W does nothing behind the viewer: the document leaves by the button of its tab.
    await click(paneAt(1).querySelector<HTMLElement>(".tab-bar-item-close")!);
    await settle(400);
    expect(viewer()).toBeNull();
    expect(document.body.style.overflow).toBe("");
    expect(paneAt(1).querySelector(".empty-state")).not.toBeNull();
    const place = document.activeElement!;
    expect(to()!.contains(place) || place.contains(to()), place.outerHTML.slice(0, 80)).toBe(true);
    expect(place).not.toBe(document.body);
    // What the viewer listened to left with it.
    expect(fireEvent.keyDown(place, { key: "0" })).toBe(true);
  }, TIMEOUT);

  it.each([
    ["of a workspace", () => click(document.querySelector<HTMLElement>(".workspace-root-btn")!)],
    ["of a row", async () => { fireEvent.contextMenu(row(`${A}/other.md`)); await settle(400); }],
    ["of the options of the tree", () => click(document.querySelector<HTMLElement>(".file-tree-levels")!)],
    ["of the app, with a submenu open", async () => {
      await click(document.querySelector<HTMLElement>('.toolbar [aria-label="Menu"]')!);
      await click(all('[role="menuitem"]').find((el) => el.textContent!.includes("Open Recent"))!);
      expect(all('[role="menu"]')).toHaveLength(2);
      all('[role="menu"]')[1]!.querySelector<HTMLElement>('[role="menuitem"]')!.focus();
    }],
    ["of a tab", async () => { fireEvent.contextMenu(document.querySelector(".tab-bar-item")!); await settle(400); }],
  ])("an open menu closes, and the pane gets the keyboard: the menu %s", async (_what, open) => {
    await mount([A], [README, OTHER]);
    editorOf(0).focus();
    await open();
    const menu = document.querySelector<HTMLElement>('[role="menu"]')!;
    if (!document.activeElement!.closest('[role="menu"]')) menu.querySelector<HTMLElement>('[role^="menuitem"]')!.focus();
    await ctrl("2");
    await settle(400);
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(editorOf(1).hasFocus).toBe(true);
    await type(" typed");
    expect(disk.get(`${A}/other.md`)).toBe("other of one typed");
  }, TIMEOUT);

  it("the list of the conversations closes, and the pane gets the keyboard", async () => {
    await mount([A], [README, OTHER]);
    await ctrl("l");
    await click(document.querySelector<HTMLElement>('.rp-icon-btn[aria-haspopup="dialog"]')!);
    const list = document.querySelector<HTMLElement>(".rp-history")!;
    list.querySelector("input")!.focus();
    await ctrl("2");
    await settle(400);
    expect(document.querySelector(".rp-history")).toBeNull();
    expect(editorOf(1).hasFocus).toBe(true);
  }, TIMEOUT);

  it.each(["elsewhere", "on the document already", "in the menu, after a size was picked"])("the menu of an image closes, with the focus %s", async (where) => {
    html = '<p><img src="photo.png"></p>';
    await mount([A], [README, { path: "other.md", mode: "preview" }], 1);
    if (where.startsWith("on")) await ctrl("2");
    await click(document.querySelector<HTMLElement>(".pane-view-active .doc-body img")!);
    if (where.startsWith("in")) {
      const size = document.querySelector<HTMLElement>(".img-size-btn")!;
      size.focus();
      await click(size);
    }
    expect(document.querySelector(".img-size-menu")).not.toBeNull();
    await ctrl("2");
    expect(document.querySelector(".img-size-menu")).toBeNull();
    expect(document.activeElement).toBe(paneAt(1).querySelector(".content"));
  }, TIMEOUT);

  it("a command picked in a palette leaves the keyboard in the pane asked for", async () => {
    await mount([A], [README, OTHER]);
    editorOf(0).focus();
    await ctrl("p", true);
    await settle(50);
    await ctrl("1");
    await ctrl("1");
    await ctrl("2");
    const pick = async (title: string) => {
      fireEvent.mouseDown(all('[role="option"]').find((el) => el.textContent!.includes(title))!, { button: 0 });
      await settle(400);
    };
    await pick("Toggle Sidebar");
    expect(document.querySelector("nav.file-tree")).toBeNull();
    expect(activePane()).toBe("1");
    expect(editorOf(1).hasFocus).toBe(true);
    // A command that puts the focus somewhere keeps it there.
    await ctrl("p", true);
    await settle(50);
    await ctrl("2");
    await pick("Focus First Pane");
    expect(editorOf(0).hasFocus).toBe(true);
    await ctrl("p", true);
    await settle(50);
    await ctrl("2");
    await pick("Focus AI Chat");
    expect(document.activeElement!.matches("textarea")).toBe(true);
  }, TIMEOUT);

  it("with one pane, Ctrl+2 leaves the focus where it is", async () => {
    await mount([A], [README]);
    const filter = document.querySelector<HTMLElement>(".file-tree-search")!;
    filter.focus();
    await ctrl("2");
    expect(document.activeElement).toBe(filter);
  }, TIMEOUT);
});
