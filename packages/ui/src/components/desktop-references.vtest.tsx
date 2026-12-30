// MRK-206: References, the symbols and the links to headings follow the text that
// was saved. The real `App`, mounted: only the system is simulated.
import { createComponent, flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { setStoredIndexingTier } from "@markdraw/core/ai-prefs.ts";
import { setOpenRoots, setTabSession } from "@markdraw/core/tabs.ts";
import type { FSEntry } from "@markdraw/core/types.ts";
import { switchLocale } from "@markdraw/i18n/solid";

const A = "/work/one";
const B = "/work/two";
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
/** Every file that was read, and who listens to each event of the system. */
let reads: string[];
let listeners: Map<string, unknown[]>;
let unmount: (() => void) | undefined;

/** For the system, slashes that follow each other are one. */
const place = (path: string) => path.replace(/\/+/g, "/");

function readDir(root: string, parent = ""): FSEntry[] {
  const start = place(`${root}/${parent}`);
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
  // The search index of the chat reads the files by itself (create-workspace-indexer.ts).
  setStoredIndexingTier("off");
  pickedFolder = null;
  scrolled = [];
  html = "<p>content</p>";
  update = null;
  holds = new Map();
  disk = new Map([
    [`${A}/README.md`, "readme"], [`${A}/notes.md`, "notes"], [`${A}/far.md`, "far"], [`${A}/more.md`, "more"],
  ]);
  reads = [];
  listeners = new Map();
  const callbacks: unknown[] = [];
  const invoke = async (command: string, args: Record<string, string>) => {
    switch (command) {
      case "read_dir": return readDir(args.path!);
      case "read_file":
        reads.push(args.path!);
        await holds.get(args.path!);
        if (!disk.has(place(args.path!))) throw "No such file or directory (os error 2)";
        return disk.get(place(args.path!));
      case "write_file": disk.set(place(args.path!), args.content!); return;
      case "open_directory_dialog": return pickedFolder;
      case "get_startup_args":
      case "ai_mcp_list_servers":
      case "mcp_discover":
      case "skills_discover": return [];
      case "plugin:app|version": return "1.0.0";
      case "plugin:updater|check": return update && { rid: 1, currentVersion: "1.0.0", version: update, rawJson: {} };
      case "plugin:event|listen": listeners.set(args.event!, [...listeners.get(args.event!) ?? [], callbacks[Number(args.handler) - 1]]); return 1;
      case "save_file_dialog": return pickedFolder;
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

/** Another program wrote the file, and the system says so. */
async function outside(path: string, text: string) {
  disk.set(path, text);
  for (const call of listeners.get("fs-tree-change") ?? []) (call as (event: unknown) => void)({ payload: { paths: [path] } });
  await settle(1_000);
}
/** What the References tab lists for the document of the pane in use. */
const references = () => all(".backlinks-link").map((el) => el.textContent!.trim());
async function referencesOf(pane: number) {
  await press(paneAt(pane));
  return references();
}
async function replace(pane: number, text: string) {
  await press(paneAt(pane));
  const view = editorOf(pane);
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
}
async function symbols() {
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "o", code: "KeyO", ctrlKey: true, altKey: true });
  await settle(400);
  const found = all('[role="option"]').map((el) => el.textContent!.trim());
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  await settle(100);
  return found.join("\n");
}
const open = () => mount([A], [{ path: "README.md", mode: "edit" }, { path: "notes.md" }]);

describe("References follows the text that was saved (MRK-206)", () => {
  it("typing, with the autosave: the source comes and goes, and no other file is read", async () => {
    await open();
    expect(await referencesOf(1)).toEqual([]);
    reads = [];
    await replace(0, "# Fresh\n\n[n](notes.md)");
    await settle(3_000);
    expect(disk.get(`${A}/README.md`)).toContain("[n](notes.md)");
    expect(await referencesOf(1)).toEqual(["README.md"]);
    expect(await symbols()).toContain("Fresh");
    await replace(0, "nothing");
    await settle(3_000);
    expect(await referencesOf(1)).toEqual([]);
    expect(await symbols()).not.toContain("Fresh");
    expect(new Set(reads)).toEqual(new Set([`${A}/README.md`]));
  }, TIMEOUT);

  it("Ctrl+S, before the autosave", async () => {
    await open();
    await replace(0, "[n](notes.md)");
    editorOf(0).focus();
    await ctrl("s");
    expect(disk.get(`${A}/README.md`)).toBe("[n](notes.md)");
    expect(await referencesOf(1)).toEqual(["README.md"]);
  }, TIMEOUT);

  it("an undo, which is saved too", async () => {
    await open();
    await replace(0, "[n](notes.md)");
    await settle(3_000);
    expect(await referencesOf(1)).toEqual(["README.md"]);
    await press(paneAt(0));
    expect(undo(editorOf(0))).toBe(true);
    await settle(3_000);
    expect(disk.get(`${A}/README.md`)).toBe("readme");
    expect(await referencesOf(1)).toEqual([]);
  }, TIMEOUT);

  it("a file that no tab shows, changed by another program", async () => {
    await open();
    reads = [];
    await outside(`${A}/far.md`, "[n](notes.md)");
    expect(await referencesOf(1)).toEqual(["far.md"]);
    expect(reads).toEqual([`${A}/far.md`]);
  }, TIMEOUT);

  it("\"Use the one on disk\"", async () => {
    await open();
    await replace(0, "my text");
    await outside(`${A}/README.md`, "[n](notes.md)");
    await click(all("button").find((el) => el.textContent!.trim() === "Use the one on disk")!);
    expect(editorOf(0).state.doc.toString()).toBe("[n](notes.md)");
    expect(await referencesOf(1)).toEqual(["README.md"]);
  }, TIMEOUT);

  it("a draft that gets a name: only its file is read", async () => {
    await open();
    await press(paneAt(0));
    await runCommand("New Scratch: Markdown");
    await settle(400);
    await replace(0, "[n](notes.md)");
    reads = [];
    pickedFolder = `${A}/draft.md`;
    editorOf(0).focus();
    await ctrl("s");
    await settle(1_000);
    expect(disk.get(`${A}/draft.md`)).toBe("[n](notes.md)");
    expect(await referencesOf(1)).toEqual(["draft.md"]);
    expect(new Set(reads)).toEqual(new Set([`${A}/draft.md`]));
  }, TIMEOUT);

  it("\"Refresh Workspace\" brings the text of a file that nobody told about", async () => {
    await open();
    disk.set(`${A}/far.md`, "# Fresh\n\n[n](notes.md)");
    expect(await referencesOf(1)).toEqual([]);
    await runCommand("Refresh Workspace");
    await settle(400);
    expect(await referencesOf(1)).toEqual(["far.md"]);
    expect(await symbols()).toContain("Fresh");
  }, TIMEOUT);

  it("\"Refresh Workspace\" reads the changed files and the new ones, of every open folder", async () => {
    disk.set(`${B}/other.md`, "other");
    await mount([A, B], [{ path: "README.md", mode: "edit" }, { path: "notes.md" }]);
    disk.set(`${A}/far.md`, "[n](notes.md)");
    disk.set(`${A}/new.md`, "[n](notes.md)");
    disk.set(`${B}/other.md`, "[n](notes.md)");
    await runCommand("Refresh Workspace");
    await settle(400);
    expect(await referencesOf(1)).toEqual(["far.md", "new.md", "other.md"]);
  }, TIMEOUT);

  it("\"Refresh Workspace\" keeps the old list while it reads, and the second one counts", async () => {
    disk.set(`${A}/far.md`, "[n](notes.md)");
    await open();
    expect(await referencesOf(1)).toEqual(["far.md"]);
    let answer!: () => void;
    holds.set(`${A}/README.md`, new Promise((resolve) => { answer = resolve; }));
    disk.set(`${A}/far.md`, "nothing");
    await runCommand("Refresh Workspace");
    await settle(400);
    expect(await referencesOf(1)).toEqual(["far.md"]);
    disk.set(`${A}/more.md`, "[n](notes.md)");
    await runCommand("Refresh Workspace");
    await settle(400);
    expect(await referencesOf(1)).toEqual(["far.md"]);
    holds.clear();
    answer();
    await settle(400);
    expect(await referencesOf(1)).toEqual(["more.md"]);
  }, TIMEOUT);

  it("a folder that is collapsed reads nothing", async () => {
    await open();
    reads = [];
    const rows = all(".tree-item").length;
    await click(document.querySelector<HTMLElement>(".workspace-root-header .tree-chevron")!);
    await settle(1_000);
    expect(all(".tree-item").length).toBeLessThan(rows);
    expect(reads).toEqual([]);
  }, TIMEOUT);

  it("a click on a link to a heading that was just saved in another file opens that file", async () => {
    disk.set(`${A}/index.adoc`, "<<there>>");
    disk.set(`${A}/target.adoc`, "nothing");
    html = '<p><a href="#there">go there</a></p>';
    await mount([A], [{ path: "target.adoc", mode: "edit" }, { path: "index.adoc" }]);
    await replace(0, "[[there]]\ntext");
    await settle(3_000);
    await press(paneAt(1));
    expect(marked()).toEqual([`${A}/index.adoc`]);
    const link = all("*", paneAt(1)).flatMap((el) => [el, ...(el.shadowRoot ? all("a", el.shadowRoot) : [])])
      .filter((el) => el.matches("a") && el.textContent === "go there");
    expect(link).toHaveLength(1);
    fireEvent.click(link[0]!);
    await settle(1_000);
    expect(marked()).toEqual([`${A}/target.adoc`]);
  }, TIMEOUT);

  it("\"Reload document\" updates the references, with no event from the system", async () => {
    await open();
    expect(await referencesOf(1)).toEqual([]);
    // Nobody tells the app: the file only changes on the disk.
    disk.set(`${A}/README.md`, "[n](notes.md)");
    await press(paneAt(0));
    const reload = all("button").find((el) => el.getAttribute("aria-label") === "Reload document")!;
    expect(reload, "the Reload document button is shown").toBeDefined();
    await click(reload);
    expect(editorOf(0).state.doc.toString()).toBe("[n](notes.md)");
    expect(await referencesOf(1)).toEqual(["README.md"]);
  }, TIMEOUT);

  it("\"Reload document\" asks before losing a text that was not saved, and reloads when confirmed", async () => {
    await open();
    // The disk changes, and the person types without saving yet.
    disk.set(`${A}/README.md`, "[n](notes.md)");
    await replace(0, "my unsaved text");
    const reload = all("button").find((el) => el.getAttribute("aria-label") === "Reload document")!;
    await click(reload);
    const dialog = document.querySelector<HTMLElement>('[role="alertdialog"]');
    expect(dialog, "the unsaved dialog is shown").not.toBeNull();
    await click(all("button", dialog!).find((el) => el.textContent!.trim() === "Cancel")!);
    expect(editorOf(0).state.doc.toString()).toBe("my unsaved text");
    await click(reload);
    await click(all("button", document.querySelector<HTMLElement>('[role="alertdialog"]')!).find((el) => el.textContent!.trim() === "Reload document")!);
    expect(editorOf(0).state.doc.toString()).toBe("[n](notes.md)");
    expect(await referencesOf(1)).toEqual(["README.md"]);
  }, TIMEOUT);

  it("\"Reload document\" writes nothing when the person moved to another document while the question was open", async () => {
    await open();
    disk.set(`${A}/README.md`, "[n](notes.md)");
    await replace(0, "my unsaved text");
    const reload = all("button").find((el) => el.getAttribute("aria-label") === "Reload document")!;
    await click(reload);
    expect(document.querySelector('[role="alertdialog"]'), "the unsaved dialog is shown").not.toBeNull();
    await press(paneAt(1));
    await click(all("button", document.querySelector<HTMLElement>('[role="alertdialog"]')!).find((el) => el.textContent!.trim() === "Reload document")!);
    expect(editorOf(0).state.doc.toString()).toBe("my unsaved text");
    expect(await referencesOf(1)).toEqual([]);
  }, TIMEOUT);

  it("\"Reload document\" says it when the file cannot be read, and keeps the text", async () => {
    await open();
    disk.delete(`${A}/README.md`);
    await press(paneAt(0));
    const reload = all("button").find((el) => el.getAttribute("aria-label") === "Reload document")!;
    await click(reload);
    expect(document.body.textContent).toContain("Could not read the file from the disk.");
    expect(editorOf(0).state.doc.toString()).toBe("readme");
  }, TIMEOUT);

  it("\"Reload document\" is not there for a file with no text, and comes back with the document", async () => {
    disk.set(`${A}/photo.png`, "");
    await mount([A], [{ path: "README.md", mode: "edit" }, { path: "photo.png" }]);
    const reload = () => all("button").filter((el) => el.getAttribute("aria-label") === "Reload document").length;
    await press(paneAt(1));
    expect(reload()).toBe(0);
    await press(paneAt(0));
    expect(reload()).toBe(1);
  }, TIMEOUT);

  it.each([["a drive", "D:/"], ["the root of the disk", "/"]])("%s as the folder: a change of another program reaches the list and the open document", async (_, folder) => {
    disk = new Map([[`${folder}README.md`, "readme"], [`${folder}notes.md`, "notes"], [`${folder}far.md`, "far"]]);
    await mount([folder], [{ path: "README.md", root: folder, mode: "edit" }, { path: "notes.md", root: folder }]);
    expect(await referencesOf(1)).toEqual([]);
    await outside(`${folder}far.md`, "[n](notes.md)");
    expect(await referencesOf(1)).toEqual(["far.md"]);
    await outside(`${folder}README.md`, "[n](notes.md)");
    expect(editorOf(0).state.doc.toString()).toBe("[n](notes.md)");
    expect(await referencesOf(1)).toEqual(["README.md", "far.md"]);
    disk.set(`${folder}far.md`, "nothing");
    await runCommand("Refresh Workspace");
    await settle(400);
    expect(await referencesOf(1)).toEqual(["README.md"]);
  }, TIMEOUT);
});
