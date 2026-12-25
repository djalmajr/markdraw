// MRK-300 — the unsaved text comes back when the page that had it ended by itself.
//
// The real `App`, mounted: only the system is simulated, with the memory of the
// Rust process, which outlives the pages (src-tauri/src/unsaved_text.rs has its own
// tests). What this does not prove: that a real page process that ends leaves the
// list as it was, and that WebKit loads the page again.
import { createComponent, flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { EditorView } from "@codemirror/view";
import { toast } from "@ui-sdk/solid/toast";
import { setOpenRoots, setTabSession } from "@markdraw/core/tabs.ts";
import type { FSEntry } from "@markdraw/core/types.ts";
import { drawingFiles } from "../../../../apps/desktop/src/components/drawing-files.ts";

const ONE = "/one";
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
let rust: { page: number; cameBack: boolean; tabs: Sent[]; off: boolean; lists: Sent[][] };
/** Holds the answer to a command. */
let hold: ((command: string, args: Record<string, unknown>) => Promise<unknown> | undefined) | undefined;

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
      return rust.tabs.length === tabs.length;
    }
    case "read_dir":
      if (inside().length === 0) throw MISSING;
      return inside().map((file): FSEntry => ({ kind: "file", name: file.slice(path.length + 1), path: file.slice(path.length + 1) }));
    case "read_file":
      if (disk.has(path)) return disk.get(path);
      throw inside().length > 0 ? "Is a directory (os error 21)" : MISSING;
    case "write_file":
      disk.set(path, args.content as string);
      writes.push(path);
      return;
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
  rust = { page: 0, cameBack: false, tabs: [], off: false, lists: [] };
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
    for (const { path } of drawingFiles.waiting()) drawingFiles.replaced(path);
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
  for (const { path } of drawingFiles.waiting()) drawingFiles.replaced(path);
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
    ["is not unsaved when the file already has it", '{"type":"excalidraw","elements":[{"id":"box"}]}', false, 0],
  ])("a drawing of a file %s", async (_what, now, asks, count) => {
    const path = `${ONE}/plan.excalidraw`;
    disk.set(path, '{"type":"excalidraw","elements":[]}');
    rust.tabs = [{
      key: "k",
      place: { kind: "drawing", pane: 0, index: 0, active: true, mode: "preview", tabId: `${ONE}::plan.excalidraw`, rootId: ONE, rootPath: ONE, path: "plan.excalidraw", name: "plan.excalidraw", held: false },
      content: { text: '{"type":"excalidraw","elements":[{"id":"box"}]}', base: disk.get(path)! },
    }];
    disk.set(path, now);
    await mount(["plan.excalidraw"]);
    expect(drawnIn()).toEqual(["box"]);
    expect(button("Use the one on disk", paneAt(0)) !== undefined).toBe(asks);
    await wait(3_000);
    expect(rust.tabs).toHaveLength(count);
    expect(writes).toEqual([]);
  }, TIMEOUT);

  it("a drawing whose file is gone is on the screen, and Save makes the file again", async () => {
    const path = `${ONE}/plan.excalidraw`;
    disk.set(path, '{"type":"excalidraw","elements":[]}');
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
    expect(JSON.parse(disk.get(path)!).elements).toEqual([{ id: "box" }]);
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
    rust.tabs = [{ key: "k", place, content: { text: "from before", base: "" } }];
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
