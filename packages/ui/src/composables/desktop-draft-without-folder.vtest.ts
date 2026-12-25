// MRK-276 — a draft belongs to no folder, so closing the last one leaves it on
// the screen.
//
// The real `App`, mounted: only the system (the disk, the dialogs, the window)
// is simulated. Every step is a gesture of the person: the menus of the tree,
// the palette, the keys and the tab bar.
import { createComponent, flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { setOpenRoots, setTabSession } from "@markdraw/core/tabs.ts";
import type { FSEntry } from "@markdraw/core/types.ts";

const ONE = "/one";
const TWO = "/two";
const LAYOUT = "markdraw-pane-layout";
/** The first import transforms the whole app. */
const TIMEOUT = 60_000;
const MISSING = "No such file or directory (os error 2)";

// happy-dom dispatches `selectionchange` inside the update of a focused editor;
// a real browser queues it. Same guard as lib/dnd-html5-drop.vtest.ts.
document.addEventListener("selectionchange", (event) => event.stopImmediatePropagation(), true);

const invoke = vi.fn<(command: string, args: Record<string, unknown>) => Promise<unknown>>();
let disk: Map<string, string>;
/** The folder the "Open Folder" dialog answers with. */
let pickedFolder: string | null;
/** The answer of the save dialog; a promise keeps it open. */
let saveDialog: Promise<string | null> | string | null;
let callbacks: ((event: unknown) => void)[];
let unmount: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  callbacks = [];
  pickedFolder = null;
  saveDialog = null;
  disk = new Map([[`${ONE}/alpha.md`, "# alpha"], [`${ONE}/beta.md`, "# beta"], [`${TWO}/gamma.md`, "# gamma"]]);
  invoke.mockImplementation(async (command, args) => {
    const path = args?.path as string;
    const inside = () => [...disk.keys()].filter((file) => file.startsWith(`${path}/`));
    switch (command) {
      case "read_dir":
        if (inside().length === 0) throw MISSING;
        return inside().map((file): FSEntry => ({ kind: "file", name: file.slice(path.length + 1), path: file.slice(path.length + 1) }));
      case "read_file":
        if (disk.has(path)) return disk.get(path);
        if (inside().length > 0) throw "Is a directory (os error 21)";
        throw MISSING;
      case "write_file": disk.set(path, args.content as string); return;
      case "open_directory_dialog": return pickedFolder;
      case "save_file_dialog": return saveDialog;
      case "get_startup_args":
      case "ai_mcp_list_servers":
      case "mcp_discover":
      case "skills_discover": return [];
      case "plugin:event|listen": return 1;
      case "plugin:window|is_visible": return true;
    }
  });
  vi.stubGlobal("__TAURI_INTERNALS__", {
    invoke, transformCallback: (callback: (event: unknown) => void) => callbacks.push(callback),
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
  });
  vi.stubGlobal("__TAURI_EVENT_PLUGIN_INTERNALS__", { unregisterListener: vi.fn() });
  vi.stubGlobal("Worker", class {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    postMessage({ id }: { id: number }) {
      queueMicrotask(() => this.onmessage?.({ data: { id, html: "<p>content</p>", error: null } }));
    }
    terminate() {}
    addEventListener() {}
    removeEventListener() {}
  });
});

afterEach(async () => {
  try {
    // Whether a question is open is kept by its module, which the next test shares.
    for (const button of document.querySelectorAll<HTMLElement>('[role="alertdialog"] button')) button.click();
    await settle();
    unmount?.();
    cleanup();
    await settle(3);
    vi.clearAllTimers();
  } finally {
    unmount = undefined;
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    invoke.mockReset();
    vi.restoreAllMocks();
  }
});

async function settle(rounds = 12) {
  for (let i = 0; i < rounds; i++) {
    await vi.advanceTimersByTimeAsync(0);
    flush();
  }
}
async function wait(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
}

const calls = (command: string) => invoke.mock.calls.filter(([name]) => name === command).map(([, args]) => args);
const paneAt = (pane: number) => document.querySelector<HTMLElement>(`[data-pane-index="${pane}"]`);
const shown = (el: Element | null | undefined) => !!el && !el.closest('[hidden], [style*="display: none"]');
const editorOf = (pane: number) => {
  const el = paneAt(pane)?.querySelector<HTMLElement>(".cm-editor");
  return el && shown(el) ? EditorView.findFromDOM(el) : null;
};
const guestOf = (pane: number) => paneAt(pane)?.querySelector("z-frame") as unknown as (HTMLElement & {
  drawingData?: { elements: { id: string }[] };
  save: (scene: { elements: { id: string }[] }) => Promise<unknown>;
}) | null;
const tabName = (el: Element) => el.querySelector(".tab-bar-item-name")!.textContent!.replace(/^Untitled-\d+/, "Draft");
const startScreens = () => document.querySelectorAll(".drop-zone").length;
const dialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]');
const openFolders = () => Array.from(document.querySelectorAll(".workspace-root-name"), (el) => el.textContent);

/** What each pane on the screen shows; the tab in use between brackets. */
const screen = () => Array.from(document.querySelectorAll<HTMLElement>("[data-pane-index]"), (el) => {
  const pane = Number(el.dataset.paneIndex);
  return {
    pane,
    tabs: Array.from(el.querySelectorAll(".tab-bar-item"), (tab) =>
      tab.classList.contains("tab-bar-item-active") ? `[${tabName(tab)}]` : tabName(tab)),
    shows: guestOf(pane)
      ? `drawing: ${guestOf(pane)!.drawingData?.elements.map(({ id }) => id).join() ?? ""}`
      : editorOf(pane) ? `text: ${editorOf(pane)!.state.doc.toString()}`
      : el.querySelector(".empty-state") ? "start screen" : "preview",
  };
});

function key(init: KeyboardEventInit) {
  document.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
  return settle();
}
const ctrl = (value: string, shiftKey = false) => key({ key: value, ctrlKey: true, shiftKey });

function click(el: HTMLElement) {
  fireEvent.pointerDown(el, { button: 0, pointerType: "mouse" });
  fireEvent.pointerUp(el, { button: 0, pointerType: "mouse" });
  fireEvent.click(el);
  return settle();
}

async function answer(label: string) {
  const button = Array.from(dialog()!.querySelectorAll("button")).find((el) => el.textContent?.trim() === label);
  expect(button, `the dialog has a "${label}" button`).toBeDefined();
  button!.click();
  await settle();
}

async function menuItem(label: string) {
  const item = await vi.waitFor(() => {
    flush();
    const found = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((el) => el.textContent?.trim() === label);
    expect(found, `the menu has "${label}"`).toBeDefined();
    return found!;
  });
  await click(item);
}

/** "Close Workspace" in the menu of the folder at `index`. */
async function closeWorkspace(index = 0) {
  await click(document.querySelectorAll<HTMLElement>('[aria-label="Workspace actions"]')[index]!);
  await menuItem("Close Workspace");
  await wait(50);
}
/** "Close All Workspaces" in the menu of the free area, and its question. */
async function closeAll() {
  fireEvent.contextMenu(document.querySelector(".file-tree-list")!);
  await settle();
  await menuItem("Close All Workspaces");
  await answer("Close All");
  await wait(50);
}
async function openFolder(path: string) {
  pickedFolder = path;
  await runCommand("Open Folder");
  await wait(50);
}

async function runCommand(title: string) {
  await ctrl("p", true);
  const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find((el) => el.textContent?.includes(title));
  expect(option, `the palette lists "${title}"`).toBeDefined();
  option!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
  await settle();
}

type Kind = "Markdown" | "AsciiDoc" | "Excalidraw";
async function focusPane(pane: number) {
  fireEvent.mouseDown(paneAt(pane)!);
  await settle();
}
function type(pane: number, text: string) {
  const view = editorOf(pane)!;
  view.dispatch({ changes: { from: view.state.doc.length, insert: text } });
  flush();
}
/** A new draft in the active pane, which is `pane`, holding `content`. */
async function newDraft(pane: number, content: string, kind: Kind = "Markdown") {
  await runCommand(`New Scratch: ${kind}`);
  if (!content) return;
  if (kind === "Excalidraw") {
    await guestOf(pane)!.save({ elements: [{ id: content }] });
    await wait(50);
  } else type(pane, content);
}
async function openFile(pane: number, name: string) {
  await focusPane(pane);
  await click(Array.from(document.querySelectorAll<HTMLElement>(".tree-name")).find((el) => el.textContent === name)!);
  await wait(300);
}

async function mount({ roots = [ONE], panes = 1, active = 0, tabs = [] as string[][] } = {}) {
  localStorage.setItem(LAYOUT, JSON.stringify({ paneCount: panes, activePaneIndex: active }));
  setOpenRoots(roots.map((path) => ({ id: path, path })));
  tabs.forEach((names, pane) => {
    const saved = names.map((name) => ({
      id: `${ONE}::${name}`, filePath: name, rootId: ONE, fileName: name, isPinned: true, editorMode: "edit" as const,
    }));
    if (saved.length > 0) setTabSession({ tabs: saved, activeTabId: saved[0]!.id }, `markdraw-tab-session-pane-${pane}`);
  });
  const { App } = await import("../../../../apps/desktop/src/app.tsx");
  unmount = render(() => createComponent(App, {})).unmount;
  await settle();
  await wait(50);
}

/** Closes the window, as the person does. */
async function quit() {
  const listener = calls("plugin:event|listen").findLast((args) => args.event === "tauri://close-requested")!;
  callbacks[(listener.handler as number) - 1]!({ event: "tauri://close-requested", id: 1, payload: null });
  await wait(3_000);
}

const START = { tabs: [], shows: "start screen" };
const NAMES = { Markdown: "Draft.md", AsciiDoc: "Draft.adoc", Excalidraw: "Draft.excalidraw" };
const storedLayout = () => JSON.parse(localStorage.getItem(LAYOUT)!);
/** The scene the canvas starts from; it is handed to a canvas when it mounts. */
const drawn = (pane: number) => guestOf(pane)!.drawingData!.elements.map(({ id }) => id);

/** Two panes with a file each, and a draft with "typed" in `pane`. */
async function mountWithDraft(pane: number, kind: Kind = "Markdown", content = "typed") {
  await mount({ panes: 2, tabs: [["alpha.md"], ["beta.md"]] });
  await focusPane(pane);
  await newDraft(pane, content, kind);
}

/** The close waits until `resolve`: the list of folders goes to the backend first. */
function holdRegistry() {
  const registry = Promise.withResolvers<void>();
  const system = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (command, args) => {
    if (command === "mcp_set_roots") await registry.promise;
    return system(command, args);
  });
  return registry;
}

describe("a draft when the last folder closes (MRK-276)", () => {
  const places = ["in use", "in the background"] as const;
  const matrix = [0, 1].flatMap((pane) => places.flatMap((place) => [0, 1].flatMap((focus) => [
    { pane, place, focus, kind: "Markdown" as Kind, way: "Close Workspace" },
    { pane, place, focus, kind: "Markdown" as Kind, way: "Close All Workspaces" },
    { pane, place, focus, kind: "AsciiDoc" as Kind, way: "Close Workspace" },
    { pane, place, focus, kind: "Excalidraw" as Kind, way: "Close Workspace" },
  ])));
  it.each(matrix)("$kind, $place, in pane $pane, focus on pane $focus, by $way: it stays on the screen", async ({ pane, place, focus, kind, way }) => {
    await mountWithDraft(pane, kind);
    if (place === "in the background") {
      await click(paneAt(pane)!.querySelector<HTMLElement>(".tab-bar-item")!);
      await wait(300);
    }
    await focusPane(focus);

    await (way === "Close Workspace" ? closeWorkspace() : closeAll());

    const mine = () => screen().find((shownPane) => shownPane.pane === pane);
    const draft = () => {
      expect(mine()).toMatchObject({ tabs: [`[${NAMES[kind]}]`] });
      if (kind === "Excalidraw") expect(guestOf(pane), "the canvas").not.toBeNull();
      else expect(mine()!.shows).toBe("text: typed");
    };
    draft();
    // Pane 1 is where the start screen lives; pane 2 has none of its own.
    expect(screen()).toHaveLength(pane + 1);
    expect(startScreens()).toBe(pane);

    await quit();
    expect(dialog()?.textContent).toContain("Unsaved drafts");
    await answer("Cancel");

    await openFolder(ONE);
    expect(openFolders()).toEqual(["one"]);
    draft();
    expect(screen()).toHaveLength(2);
  }, TIMEOUT);

  it("a drawing keeps its canvas in pane 2, and its scene comes back after the tab was in the background", async () => {
    await mountWithDraft(1, "Excalidraw", "box");
    const canvas = guestOf(1);
    await closeWorkspace();
    expect(guestOf(1)).toBe(canvas);

    await newDraft(1, "text");
    expect(guestOf(1)).toBeNull();
    await click(paneAt(1)!.querySelector<HTMLElement>(".tab-bar-item")!);
    await wait(50);
    expect(drawn(1)).toEqual(["box"]);
  }, TIMEOUT);

  it.each([0, 1])("the person types on in pane %i while the folder closes: same editor, focus and undo", async (pane) => {
    await mountWithDraft(pane);
    const view = editorOf(pane)!;
    const registry = holdRegistry();
    await closeWorkspace();
    expect(openFolders(), "the close still waits").toEqual(["one"]);
    view.focus();
    type(pane, " during");
    registry.resolve();
    await wait(50);

    expect(document.querySelector(".workspace-root-name")).toBeNull();
    expect(editorOf(pane)).toBe(view);
    expect(view.hasFocus).toBe(true);
    type(pane, " after");
    expect(screen().find((shownPane) => shownPane.pane === pane)).toEqual({ pane, tabs: ["[Draft.md]"], shows: "text: typed during after" });
    undo(view);
    expect(view.state.doc.toString()).not.toContain("after");
  }, TIMEOUT);

  // The pane in use may be the one that leaves the screen: the keys follow the draft.
  it.each([
    { pane: 0, focus: 0 }, { pane: 0, focus: 1 }, { pane: 1, focus: 1 },
  ])("Ctrl+S and Ctrl+W act on the draft of pane $pane after a close with the focus on pane $focus", async ({ pane, focus }) => {
    await mountWithDraft(pane);
    await focusPane(focus);
    await closeWorkspace();

    await ctrl("w");
    expect(dialog()?.textContent).toContain("Save draft?");
    await answer("Cancel");
    expect(screen().find((shownPane) => shownPane.pane === pane)).toEqual({ pane, tabs: ["[Draft.md]"], shows: "text: typed" });

    saveDialog = `${TWO}/kept.md`;
    await ctrl("s");
    await wait(300);
    expect(disk.get(`${TWO}/kept.md`)).toBe("typed");
    expect(openFolders()).toEqual(["two"]);
    expect(screen()[pane]).toMatchObject({ pane, tabs: ["[kept.md]"] });
  }, TIMEOUT);

  it.each([0, 1])("the folder closes while the save dialog of the draft in pane %i is open", async (pane) => {
    await mountWithDraft(pane);
    const picked = Promise.withResolvers<string | null>();
    saveDialog = picked.promise;
    await ctrl("s");
    expect(calls("save_file_dialog")).toHaveLength(1);
    await closeWorkspace();
    expect(screen()[pane]).toEqual({ pane, tabs: ["[Draft.md]"], shows: "text: typed" });

    picked.resolve(null);
    await settle();
    expect(screen()[pane]).toEqual({ pane, tabs: ["[Draft.md]"], shows: "text: typed" });
    expect(calls("write_file")).toEqual([]);

    const again = Promise.withResolvers<string | null>();
    saveDialog = again.promise;
    await ctrl("s");
    again.resolve(`${TWO}/kept.md`);
    await wait(300);
    expect(disk.get(`${TWO}/kept.md`)).toBe("typed");
    expect(screen()[pane]).toMatchObject({ pane, tabs: ["[kept.md]"] });
  }, TIMEOUT);

  it("discarded with no folder, the draft of pane 2 leaves one start screen, and Ctrl+Shift+T brings its text back", async () => {
    await mountWithDraft(1);
    await closeWorkspace();
    await ctrl("w");
    await answer("Discard");
    expect(screen()).toEqual([{ pane: 0, ...START }]);

    await ctrl("t", true);
    expect(screen()).toEqual([{ pane: 0, ...START }, { pane: 1, tabs: ["[Draft.md]"], shows: "text: typed" }]);
  }, TIMEOUT);

  it("a draft with no text stays too, and Quit does not ask about it", async () => {
    await mountWithDraft(1, "Markdown", "");
    await closeWorkspace();
    expect(screen()).toEqual([{ pane: 0, ...START }, { pane: 1, tabs: ["[Draft.md]"], shows: "text: " }]);
    await quit();
    expect(dialog()).toBeNull();
    expect(calls("plugin:process|exit")).toHaveLength(1);
  }, TIMEOUT);

  it.each([0, 1])("takes the place of the New Tab in use in pane %i", async (pane) => {
    await mountWithDraft(pane);
    await ctrl("t");
    expect(screen()[pane]).toMatchObject({ tabs: expect.arrayContaining(["Draft.md", "[New Tab]"]), shows: "start screen" });
    await closeWorkspace();
    expect(screen()[pane]).toEqual({ pane, tabs: ["[Draft.md]"], shows: "text: typed" });
  }, TIMEOUT);

  it("takes the place of a New Tab in the pane that is not in use, which Ctrl+Shift+T does not bring back", async () => {
    await mountWithDraft(1);
    await ctrl("t");
    await focusPane(0);
    await closeWorkspace();
    expect(screen()).toEqual([{ pane: 0, ...START }, { pane: 1, tabs: ["[Draft.md]"], shows: "text: typed" }]);
    // Each pane has its own history; more times than it has closed tabs.
    await focusPane(1);
    for (let i = 0; i < 4; i++) await ctrl("t", true);
    expect(screen().flatMap(({ tabs }) => tabs).filter((name) => name.includes("New Tab"))).toEqual([]);
  }, TIMEOUT);

  it("takes the place of the New Tab also when a file was opened while the folder was closing", async () => {
    await mountWithDraft(0);
    const registry = holdRegistry();
    await closeWorkspace();
    await openFile(0, "beta.md");
    const draft = Array.from(paneAt(0)!.querySelectorAll<HTMLElement>(".tab-bar-item")).find((el) => tabName(el) === "Draft.md")!;
    await click(draft);
    await ctrl("t");
    expect(screen()[0]!.tabs).toEqual(["Draft.md", "[New Tab]", "beta.md"]);
    registry.resolve();
    await wait(50);
    expect(screen()).toEqual([{ pane: 0, tabs: ["[Draft.md]"], shows: "text: typed" }]);
  }, TIMEOUT);

  it("leaves the New Tab in use while another folder is open", async () => {
    await mount({ roots: [ONE, TWO], tabs: [["alpha.md"]] });
    await newDraft(0, "typed");
    await ctrl("t");
    await closeWorkspace(0);
    expect(openFolders()).toEqual(["two"]);
    expect(screen()).toEqual([{ pane: 0, tabs: ["Draft.md", "[New Tab]"], shows: "start screen" }]);
  }, TIMEOUT);

  it("stays when the folder is gone from the disk, and when that folder is closed", async () => {
    await mountWithDraft(1);
    disk.clear();
    const listener = calls("plugin:event|listen").findLast((args) => args.event === "fs-tree-change")!;
    callbacks[(listener.handler as number) - 1]!({ event: "fs-tree-change", id: 1, payload: { paths: [ONE] } });
    await wait(1_000);
    expect(openFolders()).toEqual(["one"]);
    expect(screen()[1]).toEqual({ pane: 1, tabs: ["beta.md", "[Draft.md]"], shows: "text: typed" });
    await closeWorkspace();
    expect(screen()).toEqual([{ pane: 0, ...START }, { pane: 1, tabs: ["[Draft.md]"], shows: "text: typed" }]);
  }, TIMEOUT);

  it("an unsaved file of the folder is asked about, and only it leaves", async () => {
    await mountWithDraft(1);
    await openFile(0, "alpha.md");
    await click(Array.from(document.querySelectorAll<HTMLElement>('[role="tab"]'))
      .find((el) => (el.getAttribute("aria-label") ?? el.textContent)?.trim() === "Edit")!);
    type(0, " unsaved");
    await closeWorkspace();
    expect(dialog()?.textContent).toContain("alpha.md");
    expect(dialog()?.textContent).not.toContain("Untitled");
    await answer("Discard");
    await wait(50);
    expect(disk.get(`${ONE}/alpha.md`)).toBe("# alpha");
    expect(screen()).toEqual([{ pane: 0, ...START }, { pane: 1, tabs: ["[Draft.md]"], shows: "text: typed" }]);
  }, TIMEOUT);
});

describe("two panes with no folder (MRK-276)", () => {
  it.each([[["alpha.md"], ["beta.md"]], [["alpha.md"], []]])("without a document in pane 2 there is one start screen: %j", async (...tabs) => {
    await mount({ panes: 2, active: 1, tabs });
    await closeWorkspace();
    expect(screen()).toEqual([{ pane: 0, ...START }]);
    await openFolder(ONE);
    expect(screen()).toHaveLength(2);
  }, TIMEOUT);

  it("a file tab of the closed folder brought back in pane 2 is no document: one start screen", async () => {
    await mount({ panes: 2, active: 1, tabs: [[], ["beta.md"]] });
    await closeWorkspace();
    await ctrl("t", true);
    expect(startScreens()).toBe(1);
  }, TIMEOUT);

  it("the app starts with no folder: one start screen, the saved split untouched, and a new draft is on the screen", async () => {
    await mount({ roots: [], panes: 2, active: 1 });
    expect(screen()).toEqual([{ pane: 0, ...START }]);
    expect(storedLayout()).toEqual({ paneCount: 2, activePaneIndex: 1 });
    // The split nobody sees is not closed by its key.
    await ctrl("\\");
    expect(storedLayout()).toEqual({ paneCount: 2, activePaneIndex: 1 });

    await newDraft(1, "typed");
    expect(screen()).toContainEqual({ pane: 1, tabs: ["[Draft.md]"], shows: "text: typed" });
    expect(startScreens()).toBe(1);
  }, TIMEOUT);

  it("closing the split moves the draft to the empty pane 1, in use", async () => {
    await mountWithDraft(1);
    await closeWorkspace();
    await ctrl("\\");
    expect(screen()).toEqual([{ pane: 0, tabs: ["[Draft.md]"], shows: "text: typed" }]);
    type(0, " on");
    await ctrl("s");
    expect(calls("save_file_dialog")).toHaveLength(1);
    expect(screen()[0]!.shows).toBe("text: typed on");
  }, TIMEOUT);

  it("closing the split with a New Tab in use over the draft shows the draft", async () => {
    await mountWithDraft(1);
    await closeWorkspace();
    await ctrl("t");
    await ctrl("\\");
    expect(screen()).toEqual([{ pane: 0, tabs: ["[Draft.md]"], shows: "text: typed" }]);
  }, TIMEOUT);

  it("closing the split over an empty tab of pane 1 shows the draft", async () => {
    await mountWithDraft(1);
    await closeWorkspace();
    await focusPane(0);
    await ctrl("t");
    expect(screen()[0]).toEqual({ pane: 0, tabs: ["[New Tab]"], shows: "start screen" });
    await ctrl("\\");
    expect(screen()).toEqual([{ pane: 0, tabs: expect.arrayContaining(["[Draft.md]"]), shows: "text: typed" }]);
  }, TIMEOUT);

  it("closing the split over an empty tab of pane 1 shows the draft of pane 2, also with a draft behind that tab", async () => {
    await mountWithDraft(1, "Markdown", "second");
    await focusPane(0);
    await newDraft(0, "first");
    await closeWorkspace();
    await ctrl("t");
    expect(screen().map(({ shows }) => shows)).toEqual(["start screen", "text: second"]);
    await ctrl("\\");
    expect(screen().map(({ shows }) => shows)).toEqual(["text: second"]);
  }, TIMEOUT);

  it("closing the split over a file tab of the closed folder brought back in pane 1 shows the draft", async () => {
    await mountWithDraft(1);
    await closeWorkspace();
    await focusPane(0);
    await ctrl("t", true);
    expect(screen()[0]!.tabs).toEqual(["[alpha.md]"]);
    await ctrl("\\");
    expect(screen()).toEqual([{ pane: 0, tabs: expect.arrayContaining(["[Draft.md]"]), shows: "text: typed" }]);
  }, TIMEOUT);

  it("a New Tab alone in pane 2 is no document: one start screen", async () => {
    await mountWithDraft(1, "Markdown", "");
    await closeWorkspace();
    await ctrl("t");
    expect(screen()[1]).toEqual({ pane: 1, tabs: ["Draft.md", "[New Tab]"], shows: "start screen" });
    await click(paneAt(1)!.querySelector<HTMLElement>(".tab-bar-item-close")!);
    expect(screen()).toEqual([{ pane: 0, ...START }]);
  }, TIMEOUT);

  it("closing the split keeps the draft pane 1 already shows, and the other behind it", async () => {
    await mountWithDraft(1, "Markdown", "second");
    await focusPane(0);
    await newDraft(0, "first");
    await closeWorkspace();
    expect(screen().map(({ shows }) => shows)).toEqual(["text: first", "text: second"]);
    await ctrl("\\");
    expect(screen()).toEqual([{ pane: 0, tabs: ["[Draft.md]", "Draft.md"], shows: "text: first" }]);
    await click(paneAt(0)!.querySelectorAll<HTMLElement>(".tab-bar-item")[1]!);
    expect(screen()[0]!.shows).toBe("text: second");
  }, TIMEOUT);
});
