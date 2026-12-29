// MRK-300 — the unsaved text comes back when the page that had it ended by itself.
//
// The real `App`, mounted: only the system is simulated, with the memory of the
// Rust process, which outlives the pages (src-tauri/src/unsaved_text.rs has its own
// tests). What this does not prove: that a real page process that ends leaves the
// list as it was, and that WebKit loads the page again.
import { createComponent, createRoot, flush } from "solid-js";
import { onTestFinished, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { EditorView } from "@codemirror/view";
import { undo } from "@codemirror/commands";
import { toast } from "@ui-sdk/solid/toast";
import { setOpenRoots, setTabSession } from "@markdraw/core/tabs.ts";
import type { FSEntry } from "@markdraw/core/types.ts";
import { drawingFiles } from "../../../../apps/desktop/src/components/drawing-files.ts";
import { createUnsavedBack } from "../../../../apps/desktop/src/lib/unsaved-back.ts";

const ONE = "/one";
const PLAN = `${ONE}/plan.excalidraw`;
const EMPTY = '{"type":"excalidraw","elements":[]}';
const BOX = '{"type":"excalidraw","elements":[{"id":"box"}]}';
/** The file, once the app wrote BOX into it. */
const SAVED_BOX = '{"type":"excalidraw","elements":[{"id":"box"}],"version":2,"source":"markdraw","appState":{},"files":{}}';
const TIMEOUT = 60_000;
const MISSING = "No such file or directory (os error 2)";

document.addEventListener("selectionchange", (event) => event.stopImmediatePropagation(), true);

interface Sent { key: string; place: Record<string, unknown>; content?: { text: string; base: string } }

const invoke = vi.fn<(command: string, args: Record<string, unknown>) => Promise<unknown>>();
const mark = globalThis as { __MARKDRAW_SAFE_OPENING__?: boolean };
let disk: Map<string, string>;
let writes: string[];
let saveDialog: string | null;
let callbacks: ((event: unknown) => void)[];
let unmount: (() => void) | undefined;
/** The process of the app: what it has, whatever page asks. */
let rust: { page: number; cameBack: boolean; tabs: Sent[]; off: boolean; lists: Sent[][]; had: string[][] };
/** Holds the answer to a command. */
let hold: ((command: string, args: Record<string, unknown>) => Promise<unknown> | undefined) | undefined;

function moveOnDisk(from: string, to: string): void {
  disk.set(to, disk.get(from)!);
  disk.delete(from);
}
/** Files, and folders one level deep. */
function entriesIn(files: string[], inside = ""): FSEntry[] {
  const folders = [...new Set(files.filter((file) => file.includes("/")).map((file) => file.split("/")[0]!))];
  return [
    ...folders.map((name): FSEntry => ({
      kind: "directory", name, path: name,
      children: entriesIn(files.filter((file) => file.startsWith(`${name}/`)).map((file) => file.slice(name.length + 1)), `${name}/`),
    })),
    ...files.filter((file) => !file.includes("/")).map((name): FSEntry => ({ kind: "file", name, path: inside + name })),
  ];
}

function system(command: string, args: Record<string, unknown>): unknown {
  const path = args?.path as string;
  const inside = () => [...disk.keys()].filter((file) => file.startsWith(`${path}/`));
  switch (command) {
    case "unsaved_text_read": {
      if (rust.off) return null;
      const answer = { page: (rust.page += 1), cameBack: rust.cameBack, tabs: structuredClone(rust.tabs) };
      rust.cameBack = false;
      return answer;
    }
    case "unsaved_text_replace": {
      const tabs = structuredClone(args.tabs) as Sent[];
      rust.lists.push(tabs);
      if (args.page !== rust.page) return true;
      const before = rust.tabs;
      rust.tabs = tabs.map((tab) => ({ ...tab, content: tab.content ?? before.find(({ key }) => key === tab.key)?.content }))
        .filter(({ content }) => content);
      rust.had.push(kept());
      return rust.tabs.length === tabs.length;
    }
    case "read_dir":
      if (inside().length === 0) throw MISSING;
      return entriesIn(inside().map((file) => file.slice(path.length + 1)));
    case "read_file":
      if (disk.has(path)) return disk.get(path);
      throw inside().length > 0 ? "Is a directory (os error 21)" : MISSING;
    case "write_file":
      disk.set(path, args.content as string);
      writes.push(path);
      return;
    case "rename_file":
      return moveOnDisk(`${args.root}/${args.oldRelative}`, `${args.root}/${args.newRelative}`);
    case "move_path":
      return moveOnDisk(`${args.srcRoot}/${args.srcRelative}`, `${args.dstRoot}/${args.dstRelative}`);
    case "save_file_dialog": return saveDialog;
    case "get_startup_args":
    case "ai_mcp_list_servers":
    case "mcp_discover":
    case "skills_discover": return [];
    case "plugin:event|listen": return 1;
    case "plugin:window|is_visible": return true;
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  callbacks = [];
  writes = [];
  saveDialog = null;
  hold = undefined;
  rust = { page: 0, cameBack: false, tabs: [], off: false, lists: [], had: [] };
  disk = new Map([[`${ONE}/alpha.md`, "alpha"], [`${ONE}/beta.md`, "beta"], [`${ONE}/gamma.md`, "gamma"]]);
  setOpenRoots([{ id: ONE, path: ONE }]);
  invoke.mockImplementation(async (command, args) => (await hold?.(command, args)) ?? system(command, args));
  vi.stubGlobal("__TAURI_INTERNALS__", {
    invoke, convertFileSrc: (path: string) => `asset://${path}`, transformCallback: (callback: (event: unknown) => void) => callbacks.push(callback),
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
  });
  vi.stubGlobal("__TAURI_EVENT_PLUGIN_INTERNALS__", { unregisterListener: vi.fn() });
  vi.stubGlobal("Worker", class {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    postMessage({ id, processedContent }: { id: number; processedContent?: string }) {
      queueMicrotask(() => this.onmessage?.({ data: { id, html: `<p>made of ${processedContent}</p>`, error: null } }));
    }
    terminate() {}
    addEventListener() {}
    removeEventListener() {}
  });
});

afterEach(async () => {
  try {
    for (const button of document.querySelectorAll<HTMLElement>('[role="alertdialog"] button')) button.click();
    await settle();
    unmount?.();
    cleanup();
    await settle(3);
    forgetDrawings();
    toast.dismiss();
    vi.clearAllTimers();
  } finally {
    unmount = undefined;
    delete mark.__MARKDRAW_SAFE_OPENING__;
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    invoke.mockReset();
    vi.restoreAllMocks();
  }
});

function forgetDrawings() {
  for (const path of [PLAN, `${ONE}/renamed.excalidraw`, ...drawingFiles.waiting().map((change) => change.path)]) drawingFiles.replaced(path);
}
async function settle(rounds = 16) {
  for (let i = 0; i < rounds; i++) {
    await vi.advanceTimersByTimeAsync(0);
    flush();
  }
}
async function wait(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
}

async function open() {
  const { App } = await import("../../../../apps/desktop/src/app.tsx");
  unmount = render(() => createComponent(App, {})).unmount;
  await settle();
  await wait(50);
}
/** Files open as fixed tabs, the first one in use, in each pane. */
async function mount(...tabs: string[][]) {
  localStorage.setItem("markdraw-pane-layout", JSON.stringify({ paneCount: Math.max(tabs.length, 1), activePaneIndex: 0 }));
  tabs.forEach((names, pane) => {
    if (names.length === 0) return;
    const saved = names.map((name) => ({
      id: `${ONE}::${name}`, filePath: name, rootId: ONE, fileName: name, isPinned: true, editorMode: "edit" as const,
    }));
    setTabSession({ tabs: saved, activeTabId: saved[0]!.id }, `markdraw-tab-session-pane-${pane}`);
  });
  await open();
  for (const pane of tabs.keys()) if (tabs[pane]!.length > 0 && !tabs[pane]![0]!.endsWith(".excalidraw")) await toEdit(pane);
}
async function toEdit(pane = 0, mode = "Edit") {
  fireEvent.mouseDown(paneAt(pane));
  await settle();
  await click(Array.from(document.querySelectorAll<HTMLElement>('[role="tab"]'))
    .find((el) => (el.getAttribute("aria-label") ?? el.textContent)?.trim() === mode)!);
  await wait(50);
}
/** The process of the page ends now, with whatever was on its way. */
function end() {
  const now = structuredClone(rust);
  const storage = { ...localStorage };
  const files = new Map(disk);
  const written = [...writes];
  unmount!();
  cleanup();
  vi.clearAllTimers();
  // The modules live on here, and a new page has new ones.
  forgetDrawings();
  toast.dismiss();
  flush();
  // Nothing that the page did while it was taken away counts.
  rust = { ...now, cameBack: true };
  disk = files;
  writes = written;
  localStorage.clear();
  for (const [key, value] of Object.entries(storage)) localStorage.setItem(key, value as string);
  document.body.replaceChildren();
}
async function comeBack({ safe = false } = {}) {
  if (safe) mark.__MARKDRAW_SAFE_OPENING__ = true;
  await open();
}

const paneAt = (pane: number) => document.querySelector<HTMLElement>(`[data-pane-index="${pane}"]`)!;
const editorOf = (pane: number) => {
  const el = paneAt(pane).querySelector<HTMLElement>(".cm-editor");
  return el && !el.closest('[hidden], [style*="display: none"]') ? EditorView.findFromDOM(el) : null;
};
const textIn = (pane = 0) => editorOf(pane)?.state.doc.toString();
type Guest = HTMLElement & { drawingData?: { elements: { id: string }[] }; save: (scene: object) => Promise<unknown> };
const guestIn = (pane = 0) => paneAt(pane).querySelector("z-frame") as unknown as Guest;
const drawnIn = (pane = 0) => guestIn(pane).drawingData!.elements.map(({ id }) => id);
/** The number of a draft goes on from one test to the next. */
const nameOf = (tab: Element) => tab.querySelector(".tab-bar-item-name")!.textContent!.replace(/^Untitled-\d+/, "Draft");
const tabsOf = (pane = 0) => Array.from(paneAt(pane).querySelectorAll(".tab-bar-item"), (tab) => {
  const name = nameOf(tab);
  return tab.classList.contains("tab-bar-item-active") ? `[${name}]` : name;
});
const isDirty = (name: string, pane = 0) =>
  Array.from(paneAt(pane).querySelectorAll(".tab-bar-item")).some((tab) =>
    nameOf(tab) === name && tab.querySelector(".tab-bar-item-dirty") !== null);
const toasts = () => document.querySelector('[aria-label="Notifications"]')?.textContent ?? "";
const kept = () => rust.tabs.map(({ content }) => content!.text);
const dialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]');

function type(text: string, pane = 0) {
  const view = editorOf(pane)!;
  view.dispatch({ changes: { from: view.state.doc.length, insert: text } });
  flush();
}
function replaceAll(text: string, pane = 0) {
  const view = editorOf(pane)!;
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
  flush();
}
function click(el: HTMLElement) {
  fireEvent.pointerDown(el, { button: 0, pointerType: "mouse" });
  fireEvent.pointerUp(el, { button: 0, pointerType: "mouse" });
  fireEvent.click(el);
  return settle();
}
const tabEl = (name: string, pane = 0) => Array.from(paneAt(pane).querySelectorAll<HTMLElement>(".tab-bar-item"))
  .find((tab) => nameOf(tab) === name)!;
const show = async (name: string, pane = 0) => {
  await click(tabEl(name, pane));
  await wait(400);
};
const button = (label: string, inside: ParentNode = document) =>
  Array.from(inside.querySelectorAll("button")).find((el) => el.textContent?.trim() === label);
function key(value: string, shiftKey = false) {
  document.dispatchEvent(new KeyboardEvent("keydown", { key: value, ctrlKey: true, shiftKey, bubbles: true, cancelable: true }));
  return settle();
}
async function newDraft(kind: "Markdown" | "Excalidraw") {
  await key("p", true);
  const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find((el) => el.textContent?.includes(`New Scratch: ${kind}`));
  option!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
  await settle();
}

/** What the app has of a page that ended just now. */
function endedWith(...tabs: Sent[]) {
  rust.tabs = tabs;
  rust.cameBack = true;
}
const keptDrawing = (): Sent => ({
  key: "drawing",
  place: { kind: "drawing", pane: 0, index: 0, active: true, mode: "preview", tabId: `${ONE}::plan.excalidraw`, rootId: ONE, rootPath: ONE, path: "plan.excalidraw", name: "plan.excalidraw", held: false },
  content: { text: BOX, base: EMPTY },
});
const keptText = (text: string, over: object = {}): Sent => ({
  key: text,
  place: { kind: "file", pane: 0, index: 0, active: true, mode: "edit", tabId: `${ONE}::alpha.md`, rootId: ONE, rootPath: ONE, path: "alpha.md", name: "alpha.md", held: false, ...over },
  content: { text, base: "alpha" },
});
const treeRow = (path: string) => document.querySelector<HTMLElement>(`.tree-item[data-path="${path}"]`)!;
async function openFromTree(name: string) {
  fireEvent.click(treeRow(name).querySelector(".tree-name")!);
  await wait(400);
}
async function rename(from: string, to: string) {
  treeRow(from).dispatchEvent(new Event("tree-rename"));
  await settle();
  const name = treeRow(from).querySelector<HTMLElement>(".tree-name")!;
  name.textContent = to;
  name.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await wait(200);
}
async function cutAndPaste(file: string, folder: string) {
  treeRow(file).dispatchEvent(new Event("tree-cut"));
  await settle();
  treeRow(folder).dispatchEvent(new Event("tree-paste"));
  await wait(200);
}
const moveToOtherPane = (name: string, from: number) => {
  (window as unknown as { __DEV__: { moveTab: (id: string, from: number) => void } }).__DEV__.moveTab(`${ONE}::${name}`, from);
  return settle();
};
/** Another program wrote these files, and the system said so. */
async function changedOutside(files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) disk.set(path, text);
  await emit("fs-tree-change", { paths: Object.keys(files) });
  await wait(500);
}
function emit(event: string, payload: unknown) {
  const { handler } = invoke.mock.calls.findLast(([command, args]) => command === "plugin:event|listen" && args.event === event)![1];
  callbacks[(handler as number) - 1]!({ event, id: 1, payload });
  return settle();
}
const asks = (pane = 0) => button("Use the one on disk", paneAt(pane)) !== undefined;

describe("the copy that the app keeps", () => {
  it("gets a text 0.5 s after the last key, once, and loses it when the file is saved", async () => {
    await mount(["alpha.md", "beta.md"]);
    type(" one");
    await wait(300);
    type(" two");
    await wait(499);
    expect(rust.lists).toEqual([]);
    await wait(1);
    expect(rust.tabs.map(({ content }) => content)).toEqual([{ text: "alpha one two", base: "alpha" }]);
    await wait(510);
    expect(disk.get(`${ONE}/alpha.md`)).toBe("alpha one two");
    expect(rust.tabs).toEqual([]);
    const count = rust.lists.length;
    await wait(5_000);
    expect(rust.lists).toHaveLength(count);
  }, TIMEOUT);

  it("gets only the text that changed", async () => {
    await mount([]);
    await newDraft("Markdown");
    type("first");
    await wait(500);
    await newDraft("Markdown");
    type("second");
    await wait(500);
    const texts = rust.lists.at(-1)!.map(({ content }) => content?.text);
    expect(texts).toEqual([undefined, "second"]);
    expect(kept()).toEqual(["first", "second"]);
  }, TIMEOUT);

  it("a list on its way when the text is saved does not bring it back", async () => {
    await mount(["alpha.md"]);
    const late = Promise.withResolvers<void>();
    let isFirst = true;
    hold = (command) => {
      if (command !== "unsaved_text_replace" || !isFirst) return undefined;
      isFirst = false;
      return late.promise;
    };
    type(" typed");
    await wait(500);
    await key("s");
    await settle();
    expect(disk.get(`${ONE}/alpha.md`)).toBe("alpha typed");
    late.resolve();
    await settle();
    expect(rust.lists.map((list) => list.length)).toEqual([1, 0]);
    expect(rust.tabs).toEqual([]);
  }, TIMEOUT);

  it("does not wait for the other tabs: a text at rest is kept while the person types in another one", async () => {
    await mount([]);
    await newDraft("Markdown");
    type("at rest");
    await newDraft("Markdown");
    for (let i = 0; i < 4; i++) {
      type("x");
      await wait(200);
    }
    expect(kept()).toEqual(["at rest"]);
    // The one being typed is not sent again and again.
    expect(rust.lists.flat().filter(({ content }) => content)).toHaveLength(1);
    await wait(300);
    expect(kept()).toEqual(["at rest", "xxxx"]);
  }, TIMEOUT);

  it("follows a tab to its new place, without its text again", async () => {
    await mount(["alpha.md"]);
    await newDraft("Markdown");
    type("typed");
    await wait(500);
    expect(rust.tabs[0]!.place).toMatchObject({ kind: "draft", pane: 0, index: 1, active: true });
    await show("alpha.md");
    await wait(500);
    expect(rust.tabs[0]!.place).toMatchObject({ index: 1, active: false });
    expect(rust.lists.at(-1)![0]!.content).toBeUndefined();
  }, TIMEOUT);

  it("sends all the texts again when the app does not have one that was left out", async () => {
    await mount([]);
    await newDraft("Markdown");
    type("typed");
    await wait(500);
    rust.tabs = [];
    await newDraft("Markdown");
    type("other");
    await wait(500);
    expect(kept()).toEqual(["typed", "other"]);
  }, TIMEOUT);

  it("sends a newer text only after the older one arrived", async () => {
    await mount([]);
    await newDraft("Markdown");
    const slow = Promise.withResolvers<void>();
    let isFirst = true;
    hold = (command) => {
      if (command !== "unsaved_text_replace" || !isFirst) return undefined;
      isFirst = false;
      return slow.promise;
    };
    const asked = () => invoke.mock.calls.filter(([command]) => command === "unsaved_text_replace").length;
    type("one");
    await wait(500);
    type(" two");
    await wait(2_000);
    expect(asked()).toBe(1);
    slow.resolve();
    await settle();
    expect(rust.lists.map(([tab]) => tab!.content!.text)).toEqual(["one", "one two"]);
  }, TIMEOUT);

  it("a draft that is discarded leaves at once, and no page gives it back", async () => {
    await mount(["alpha.md"]);
    await newDraft("Markdown");
    type("secret");
    await wait(500);
    expect(kept()).toEqual(["secret"]);
    await click(tabEl("Draft.md").querySelector<HTMLElement>(".tab-bar-item-close")!);
    await click(button("Discard", dialog()!)!);
    expect(rust.tabs).toEqual([]);
    end();
    rust.cameBack = false;
    await comeBack();
    expect(tabsOf()).toEqual(["[alpha.md]"]);
    expect(toasts()).toBe("");
  }, TIMEOUT);

  it("a text over the limit is not kept, nor the shorter one from before", async () => {
    await mount([]);
    await newDraft("Markdown");
    type("short");
    await wait(500);
    expect(kept()).toEqual(["short"]);
    replaceAll("x".repeat(10_000_001));
    await wait(500);
    expect(kept()).toEqual([]);
    replaceAll("short again");
    await wait(500);
    expect(kept()).toEqual(["short again"]);
  }, TIMEOUT);

  it("is off where nothing brings a page back", async () => {
    rust.off = true;
    await mount(["alpha.md"]);
    await newDraft("Markdown");
    type("typed");
    await wait(2_000);
    expect(rust.lists).toEqual([]);
  }, TIMEOUT);

  it("is never in a log or in a file, also when the app refuses it", async () => {
    const logs = (["log", "info", "warn", "error", "debug"] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => {}));
    await mount([]);
    hold = (command, args) => (command === "unsaved_text_replace" ? Promise.reject(new Error(`invalid: ${JSON.stringify(args)}`)) : undefined);
    await newDraft("Markdown");
    type("password=hunter2");
    await wait(500);
    hold = undefined;
    type("!");
    await wait(500);
    expect(kept()).toEqual(["password=hunter2!"]);
    end();
    await comeBack();
    expect(textIn()).toBe("password=hunter2!");
    const told = logs.flatMap((log) => log.mock.calls).map((args) => args.map((arg) => (arg instanceof Error ? arg.message : JSON.stringify(arg))).join(" "));
    expect(told.join("\n")).toContain("Failed to keep a copy of the unsaved text");
    expect(told.join("\n")).not.toContain("hunter2");
    expect(JSON.stringify({ ...localStorage })).not.toContain("hunter2");
    expect(writes).toEqual([]);
  }, TIMEOUT);
});

describe("a page that comes back after its process ended", () => {
  it("opens the drafts in their place, with their text, the one in use on the screen", async () => {
    await mount(["alpha.md", "beta.md"]);
    await newDraft("Markdown");
    type("# a draft");
    await wait(600);
    expect(tabsOf()).toEqual(["alpha.md", "[Draft.md]", "beta.md"]);
    end();
    await comeBack();
    expect(tabsOf()).toEqual(["alpha.md", "[Draft.md]", "beta.md"]);
    expect(textIn()).toBe("# a draft");
    expect(toasts()).toContain("The window came back");
    expect(toasts()).toContain("What you had not saved is open again. It is still not saved.");
    expect(kept()).toEqual(["# a draft"]);
    // The preview is made of the text.
    await toEdit(0, "Preview");
    await wait(400);
    expect(paneAt(0).textContent).toContain("made of # a draft");
  }, TIMEOUT);

  it("opens a drawing that is a draft with its shapes and pictures", async () => {
    await mount([]);
    await newDraft("Excalidraw");
    const files = { p: { id: "p", dataURL: "data:image/png;base64,AA" } };
    await guestIn().save({ elements: [{ id: "box" }], appState: { viewBackgroundColor: "#eee" }, files });
    await wait(500);
    end();
    await comeBack();
    expect(tabsOf()).toEqual(["[Draft.excalidraw]"]);
    expect(drawnIn()).toEqual(["box"]);
    expect(guestIn().drawingData).toMatchObject({ files, appState: { viewBackgroundColor: "#eee" } });
    await guestIn().save({ elements: [{ id: "box" }, { id: "line" }], appState: {}, files });
    await wait(500);
    expect(JSON.parse(kept()[0]!).elements).toEqual([{ id: "box" }, { id: "line" }]);
  }, TIMEOUT);

  it("gives a file its text as unsaved, writes nothing, and saves it once the person goes on", async () => {
    await mount(["alpha.md", "beta.md"]);
    type(" typed");
    await wait(500);
    end();
    await comeBack();
    expect(tabsOf()).toEqual(["[alpha.md]", "beta.md"]);
    expect(textIn()).toBe("alpha typed");
    expect(isDirty("alpha.md")).toBe(true);
    await wait(10_000);
    expect(writes).toEqual([]);
    expect(kept()).toEqual(["alpha typed"]);
    type(" more");
    await wait(1_100);
    expect(disk.get(`${ONE}/alpha.md`)).toBe("alpha typed more");
    expect(rust.tabs).toEqual([]);
  }, TIMEOUT);

  it("the Save command writes a text that came back", async () => {
    await mount(["alpha.md"]);
    type(" typed");
    await wait(500);
    end();
    await comeBack();
    await key("s");
    await settle();
    expect(disk.get(`${ONE}/alpha.md`)).toBe("alpha typed");
    expect(isDirty("alpha.md")).toBe(false);
  }, TIMEOUT);

  it("once it was saved, an undo that brings the same text back is saved by itself too", async () => {
    await mount(["alpha.md"]);
    type(" typed");
    await wait(500);
    end();
    await comeBack();
    await key("s");
    await settle();
    expect(disk.get(`${ONE}/alpha.md`)).toBe("alpha typed");
    // Back to the text it was typed over, which the autosave writes.
    await wait(600);
    replaceAll("alpha");
    await wait(1_100);
    expect(disk.get(`${ONE}/alpha.md`)).toBe("alpha");
    undo(editorOf(0)!);
    await settle();
    expect(textIn()).toBe("alpha typed");
    await wait(1_100);
    expect(disk.get(`${ONE}/alpha.md`)).toBe("alpha typed");
    expect(isDirty("alpha.md")).toBe(false);
  }, TIMEOUT);

  it("the same in the other pane, which has the same text", async () => {
    await mount(["alpha.md"], ["alpha.md"]);
    type(" typed", 0);
    type(" typed", 1);
    await wait(500);
    end();
    await comeBack();
    expect([isDirty("alpha.md", 0), isDirty("alpha.md", 1)]).toEqual([true, true]);
    await wait(3_000);
    expect(writes).toEqual([]);
    await key("s");
    await wait(3_000);
    expect(disk.get(`${ONE}/alpha.md`)).toBe("alpha typed");
    expect([isDirty("alpha.md", 0), isDirty("alpha.md", 1)]).toEqual([false, false]);
  }, TIMEOUT);

  it("a save that fails keeps the text that came back to the person", async () => {
    await mount(["alpha.md"]);
    type(" typed");
    await wait(500);
    end();
    await comeBack();
    hold = (command) => (command === "write_file" ? Promise.reject(new Error("No space left on device")) : undefined);
    await key("s");
    await settle();
    hold = undefined;
    expect(disk.get(`${ONE}/alpha.md`)).toBe("alpha");
    expect(isDirty("alpha.md")).toBe(true);
    await wait(3_000);
    expect(disk.get(`${ONE}/alpha.md`)).toBe("alpha");
    expect(writes).toEqual([]);
  }, TIMEOUT);

  it("Save and close of the text that came back cleans the same text in the other pane", async () => {
    await mount(["alpha.md"], ["alpha.md"]);
    type(" typed", 0);
    type(" typed", 1);
    await wait(500);
    end();
    await comeBack();
    expect([isDirty("alpha.md", 0), isDirty("alpha.md", 1)]).toEqual([true, true]);
    await click(tabEl("alpha.md", 0).querySelector<HTMLElement>(".tab-bar-item-close")!);
    await settle();
    await click(button("Save and close", dialog()!)!);
    await wait(3_000);
    expect(disk.get(`${ONE}/alpha.md`)).toBe("alpha typed");
    expect(isDirty("alpha.md", 1)).toBe(false);
    expect(writes).toHaveLength(1);
  }, TIMEOUT);

  it("a text in the background is there too, unsaved, before anybody looks at it", async () => {
    await mount(["alpha.md", "beta.md"]);
    type(" typed");
    await show("beta.md");
    await wait(150);
    end();
    await comeBack();
    expect(tabsOf()).toEqual(["alpha.md", "[beta.md]"]);
    expect([isDirty("alpha.md"), isDirty("beta.md")]).toEqual([true, false]);
    await show("alpha.md");
    expect(textIn()).toBe("alpha typed");
  }, TIMEOUT);

  it("asks when another program changed the file", async () => {
    await mount(["alpha.md"]);
    type(" typed");
    await wait(500);
    end();
    disk.set(`${ONE}/alpha.md`, "of somebody else");
    await comeBack();
    expect(textIn()).toBe("alpha typed");
    expect(paneAt(0).textContent).toContain("alpha.md");
    expect(button("Use the one on disk", paneAt(0))).toBeDefined();
    await wait(500);
    // Ends again before the answer: the question is still open.
    end();
    await comeBack();
    expect(textIn()).toBe("alpha typed");
    expect(button("Use the one on disk", paneAt(0))).toBeDefined();
    type(" more");
    await wait(3_000);
    expect(writes).toEqual([]);
    await click(button("Use the one on disk", paneAt(0))!);
    await wait(500);
    expect(textIn()).toBe("of somebody else");
    expect(rust.tabs).toEqual([]);
  }, TIMEOUT);

  it("two panes with one file and two texts get each its own", async () => {
    await mount(["alpha.md"], ["alpha.md"]);
    type(" left", 0);
    type(" right", 1);
    await wait(500);
    end();
    await comeBack();
    expect([textIn(0), textIn(1)]).toEqual(["alpha left", "alpha right"]);
    expect([tabsOf(0), tabsOf(1)]).toEqual([["[alpha.md]"], ["[alpha.md]"]]);
    await wait(5_000);
    expect(writes).toEqual([]);
  }, TIMEOUT);

  it("does not bring back a draft that a file already has, even before its tab closed", async () => {
    await mount(["alpha.md"]);
    await newDraft("Markdown");
    type("a draft");
    await wait(500);
    expect(kept()).toEqual(["a draft"]);
    saveDialog = `${ONE}/saved.md`;
    // The file is written, and its folder is being read when the page ends.
    const never = new Promise(() => {});
    hold = (command) => (command === "read_dir" ? never : undefined);
    await key("s");
    await settle();
    expect(disk.get(`${ONE}/saved.md`)).toBe("a draft");
    expect(rust.tabs).toEqual([]);
    hold = undefined;
    end();
    await comeBack();
    expect(tabsOf()).toEqual(["[alpha.md]"]);
  }, TIMEOUT);

  it("a file that already has the text is not unsaved", async () => {
    await mount(["alpha.md"]);
    type(" typed");
    await wait(500);
    end();
    disk.set(`${ONE}/alpha.md`, "alpha typed");
    await comeBack();
    expect(textIn()).toBe("alpha typed");
    expect(isDirty("alpha.md")).toBe(false);
    expect(rust.tabs).toEqual([]);
    expect(toasts()).not.toContain("still not saved");
  }, TIMEOUT);

  it("the text of a file that is gone, or has another name, stays under the old one, and the person is told", async () => {
    await mount(["alpha.md", "beta.md"]);
    type(" typed");
    await wait(500);
    end();
    disk.set(`${ONE}/renamed.md`, disk.get(`${ONE}/alpha.md`)!);
    disk.delete(`${ONE}/alpha.md`);
    await comeBack();
    expect(tabsOf()).toEqual(["[alpha.md]", "beta.md"]);
    expect(textIn()).toBe("alpha typed");
    expect(button("Save a copy…", paneAt(0))).toBeDefined();
    await wait(5_000);
    expect(writes).toEqual([]);
    // Another tab and back: it is still on the screen.
    await show("beta.md");
    await show("alpha.md");
    expect(textIn()).toBe("alpha typed");
    await click(button("Try again", paneAt(0))!);
    await wait(100);
    expect(disk.get(`${ONE}/alpha.md`)).toBe("alpha typed");
    expect(disk.get(`${ONE}/renamed.md`)).toBe("alpha");
  }, TIMEOUT);

  it("the text of a folder that is not open any more is there, and opens once when the folder does", async () => {
    await mount(["alpha.md"]);
    type(" typed");
    await wait(500);
    end();
    setOpenRoots([]);
    await comeBack();
    expect(document.querySelectorAll(".workspace-root-name")).toHaveLength(0);
    expect(tabsOf()).toEqual(["[alpha.md]"]);
    expect(textIn()).toBe("alpha typed");
    expect(kept()).toEqual(["alpha typed"]);
    await (window as unknown as { __DEV__: { openFolder: (path: string) => Promise<unknown> } }).__DEV__.openFolder(ONE);
    await wait(3_000);
    expect(tabsOf()).toEqual(["[alpha.md]"]);
    expect(writes).toEqual([]);
    await key("s");
    await settle();
    expect(disk.get(`${ONE}/alpha.md`)).toBe("alpha typed");
  }, TIMEOUT);

  it("the text of a closed folder is written only when the person saves it, in its place", async () => {
    await mount(["alpha.md"]);
    type(" typed");
    await wait(500);
    end();
    setOpenRoots([]);
    await comeBack();
    type(" more");
    await wait(5_000);
    expect(writes).toEqual([]);
    await key("s");
    await settle();
    expect(disk.get(`${ONE}/alpha.md`)).toBe("alpha typed more");
    expect(rust.tabs).toEqual([]);
  }, TIMEOUT);

  it("a page that ends before the return finished loses nothing", async () => {
    await mount(["alpha.md"]);
    type(" typed");
    await newDraft("Markdown");
    type("a draft");
    await wait(500);
    expect(kept().sort()).toEqual(["a draft", "alpha typed"]);
    end();
    const never = new Promise(() => {});
    hold = (command) => (command === "read_dir" ? never : undefined);
    await comeBack();
    // The person already writes in it.
    await newDraft("Markdown");
    type("a new one");
    await wait(600);
    expect(tabsOf()).toEqual(["[Draft.md]"]);
    expect(kept().sort()).toEqual(["a draft", "a new one", "alpha typed"]);
    end();
    hold = undefined;
    await comeBack();
    expect(tabsOf().map((name) => name.replace(/[[\]]/g, "")).sort()).toEqual(["Draft.md", "Draft.md", "alpha.md"]);
    expect(isDirty("alpha.md")).toBe(true);
  }, TIMEOUT);

  it("a text that is empty comes back empty", async () => {
    await mount(["alpha.md"]);
    replaceAll("");
    await wait(500);
    end();
    await comeBack();
    expect(textIn()).toBe("");
    expect(isDirty("alpha.md")).toBe(true);
    await wait(5_000);
    expect(disk.get(`${ONE}/alpha.md`)).toBe("alpha");
  }, TIMEOUT);

  it("a drawing of a file whose save was refused comes back, and is not written by itself", async () => {
    const path = `${ONE}/plan.excalidraw`;
    disk.set(path, '{"type":"excalidraw","elements":[]}');
    await mount(["plan.excalidraw"]);
    hold = (command) => (command === "write_file" ? Promise.reject(new Error("No space left on device")) : undefined);
    await guestIn().save({ elements: [{ id: "box" }] });
    await wait(1_500);
    expect(kept()).toHaveLength(1);
    // The app told that the disk refused it.
    dialog()!.querySelector("button")!.click();
    await settle();
    end();
    hold = undefined;
    await comeBack();
    expect(drawnIn()).toEqual(["box"]);
    await wait(5_000);
    expect(writes).toEqual([]);
    await key("s");
    await wait(100);
    expect(JSON.parse(disk.get(path)!).elements).toEqual([{ id: "box" }]);
    expect(rust.tabs).toEqual([]);
  }, TIMEOUT);

  it.each([
    ["asks when another program changed it", '{"type":"excalidraw","elements":[{"id":"other"}]}', true, 1],
    ["is not unsaved when the file already has it", SAVED_BOX, false, 0],
  ])("a drawing of a file %s", async (_what, now, asks, count) => {
    const path = `${ONE}/plan.excalidraw`;
    disk.set(path, '{"type":"excalidraw","elements":[]}');
    endedWith(keptDrawing());
    disk.set(path, now);
    await mount(["plan.excalidraw"]);
    expect(drawnIn()).toEqual(["box"]);
    expect(button("Use the one on disk", paneAt(0)) !== undefined).toBe(asks);
    await wait(3_000);
    expect(rust.tabs).toHaveLength(count);
    expect(writes).toEqual([]);
  }, TIMEOUT);

  it("a drawing that had no tab when the page ended opens in one, with its strokes", async () => {
    disk.set(PLAN, EMPTY);
    const drawing = keptDrawing();
    endedWith({ ...drawing, place: { ...drawing.place as object, index: 1, active: false, tabId: "" } });
    await mount(["alpha.md"]);
    expect(tabsOf()).toEqual(["[alpha.md]", "plan.excalidraw"]);
    await show("plan.excalidraw");
    expect(drawnIn()).toEqual(["box"]);
    await wait(3_000);
    expect(writes).toEqual([]);
  }, TIMEOUT);

  it("a drawing whose file is gone is on the screen, and Save makes the file again", async () => {
    const path = `${ONE}/plan.excalidraw`;
    disk.set(path, '{"type":"excalidraw","elements":[],"x-program":["kept"]}');
    await mount(["plan.excalidraw"]);
    hold = (command) => (command === "write_file" ? Promise.reject(new Error("No space left on device")) : undefined);
    await guestIn().save({ elements: [{ id: "box" }] });
    await wait(1_500);
    dialog()!.querySelector("button")!.click();
    await settle();
    end();
    hold = undefined;
    disk.delete(path);
    await comeBack();
    expect(tabsOf()).toEqual(["[plan.excalidraw]"]);
    expect(drawnIn()).toEqual(["box"]);
    await wait(2_000);
    expect(writes).toEqual([]);
    await key("s");
    await wait(100);
    expect(JSON.parse(disk.get(path)!)).toMatchObject({ elements: [{ id: "box" }], "x-program": ["kept"] });
  }, TIMEOUT);

  it("opens as always when the list cannot be read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await mount(["alpha.md"]);
    type(" typed");
    await wait(500);
    end();
    hold = (command) => (command === "unsaved_text_read" ? Promise.reject(new Error("no")) : undefined);
    await comeBack();
    expect(tabsOf()).toEqual(["[alpha.md]"]);
    await toEdit();
    expect(textIn()).toBe("alpha");
    expect(toasts()).toBe("");
  }, TIMEOUT);

  it("says that the window came back when nothing was unsaved, and not at a usual start", async () => {
    await mount(["alpha.md"]);
    expect(toasts()).toBe("");
    end();
    await comeBack();
    expect(toasts()).toContain("The window came back");
    expect(toasts()).not.toContain("not saved");
  }, TIMEOUT);
});

describe("the names of the drafts", () => {
  it("a new draft never gets the name of one that comes back, also while the folders open", async () => {
    const place = { kind: "draft", pane: 0, index: 0, active: true, mode: "edit", tabId: "__scratch__::scratch://Untitled-900.md", rootId: "__scratch__", rootPath: "", path: "scratch://Untitled-900.md", name: "Untitled-900.md", held: false };
    endedWith({ key: "k", place, content: { text: "from before", base: "" } });
    const folders = Promise.withResolvers<undefined>();
    hold = (command) => (command === "read_dir" ? folders.promise : undefined);
    await mount([]);
    await newDraft("Markdown");
    folders.resolve(undefined);
    await wait(100);
    const names = Array.from(document.querySelectorAll(".tab-bar-item-name"), (el) => el.textContent);
    expect(names.sort()).toEqual(["Untitled-900.md", "Untitled-901.md"]);
  }, TIMEOUT);
});

describe("a safe opening", () => {
  it("opens nothing by itself; the button of the notice opens what was kept", async () => {
    await mount(["alpha.md", "beta.md"]);
    type(" typed");
    await newDraft("Markdown");
    type("a draft");
    await wait(500);
    end();
    await comeBack({ safe: true });
    await wait(2_000);
    expect(tabsOf()).toEqual([]);
    expect(kept().sort()).toEqual(["a draft", "alpha typed"]);
    await click(button("Open the unsaved text")!);
    await wait(400);
    expect(tabsOf()).toEqual(["alpha.md", "[Draft.md]"]);
    expect(textIn()).toBe("a draft");
    expect(isDirty("alpha.md")).toBe(true);
    expect(button("Open the unsaved text")).toBeUndefined();
    await wait(3_000);
    expect(writes).toEqual([]);
  }, TIMEOUT);

  it("has no button when nothing was kept, and keeps the texts for the next page when it is not used", async () => {
    await mount(["alpha.md"]);
    end();
    await comeBack({ safe: true });
    expect(toasts()).toContain("The window stopped several times");
    expect(button("Open the unsaved text")).toBeUndefined();
    await newDraft("Markdown");
    type("a draft");
    await wait(500);
    end();
    await comeBack({ safe: true });
    end();
    await comeBack();
    expect(textIn()).toBe("a draft");
  }, TIMEOUT);
});

describe("leaving a safe opening with a text that nobody opened", () => {
  const draft: Sent = {
    key: "draft",
    place: { kind: "draft", pane: 0, index: 0, active: true, mode: "edit", tabId: "__scratch__::scratch://Untitled-700.md", rootId: "__scratch__", rootPath: "", path: "scratch://Untitled-700.md", name: "Untitled-700.md", held: false },
    content: { text: "a draft", base: "" },
  };
  const openSafe = async (...tabs: Sent[]) => {
    endedWith(...tabs);
    mark.__MARKDRAW_SAFE_OPENING__ = true;
    await mount([]);
  };
  const close = async () => {
    await emit("tauri://close-requested", null);
    await wait(3_000);
  };
  const exits = () => invoke.mock.calls.filter(([command]) => command === "plugin:process|exit").length;
  const told = () => invoke.mock.calls.filter(([command]) => command === "session_unsaved").map(([, { reason }]) => reason !== null);

  it.each([["a file", keptText("alpha typed"), "alpha.md"], ["a draft", draft, "unsaved drafts"]])("asks about %s, and quits only when the person accepts to lose it", async (_what, sent, words) => {
    await openSafe(sent);
    await close();
    expect(dialog()?.textContent).toContain(words);
    expect(exits()).toBe(0);
    await click(button("Cancel", dialog()!)!);
    await wait(100);
    expect([exits(), kept()]).toEqual([0, [sent.content!.text]]);
    await close();
    await click(button("Quit", dialog()!)!);
    await wait(100);
    expect([exits(), writes]).toEqual([1, []]);
  }, TIMEOUT);

  it("the notice comes back after Cancel when the person had closed it, once, and opens the text", async () => {
    await openSafe(keptText("alpha typed"));
    await close();
    await click(button("Cancel", dialog()!)!);
    await wait(100);
    const actions = () => Array.from(document.querySelectorAll("button")).filter((el) => el.textContent?.trim() === "Open the unsaved text");
    expect(actions()).toHaveLength(1);
    toast.dismiss();
    await wait(1_000);
    expect(actions()).toHaveLength(0);
    await close();
    await click(button("Cancel", dialog()!)!);
    await wait(100);
    expect(actions()).toHaveLength(1);
    await click(actions()[0]!);
    await wait(400);
    expect(textIn()).toBe("alpha typed");
  }, TIMEOUT);

  it("the system hears that there is unsaved text, before and after it is opened", async () => {
    hold = (command) => (command === "session_unsaved" ? Promise.resolve(true) : undefined);
    await openSafe(keptText("alpha typed"));
    await wait(100);
    expect(told().at(-1)).toBe(true);
    const before = told().length;
    await click(button("Open the unsaved text")!);
    await wait(400);
    expect(told().slice(before)).not.toContain(false);
  }, TIMEOUT);

  it("quits with no question when nothing was kept", async () => {
    await openSafe();
    await close();
    expect([dialog(), exits()]).toEqual([null, 1]);
  }, TIMEOUT);
});

describe("a drawing that came back waits for the person", () => {
  async function mountDrawing(...more: string[]) {
    disk.set(PLAN, EMPTY);
    endedWith(keptDrawing());
    await mount(["plan.excalidraw", "beta.md", ...more]);
    expect(drawnIn()).toEqual(["box"]);
  }

  it.each([["takes it", false], ["refuses it", true]])("another tab and back: nothing is written, and nothing is lost, on a disk that %s", async (_what, isFull) => {
    await mountDrawing();
    if (isFull) hold = (command) => (command === "write_file" ? Promise.reject(new Error("No space left on device")) : undefined);
    await show("beta.md");
    await wait(3_000);
    expect(invoke.mock.calls.filter(([command]) => command === "write_file")).toEqual([]);
    expect(kept()).toEqual([BOX]);
    await show("plan.excalidraw");
    expect(drawnIn()).toEqual(["box"]);
    hold = undefined;
    await guestIn().save({ elements: [{ id: "box" }, { id: "line" }] });
    await wait(1_000);
    expect(JSON.parse(disk.get(PLAN)!).elements).toEqual([{ id: "box" }, { id: "line" }]);
    expect(rust.tabs).toEqual([]);
  }, TIMEOUT);

  it("saved, it keeps the grid and the fields of another program that its file has (MRK-294)", async () => {
    const rest = { type: "excalidraw", appState: { gridSize: 20, viewBackgroundColor: "#ffffff" }, "x-program": ["kept"] };
    disk.set(PLAN, JSON.stringify({ ...rest, elements: [] }));
    await mount(["plan.excalidraw", "beta.md"]);
    const write = Promise.withResolvers<void>();
    // The queue is shared by the tests: this write must not stay on its way.
    onTestFinished(write.resolve);
    hold = (command) => (command === "write_file" ? write.promise : undefined);
    await guestIn().save({ elements: [{ id: "box" }], appState: { viewBackgroundColor: "#fff9db" } });
    await wait(1_000);
    // The list has only what was drawn.
    expect(kept().join()).not.toContain("x-program");
    hold = undefined;
    end();
    await comeBack();
    expect(drawnIn()).toEqual(["box"]);
    await key("s");
    await wait(100);
    expect(JSON.parse(disk.get(PLAN)!)).toMatchObject({ ...rest, elements: [{ id: "box" }], appState: { gridSize: 20, viewBackgroundColor: "#fff9db" } });
    // It lands before the cleaning, which forgets what this page drew.
    write.resolve();
  }, TIMEOUT);

  it("in a tab that nobody looked at yet, it is in the list all the time, and a second end gives it back", async () => {
    disk.set(PLAN, EMPTY);
    endedWith(keptDrawing());
    await mount(["beta.md", "plan.excalidraw"]);
    await wait(3_000);
    expect(kept()).toEqual([BOX]);
    for (const texts of rust.had) expect(texts).toEqual([BOX]);
    end();
    await comeBack();
    expect(tabsOf()).toEqual(["[beta.md]", "plan.excalidraw"]);
    await show("plan.excalidraw");
    expect(drawnIn()).toEqual(["box"]);
    expect(writes).toEqual([]);
  }, TIMEOUT);

  it("the other pane takes its tab: nothing is written, and Save still writes it", async () => {
    disk.set(PLAN, EMPTY);
    endedWith(keptDrawing());
    await mount(["plan.excalidraw", "alpha.md"], ["beta.md"]);
    await moveToOtherPane("plan.excalidraw", 0);
    await wait(3_000);
    expect(tabsOf(1)).toEqual(["beta.md", "[plan.excalidraw]"]);
    expect(drawnIn(1)).toEqual(["box"]);
    expect(writes).toEqual([]);
    expect(kept()).toEqual([BOX]);
    await key("s");
    await wait(100);
    expect(disk.get(PLAN)).toBe(SAVED_BOX);
  }, TIMEOUT);

  it("its file gets another name: nothing is written, and the list has it all the time, with the new name", async () => {
    await mountDrawing();
    rust.had = [];
    // The tab has its new name while the folder is read again.
    hold = (command) => (command === "read_dir" ? new Promise((resolve) => setTimeout(resolve, 150)) : undefined);
    await rename("plan.excalidraw", "renamed.excalidraw");
    await wait(3_000);
    expect(tabsOf()).toEqual(["[renamed.excalidraw]", "beta.md"]);
    expect(drawnIn()).toEqual(["box"]);
    expect(writes).toEqual([]);
    expect(disk.get(`${ONE}/renamed.excalidraw`)).toBe(EMPTY);
    expect(rust.had.length).toBeGreaterThan(0);
    for (const texts of rust.had) expect(texts).toEqual([BOX]);
    expect(rust.tabs[0]!.place.path).toBe("renamed.excalidraw");
    await key("s");
    await wait(100);
    expect(disk.get(`${ONE}/renamed.excalidraw`)).toBe(SAVED_BOX);
  }, TIMEOUT);

  it.each([
    ["drew in it", () => guestIn().save({ elements: [{ id: "box" }, { id: "line" }] }), '"line"'],
    ["saved it", () => key("s"), '"box"'],
  ])("once the person %s, one that the disk refused is saved again as any other", async (_what, act, drawn) => {
    await mountDrawing();
    hold = (command) => (command === "write_file" ? Promise.reject(new Error("No space left on device")) : undefined);
    await act();
    await wait(1_500);
    dialog()!.querySelector("button")!.click();
    await settle();
    hold = undefined;
    expect(writes).toEqual([]);
    await show("beta.md");
    await wait(1_000);
    expect(disk.get(PLAN)).toContain(drawn);
    expect(kept()).toEqual([]);
  }, TIMEOUT);

  it("the next file that is opened does not take the place of its temporary tab", async () => {
    disk.set(PLAN, EMPTY);
    endedWith(keptDrawing());
    mark.__MARKDRAW_SAFE_OPENING__ = true;
    await mount([]);
    await openFromTree("plan.excalidraw");
    await click(button("Open the unsaved text")!);
    await wait(400);
    await openFromTree("beta.md");
    await wait(1_000);
    expect(tabsOf()).toEqual(["plan.excalidraw", "[beta.md]"]);
    expect(kept()).toEqual([BOX]);
    expect(writes).toEqual([]);
  }, TIMEOUT);

  it("the file changes and gets its old text again: it asks, then waits again, and writes nothing", async () => {
    await mountDrawing();
    await changedOutside({ [PLAN]: '{"type":"excalidraw","elements":[{"id":"other"}]}' });
    expect(asks()).toBe(true);
    await changedOutside({ [PLAN]: EMPTY });
    expect(asks()).toBe(false);
    await wait(3_000);
    expect(writes).toEqual([]);
    expect(kept()).toEqual([BOX]);
    expect(drawnIn()).toEqual(["box"]);
  }, TIMEOUT);

  it.each([["its tab", async () => { await click(tabEl("plan.excalidraw").querySelector<HTMLElement>(".tab-bar-item-close")!); }],
    ["the app", () => emit("tauri://close-requested", null)]])("closing %s saves it, as any drawing", async (_what, close) => {
    await mountDrawing();
    await close();
    await wait(3_000);
    expect(disk.get(PLAN)).toBe(SAVED_BOX);
  }, TIMEOUT);
});

describe("a drawing that came back and whose file is gone", () => {
  it("closing its tab asks, and does not make the file again", async () => {
    endedWith(keptDrawing());
    disk.delete(PLAN);
    await mount(["plan.excalidraw"]);
    await click(tabEl("plan.excalidraw").querySelector<HTMLElement>(".tab-bar-item-close")!);
    await wait(3_000);
    expect(dialog()!.textContent).toContain("plan.excalidraw");
    expect([writes, disk.has(PLAN)]).toEqual([[], false]);
    await click(button("Save and close", dialog()!)!);
    await wait(3_000);
    expect(JSON.parse(disk.get(PLAN)!).elements).toMatchObject([{ id: "box" }]);
  }, TIMEOUT);
});

describe("a text that came back waits for the person, wherever its tab goes", () => {
  const typedMore = async (pane: number, path: string) => {
    type("!", pane);
    await wait(1_100);
    expect(disk.get(path)).toBe("alpha typed!");
  };

  it("in the other pane, with its preview", async () => {
    endedWith(keptText("alpha typed"));
    await mount(["alpha.md"], ["beta.md"]);
    await moveToOtherPane("alpha.md", 0);
    await wait(3_000);
    expect(textIn(1)).toBe("alpha typed");
    expect(writes).toEqual([]);
    expect(kept()).toEqual(["alpha typed"]);
    await toEdit(1, "Preview");
    await wait(400);
    expect(paneAt(1).textContent).toContain("made of alpha typed");
    await toEdit(1);
    await typedMore(1, `${ONE}/alpha.md`);
  }, TIMEOUT);

  it("in the first pane, when the split closes, also when its file is gone", async () => {
    endedWith(keptText("alpha typed", { pane: 1 }));
    disk.delete(`${ONE}/alpha.md`);
    await mount(["beta.md"], ["alpha.md"]);
    await key("\\");
    await wait(3_000);
    expect(tabsOf()).toEqual(["[beta.md]", "alpha.md"]);
    expect(writes).toEqual([]);
    expect(kept()).toEqual(["alpha typed"]);
    await show("alpha.md");
    expect(textIn()).toBe("alpha typed");
  }, TIMEOUT);

  it("in the tab that the first pane had for the file, when the split closes", async () => {
    endedWith(keptText("alpha typed", { pane: 1 }));
    await mount(["alpha.md"], ["alpha.md"]);
    await key("\\");
    await wait(3_000);
    expect(tabsOf()).toEqual(["[alpha.md]"]);
    expect(textIn()).toBe("alpha typed");
    expect(writes).toEqual([]);
    await typedMore(0, `${ONE}/alpha.md`);
  }, TIMEOUT);

  it("changed and changed back, it does not stop the other pane's autosave", async () => {
    endedWith(keptText("alpha typed", { pane: 1 }));
    await mount(["alpha.md"], ["alpha.md"]);
    type(" mine", 0);
    type("!", 1);
    await settle();
    replaceAll("alpha typed", 1);
    await wait(3_000);
    expect(disk.get(`${ONE}/alpha.md`)).toBe("alpha mine");
    expect(writes).toEqual([`${ONE}/alpha.md`]);
  }, TIMEOUT);

  it("under another name", async () => {
    endedWith(keptText("alpha typed"));
    await mount(["alpha.md"]);
    await rename("alpha.md", "renamed.md");
    await wait(3_000);
    expect(tabsOf()).toEqual(["[renamed.md]"]);
    expect([writes, disk.get(`${ONE}/renamed.md`)]).toEqual([[], "alpha"]);
    await typedMore(0, `${ONE}/renamed.md`);
  }, TIMEOUT);

  it.each([["another folder", "sub", `${ONE}/sub/alpha.md`], ["another workspace", "two.md", "/two/alpha.md"]])("in %s", async (_what, target, path) => {
    disk.set(`${ONE}/sub/x.md`, "x");
    disk.set("/two/two.md", "two");
    setOpenRoots([{ id: ONE, path: ONE }, { id: "/two", path: "/two" }]);
    endedWith(keptText("alpha typed"));
    await mount(["alpha.md"]);
    await cutAndPaste("alpha.md", target);
    await wait(3_000);
    expect(tabsOf()).toEqual(["[alpha.md]"]);
    expect([writes, disk.get(path)]).toEqual([[], "alpha"]);
    expect(kept()).toEqual(["alpha typed"]);
    await typedMore(0, path);
  }, TIMEOUT);

  it("with a question open, and the old text on the disk again: the move writes nothing", async () => {
    disk.set(`${ONE}/alpha.md`, "of somebody else");
    endedWith(keptText("alpha typed"));
    await mount(["alpha.md"], ["beta.md"]);
    expect(asks()).toBe(true);
    disk.set(`${ONE}/alpha.md`, "alpha");
    await moveToOtherPane("alpha.md", 0);
    await wait(3_000);
    expect(textIn(1)).toBe("alpha typed");
    expect(asks(1)).toBe(false);
    expect(writes).toEqual([]);
  }, TIMEOUT);
});

describe("a tab that changes its identity keeps its copy", () => {
  const always = (text: string) => {
    expect(rust.had.length).toBeGreaterThan(0);
    for (const texts of rust.had) expect(texts).toContain(text);
    expect(new Set(rust.lists.flat().filter(({ content }) => content?.text === text)).size).toBe(0);
  };

  it("a draft of the pane that closes, and it comes back when the page ends right after", async () => {
    await mount(["alpha.md"], ["beta.md"]);
    fireEvent.mouseDown(paneAt(1));
    await settle();
    await newDraft("Markdown");
    type("a long draft", 1);
    await wait(5_000);
    const [{ key: before }] = rust.tabs as [Sent];
    Object.assign(rust, { had: [], lists: [] });
    await key("\\");
    await wait(100);
    always("a long draft");
    expect(rust.tabs).toMatchObject([{ key: before, place: { pane: 0 } }]);
    end();
    await comeBack();
    expect(tabsOf(0)).toContain("Draft.md");
  }, TIMEOUT);

  it.each([
    ["the other pane", () => moveToOtherPane("alpha.md", 0), { pane: 1, path: "alpha.md" }],
    ["another name", () => rename("alpha.md", "renamed.md"), { pane: 0, path: "renamed.md" }],
    ["another folder", () => cutAndPaste("alpha.md", "sub"), { pane: 0, path: "sub/alpha.md" }],
  ])("a text of a file: %s", async (_what, change, place) => {
    disk.set(`${ONE}/sub/x.md`, "x");
    endedWith(keptText("alpha typed"));
    await mount(["alpha.md"], ["beta.md"]);
    await wait(1_000);
    Object.assign(rust, { had: [], lists: [] });
    await change();
    await wait(100);
    always("alpha typed");
    expect(rust.tabs).toMatchObject([{ key: "alpha typed", place }]);
  }, TIMEOUT);

  it("a draft that was just changed, in the pane that closes: the list always has it, old or new", async () => {
    await mount(["alpha.md"], ["beta.md"]);
    fireEvent.mouseDown(paneAt(1));
    await settle();
    await newDraft("Markdown");
    type("one", 1);
    await wait(500);
    type(" two", 1);
    await wait(100);
    rust.had = [];
    await key("\\");
    await wait(600);
    expect(rust.had[0]).toEqual(["one"]);
    expect(rust.had.at(-1)).toEqual(["one two"]);
    for (const texts of rust.had) expect(texts).toHaveLength(1);
  }, TIMEOUT);

  it("two tabs with one text become one: the copy that was there stays", async () => {
    endedWith(keptText("alpha typed", { pane: 1 }));
    await mount(["alpha.md"], ["alpha.md"]);
    type(" typed", 0);
    await settle();
    Object.assign(rust, { had: [], lists: [] });
    await key("\\");
    await wait(100);
    expect(tabsOf(0)).toEqual(["[alpha.md]"]);
    always("alpha typed");
  }, TIMEOUT);
});

describe("a text that changes without a pause", () => {
  it("is sent 2 s after its first change that was not", async () => {
    await mount([]);
    await newDraft("Markdown");
    const typeFor = async (ms: number) => {
      for (let at = 0; at < ms; at += 100) {
        type("x");
        await wait(100);
      }
    };
    await typeFor(1_900);
    expect(kept()).toEqual([]);
    await typeFor(200);
    const first = kept()[0]!.length;
    expect(first).toBeGreaterThanOrEqual(19);
    await typeFor(1_500);
    expect(kept()[0]).toHaveLength(first);
    await typeFor(700);
    expect(kept()[0]!.length).toBeGreaterThanOrEqual(first + 19);
    expect(rust.lists.filter(([tab]) => tab?.content)).toHaveLength(2);
  }, TIMEOUT);

  it.each([[999_000, true], [1_000_001, false]])("with %d characters: %s", async (length, isSent) => {
    await mount([]);
    await newDraft("Markdown");
    replaceAll("x".repeat(length));
    for (let i = 0; i < 8; i++) {
      type("y");
      await wait(300);
    }
    expect(kept()).toHaveLength(isSent ? 1 : 0);
    await wait(500);
    expect(kept()).toEqual([`${"x".repeat(length)}yyyyyyyy`]);
  }, TIMEOUT);

  it("a drawing that is a draft too, and a very big one waits for the pause", async () => {
    await mount([]);
    await newDraft("Excalidraw");
    const draw = async (files: object, from: number) => {
      for (let i = from; i < from + 8; i++) {
        await guestIn().save({ elements: [{ id: `s${i}` }], appState: {}, files });
        await wait(300);
      }
    };
    await draw({}, 0);
    expect(kept()[0]).toMatch(/"s[56]"/);
    const files = { p: { id: "p", dataURL: `data:image/png;base64,${"A".repeat(1_000_000)}` } };
    await guestIn().save({ elements: [{ id: "big" }], appState: {}, files });
    await wait(500);
    expect(kept()[0]).toContain('"big"');
    await draw(files, 10);
    expect(kept()[0]).toContain('"big"');
    await wait(500);
    expect(kept()[0]).toContain('"s17"');
  }, TIMEOUT);
});

describe("the button of a safe opening, after the person worked", () => {
  const openSafe = async (...tabs: Sent[]) => {
    endedWith(...tabs);
    mark.__MARKDRAW_SAFE_OPENING__ = true;
    await mount([]);
  };
  const giveBack = () => click(button("Open the unsaved text")!);

  it("what they typed stays in its tab and is saved, and the kept text gets a tab of its own", async () => {
    await openSafe(keptText("alpha typed"));
    await openFromTree("alpha.md");
    await toEdit();
    type(" mine");
    await wait(200);
    await giveBack();
    await wait(400);
    expect(tabsOf()).toHaveLength(2);
    const texts = [];
    for (const tab of paneAt(0).querySelectorAll<HTMLElement>(".tab-bar-item")) {
      await click(tab);
      await wait(50);
      texts.push(textIn());
    }
    expect(texts.sort()).toEqual(["alpha mine", "alpha typed"]);
    await wait(1_000);
    // The text that waits for the person did not stop theirs.
    expect(disk.get(`${ONE}/alpha.md`)).toBe("alpha mine");
    await wait(3_000);
    expect(writes).toEqual([`${ONE}/alpha.md`]);
    expect(kept()).toEqual(["alpha typed"]);
  }, TIMEOUT);

  it("the person's newer text is the one that closing the app writes", async () => {
    await openSafe(keptText("alpha typed"));
    await openFromTree("alpha.md");
    await toEdit();
    type(" mine");
    await wait(200);
    await giveBack();
    await emit("tauri://close-requested", null);
    await wait(3_000);
    expect(writes).toEqual([`${ONE}/alpha.md`]);
    expect(disk.get(`${ONE}/alpha.md`)).toBe("alpha mine");
  }, TIMEOUT);

  it("asks when the app itself wrote the file since", async () => {
    await openSafe(keptText("alpha typed"));
    await openFromTree("alpha.md");
    await toEdit();
    type(" new");
    await wait(1_500);
    expect(disk.get(`${ONE}/alpha.md`)).toBe("alpha new");
    await giveBack();
    await wait(400);
    expect(textIn()).toBe("alpha typed");
    expect(asks()).toBe(true);
    await key("s");
    await wait(3_000);
    expect(disk.get(`${ONE}/alpha.md`)).toBe("alpha new");
    expect(asks()).toBe(true);
  }, TIMEOUT);

  it("the drawing that is open shows what came back", async () => {
    disk.set(PLAN, EMPTY);
    await openSafe(keptDrawing());
    await openFromTree("plan.excalidraw");
    expect(drawnIn()).toEqual([]);
    await giveBack();
    await wait(1_000);
    expect(tabsOf()).toEqual(["[plan.excalidraw]"]);
    expect(drawnIn()).toEqual(["box"]);
    expect(writes).toEqual([]);
    await guestIn().save({ elements: [{ id: "box" }, { id: "mine" }] });
    await wait(1_000);
    expect(JSON.parse(disk.get(PLAN)!).elements).toEqual([{ id: "box" }, { id: "mine" }]);
  }, TIMEOUT);

  it.each([["on its way", 100], ["in the file", 1_000]])("a drawing where the person drew keeps theirs, %s, and the kept one opens apart", async (_what, pause) => {
    disk.set(PLAN, EMPTY);
    await openSafe(keptDrawing());
    await openFromTree("plan.excalidraw");
    await guestIn().save({ elements: [{ id: "mine" }] });
    await wait(pause);
    await giveBack();
    await wait(1_000);
    expect(JSON.parse(disk.get(PLAN)!).elements).toEqual([{ id: "mine" }]);
    expect(tabsOf().map((name) => name.replace(/[[\]]/g, "")).sort()).toEqual(["plan (recovered 1).excalidraw", "plan.excalidraw"]);
    await show("plan (recovered 1).excalidraw");
    expect(drawnIn()).toEqual(["box"]);
    expect(kept()).toHaveLength(1);
    await show("plan.excalidraw");
    expect(drawnIn()).toEqual(["mine"]);
    // It is a draft from now on.
    end();
    await comeBack();
    await show("plan (recovered 1).excalidraw");
    expect(drawnIn()).toEqual(["box"]);
  }, TIMEOUT);

  it("the kept drawing that opens apart keeps the grid and the fields of its file", async () => {
    const base = JSON.stringify({
      type: "excalidraw", version: 2, source: "other",
      appState: { gridSize: 20, gridStep: 5, gridModeEnabled: true, viewBackgroundColor: "#eeeeee" },
      "x-program": ["kept"],
    });
    const keptGridded: Sent = {
      key: "drawing",
      place: { kind: "drawing", pane: 0, index: 0, active: true, mode: "preview", tabId: `${ONE}::plan.excalidraw`, rootId: ONE, rootPath: ONE, path: "plan.excalidraw", name: "plan.excalidraw", held: false },
      content: { text: BOX, base },
    };
    disk.set(PLAN, EMPTY);
    await openSafe(keptGridded);
    await openFromTree("plan.excalidraw");
    await guestIn().save({ elements: [{ id: "mine" }] });
    await wait(100);
    await giveBack();
    await wait(1_000);
    expect(tabsOf().map((name) => name.replace(/[[\]]/g, "")).sort()).toEqual(["plan (recovered 1).excalidraw", "plan.excalidraw"]);
    await show("plan (recovered 1).excalidraw");
    expect(drawnIn()).toEqual(["box"]);
    expect(guestIn().drawingData).toMatchObject({
      appState: { gridSize: 20, gridStep: 5, gridModeEnabled: true, viewBackgroundColor: "#eeeeee" },
    });
    // A "Save as" of the draft, with no stroke, has all of it.
    saveDialog = `${ONE}/recovered.excalidraw`;
    await key("s");
    await wait(1_000);
    const savedAs = JSON.parse(disk.get(`${ONE}/recovered.excalidraw`)!);
    expect(savedAs.elements).toEqual([{ id: "box" }]);
    expect(savedAs.appState).toMatchObject({ gridSize: 20, gridStep: 5, gridModeEnabled: true });
    expect(savedAs["x-program"]).toEqual(["kept"]);
  }, TIMEOUT);
});

describe("a page that did not come after an end", () => {
  /** As a reload: the page goes, and the app goes on. */
  const reload = async () => {
    end();
    rust.cameBack = false;
    await comeBack();
  };

  it("starts with nothing when the storage was cleared, and the app forgets the texts", async () => {
    await mount(["alpha.md"]);
    await newDraft("Markdown");
    type("a draft");
    await wait(500);
    expect(kept()).toEqual(["a draft"]);
    end();
    rust.cameBack = false;
    localStorage.clear();
    setOpenRoots([{ id: ONE, path: ONE }]);
    await comeBack();
    expect(tabsOf()).toEqual([]);
    expect(toasts()).toBe("");
    expect(rust.tabs).toEqual([]);
    // What is typed from now on is kept as always.
    await newDraft("Markdown");
    type("another");
    await wait(500);
    expect(kept()).toEqual(["another"]);
    await reload();
    expect(textIn()).toBe("another");
  }, TIMEOUT);

  it("gives the texts back at a reload, and after an end also with the storage cleared", async () => {
    await mount([]);
    await newDraft("Markdown");
    type("a draft");
    await wait(500);
    await reload();
    expect(textIn()).toBe("a draft");
    end();
    localStorage.clear();
    await comeBack();
    expect(textIn()).toBe("a draft");
  }, TIMEOUT);

  it("the mark has no text, and leaves with the last one", async () => {
    const names = () => Object.keys(localStorage).filter((name) => name.includes("unsaved"));
    await mount(["alpha.md"]);
    expect(names()).toEqual([]);
    type(" typed");
    await wait(500);
    expect(names()).toHaveLength(1);
    expect(localStorage.getItem(names()[0]!)).toBe("1");
    await key("s");
    await settle();
    expect(rust.tabs).toEqual([]);
    expect(names()).toEqual([]);
  }, TIMEOUT);

  it("a storage that refuses the mark takes only that reload away", async () => {
    await mount([]);
    vi.stubGlobal("localStorage", new Proxy(localStorage, {
      get(storage, name) {
        const value = Reflect.get(storage, name);
        if (typeof value !== "function") return value;
        return (...args: string[]) => {
          if (name === "setItem" && args[0]!.includes("unsaved")) throw new DOMException("full", "QuotaExceededError");
          return value.apply(storage, args);
        };
      },
    }));
    await newDraft("Markdown");
    type("a draft");
    await wait(500);
    expect(kept()).toEqual(["a draft"]);
    end();
    await comeBack();
    expect(textIn()).toBe("a draft");
    await reload();
    expect(tabsOf()).toEqual([]);
  }, TIMEOUT);
});

describe("two texts of one file in a page with one pane", () => {
  it("get a tab each", async () => {
    endedWith(keptText("alpha left"), keptText("alpha right", { pane: 1 }));
    await mount(["alpha.md"]);
    await wait(3_000);
    expect(tabsOf().sort()).toEqual(["[alpha.md — one]", "alpha.md — one"]);
    const texts = [];
    for (const tab of paneAt(0).querySelectorAll<HTMLElement>(".tab-bar-item")) {
      await click(tab);
      await wait(50);
      texts.push(textIn());
    }
    expect(texts.sort()).toEqual(["alpha left", "alpha right"]);
    expect(kept().sort()).toEqual(["alpha left", "alpha right"]);
    expect(writes).toEqual([]);
  }, TIMEOUT);
});

// MRK-314 part 2 (unsaved-back): the copy of a page that ends places a
// drawing with no tab under the nearest folder that is still open, and
// the pinning of a late drawing counts the name it is getting (`to`).
describe("the copy of a page that ends (MRK-314)", () => {
  const BOX = '{"type":"excalidraw","elements":[{"id":"box"}]}';

  function fakePane(tabs: unknown[]) {
    const pinned: string[] = [];
    return {
      pinned,
      pane: {
        tabs: {
          tabs: () => tabs,
          activeTabId: () => tabs[0]?.id ?? null,
          pinTab: (id: string) => { pinned.push(id); },
        },
        editorContent: () => "",
        savedContent: () => "",
        editorMode: () => "preview" as const,
      },
    };
  }

  function startBack(opts: { waiting: unknown[]; tabs?: unknown[]; isRootOpen?: (id: string) => boolean }) {
    const { pane, pinned } = fakePane(opts.tabs ?? []);
    const dispose = createRoot((d) => {
      createUnsavedBack({
        state: { paneManager: { panes: () => [pane] } } as never,
        rootPathOf: (id: string) => id,
        isRootOpen: opts.isRootOpen ?? (() => true),
        adoptClosedRoot: () => {},
        lookAtReturned: async () => {},
        activateTab: () => {},
        drafts: { isOnDisk: () => false, sceneOf: () => undefined, setScene: () => {}, recoveredPath: (name: string) => `scratch://${name}` },
        drawings: { waiting: () => opts.waiting, giveBack: async () => {}, isDrawnHere: () => false },
        onDrawingError: () => {},
      });
      return d;
    });
    return { dispose, pinned };
  }

  it("places a drawing under the nearest open folder, ignoring one that is not open any more", async () => {
    const { dispose } = startBack({
      waiting: [{ path: `${ONE}/sub/drawing.excalidraw`, to: `${ONE}/closed/drawing.excalidraw`, scene: BOX, seen: EMPTY, late: false }],
      isRootOpen: (id) => id === ONE,
    });
    await wait(600);
    dispose();
    expect(rust.tabs).toHaveLength(1);
    expect(rust.tabs[0]!.place).toMatchObject({ kind: "drawing", rootId: ONE, rootPath: ONE, path: "closed/drawing.excalidraw" });
  });

  it("pins an unpinned tab by the name the file is getting, and leaves a fixed one alone", async () => {
    const tabOf = (id: string, filePath: string, isPinned: boolean) => ({
      id, rootId: ONE, filePath, fileName: filePath.split("/").pop(), editorContent: "", savedContent: "",
      needsLoad: false, held: false, isPinned, editorMode: "preview" as const,
    });
    const { dispose, pinned } = startBack({
      waiting: [{ path: PLAN, to: `${ONE}/renamed.excalidraw`, scene: BOX, seen: EMPTY, late: true }],
      tabs: [tabOf("fixed", "renamed.excalidraw", true), tabOf("loose", "renamed.excalidraw", false)],
    });
    await settle();
    dispose();
    expect(pinned).toEqual(["loose"]);
  });
});
