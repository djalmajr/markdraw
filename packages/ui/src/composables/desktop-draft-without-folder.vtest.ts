// MRK-276 — a draft belongs to no folder, so closing the last one leaves it on
// the screen. MRK-278 — so does a file whose text was typed while its folder was
// closing. MRK-277 — how the split closes, with a folder and without one.
// MRK-273 and MRK-275 — what is left of a draft once a file has its text.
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
    invoke, convertFileSrc: (path: string) => `asset://${path}`, transformCallback: (callback: (event: unknown) => void) => callbacks.push(callback),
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

/** The mode buttons act on the pane in use. */
async function toEdit() {
  await click(Array.from(document.querySelectorAll<HTMLElement>('[role="tab"]'))
    .find((el) => (el.getAttribute("aria-label") ?? el.textContent)?.trim() === "Edit")!);
  await wait(300);
}
async function inUse(pane: number, name: string) {
  await focusPane(pane);
  await click(Array.from(paneAt(pane)!.querySelectorAll<HTMLElement>(".tab-bar-item")).find((el) => tabName(el) === name)!);
  await wait(300);
}
/** Closes the only folder, and types in these files before the close ends. */
async function typeWhileClosing(...files: { pane: number; name: string; text: string }[]) {
  const registry = holdRegistry();
  await closeWorkspace();
  for (const { pane, name, text } of files) {
    await openFile(pane, name);
    await toEdit();
    type(pane, text);
  }
  registry.resolve();
  await wait(50);
  expect(openFolders()).toEqual([]);
}
const notice = (pane: number) => paneAt(pane)?.querySelector<HTMLElement>('[data-slot="pane-notice"]') ?? null;
async function choose(pane: number, label: string) {
  await click(Array.from(notice(pane)!.querySelectorAll<HTMLElement>("button")).find((el) => el.textContent?.trim() === label)!);
  await wait(50);
}
const alphaText = () => disk.get(`${ONE}/alpha.md`);

describe("text typed in a file while its folder closes (MRK-278)", () => {
  const typed = { pane: 0, name: "alpha.md", text: " unsaved" };
  const TEXT = "# alpha unsaved";

  it("shows again after another tab, takes more text, and Ctrl+S writes it to the same file", async () => {
    await mountWithDraft(0);
    await typeWhileClosing(typed);
    await inUse(0, "Draft.md");
    expect(screen()[0]!.shows).toBe("text: typed");
    await inUse(0, "alpha.md");
    expect(screen()[0]!.shows).toBe(`text: ${TEXT}`);

    type(0, " more");
    await wait(3_000);
    expect(alphaText(), "only the person saves in a closed folder").toBe("# alpha");
    await ctrl("s");
    await wait(50);
    expect(calls("write_file")).toEqual([{ path: `${ONE}/alpha.md`, content: `${TEXT} more` }]);
    expect(openFolders()).toEqual([]);
    expect(notice(0)).toBeNull();

    // Saved, its text is still what the tab has.
    await inUse(0, "Draft.md");
    await inUse(0, "alpha.md");
    expect(screen()[0]!.shows).toBe(`text: ${TEXT} more`);
    await ctrl("w");
    expect(dialog(), "nothing to ask about").toBeNull();
    expect(screen()[0]!.tabs).toEqual(["[Draft.md]"]);
  }, TIMEOUT);

  it("also while another folder is open", async () => {
    await mount({ roots: [ONE, TWO], tabs: [["alpha.md"]] });
    await newDraft(0, "typed");
    const registry = holdRegistry();
    await closeWorkspace(0);
    await openFile(0, "alpha.md");
    await toEdit();
    type(0, " unsaved");
    registry.resolve();
    await wait(50);
    expect(openFolders()).toEqual(["two"]);
    await inUse(0, "Draft.md");
    await inUse(0, "alpha.md");
    expect(screen()[0]!.shows).toBe(`text: ${TEXT}`);
    await ctrl("s");
    await wait(50);
    expect(alphaText()).toBe(TEXT);
  }, TIMEOUT);

  it.each([
    { label: "Save and close", after: TEXT, tabs: ["[Draft.md]"] },
    { label: "Discard", after: "# alpha", tabs: ["[Draft.md]"] },
    { label: "Cancel", after: "# alpha", tabs: ["Draft.md", "[alpha.md]"] },
  ])("Ctrl+W asks, and $label does what it says", async ({ label, after, tabs }) => {
    await mountWithDraft(0);
    await typeWhileClosing(typed);
    await ctrl("w");
    expect(dialog()?.textContent).toContain("alpha.md");
    await answer(label);
    await wait(50);
    expect(alphaText()).toBe(after);
    expect(screen()[0]!.tabs).toEqual(tabs);
  }, TIMEOUT);

  it.each([
    { label: "Keep my text", after: TEXT },
    { label: "Use the one on disk", after: "# somebody" },
  ])("Ctrl+S does not replace what somebody wrote meanwhile: $label", async ({ label, after }) => {
    await mount({ tabs: [["alpha.md"]] });
    await typeWhileClosing(typed);
    disk.set(`${ONE}/alpha.md`, "# somebody");
    await ctrl("s");
    await wait(50);
    expect(alphaText()).toBe("# somebody");
    expect(notice(0)?.textContent).toContain("alpha.md");
    expect(screen()[0]!.shows).toBe(`text: ${TEXT}`);
    await choose(0, label);
    expect(alphaText()).toBe(after);
    expect(screen()[0]!.shows).toBe(`text: ${after}`);
    expect(notice(0)).toBeNull();
  }, TIMEOUT);

  it("Ctrl+S makes the file again when it was deleted or renamed meanwhile", async () => {
    await mount({ tabs: [["alpha.md"]] });
    await typeWhileClosing(typed);
    disk.delete(`${ONE}/alpha.md`);
    disk.set(`${ONE}/renamed.md`, "# alpha");
    await ctrl("s");
    await wait(50);
    expect(alphaText()).toBe(TEXT);
    expect(disk.get(`${ONE}/renamed.md`)).toBe("# alpha");
  }, TIMEOUT);

  it.each(["in use", "in the background"])("the autosave goes on when the folder opens again, twice, with the tab %s", async (place) => {
    await mountWithDraft(0);
    let text = "# alpha";
    for (const round of [" one", " two"]) {
      await typeWhileClosing({ pane: 0, name: "alpha.md", text: round });
      text += round;
      if (place === "in the background") await inUse(0, "Draft.md");
      await wait(3_000);
      expect(alphaText()).not.toBe(text);
      await openFolder(ONE);
      await wait(1_500);
      expect(alphaText()).toBe(text);
      expect(notice(0)).toBeNull();
      await inUse(0, "alpha.md");
      expect(screen()[0]).toMatchObject({ tabs: expect.arrayContaining(["[alpha.md]"]), shows: `text: ${text}` });
    }
    type(0, " end");
    await wait(1_500);
    expect(alphaText()).toBe(`${text} end`);
  }, TIMEOUT);

  it("a file that changed meanwhile shows its notice when the folder opens again, and is not replaced", async () => {
    await mount({ tabs: [["alpha.md"]] });
    await typeWhileClosing(typed);
    disk.set(`${ONE}/alpha.md`, "# somebody");
    await openFolder(ONE);
    expect(notice(0)?.textContent, "at once").toContain("alpha.md");
    await wait(3_000);
    expect(alphaText()).toBe("# somebody");
    expect(screen()[0]!.shows).toBe(`text: ${TEXT}`);
  }, TIMEOUT);

  it("a saved text that is old when the folder opens again gives way to the one on the disk", async () => {
    await mount({ tabs: [["alpha.md"]] });
    await typeWhileClosing(typed);
    await ctrl("s");
    await wait(50);
    disk.set(`${ONE}/alpha.md`, "# somebody");
    await openFolder(ONE);
    await wait(300);
    expect(notice(0)).toBeNull();
    expect(screen()[0]!.shows).toBe("text: # somebody");
  }, TIMEOUT);

  it("two files, one in each pane: each keeps its own text and its own file, also in one pane", async () => {
    await mountWithDraft(1);
    await typeWhileClosing(typed, { pane: 1, name: "beta.md", text: " second" });
    await inUse(1, "Draft.md");
    await inUse(1, "beta.md");
    expect(screen().map(({ shows }) => shows)).toEqual([`text: ${TEXT}`, "text: # beta second"]);
    await ctrl("s");
    await wait(50);
    expect([alphaText(), disk.get(`${ONE}/beta.md`)]).toEqual(["# alpha", "# beta second"]);

    await ctrl("\\");
    await wait(50);
    expect(screen()).toEqual([{ pane: 0, tabs: ["[alpha.md]", "Draft.md", "beta.md"], shows: `text: ${TEXT}` }]);
    await inUse(0, "beta.md");
    expect(screen()[0]!.shows).toBe("text: # beta second");
    await openFolder(ONE);
    await wait(1_500);
    expect(alphaText()).toBe(TEXT);
  }, TIMEOUT);

  it("Quit asks while the folder is closed, and has nothing to ask once the text is in the file", async () => {
    await mount({ tabs: [["alpha.md"]] });
    await typeWhileClosing(typed);
    await quit();
    expect(dialog()?.textContent).toContain("alpha.md");
    expect(alphaText()).toBe("# alpha");
    await answer("Cancel");
    expect(screen()[0]!.shows).toBe(`text: ${TEXT}`);
    await ctrl("s");
    await wait(50);
    await quit();
    expect(dialog()).toBeNull();
    expect(calls("plugin:process|exit")).toHaveLength(1);
  }, TIMEOUT);

  it.each([
    { state: "deleted", change: () => disk.delete(`${ONE}/alpha.md`), left: undefined, reopened: false },
    { state: "renamed", change: () => { disk.delete(`${ONE}/alpha.md`); disk.set(`${ONE}/new.md`, "# alpha"); }, left: undefined, reopened: false },
    { state: "changed", change: () => disk.set(`${ONE}/alpha.md`, "# somebody"), left: "# somebody", reopened: false },
    { state: "changed", change: () => disk.set(`${ONE}/alpha.md`, "# somebody"), left: "# somebody", reopened: true },
  ])("Quit names the file $state while its folder was closed, and Cancel keeps the text (open again: $reopened)", async ({ change, left, reopened }) => {
    await mount({ tabs: [["alpha.md"]] });
    await typeWhileClosing(typed);
    change();
    if (reopened) await openFolder(ONE);
    await quit();
    expect(dialog()?.textContent).toContain("alpha.md");
    await answer("Cancel");
    expect(alphaText()).toBe(left);
    expect(calls("plugin:process|exit")).toEqual([]);
    expect(screen()[0]!.shows).toBe(`text: ${TEXT}`);
  }, TIMEOUT);

  it("Quit names both files, one in each pane", async () => {
    await mount({ panes: 2, tabs: [["alpha.md"], ["beta.md"]] });
    await typeWhileClosing(typed, { pane: 1, name: "beta.md", text: " second" });
    await quit();
    expect(dialog()?.textContent).toContain("alpha.md");
    expect(dialog()?.textContent).toContain("beta.md");
    expect(calls("write_file")).toEqual([]);
  }, TIMEOUT);

  it("the file deleted meanwhile is made again by the autosave when the folder opens", async () => {
    await mount({ tabs: [["alpha.md"]] });
    await typeWhileClosing(typed);
    disk.delete(`${ONE}/alpha.md`);
    await openFolder(ONE);
    expect(screen()[0]!.shows).toBe(`text: ${TEXT}`);
    await wait(1_500);
    expect(alphaText()).toBe(TEXT);
  }, TIMEOUT);

  it("Quit writes the text by itself when the folder is open again", async () => {
    await mount({ tabs: [["alpha.md"]] });
    await typeWhileClosing(typed);
    await openFolder(ONE);
    await quit();
    expect(dialog()).toBeNull();
    expect(alphaText()).toBe(TEXT);
  }, TIMEOUT);

  it.each(["ends", "fails"])("a save that %s after the folder closed is told as any other", async (how) => {
    await mount({ tabs: [["alpha.md"]] });
    const write = Promise.withResolvers<void>();
    const system = invoke.getMockImplementation()!;
    let held = true;
    invoke.mockImplementation(async (command, args) => {
      if (command === "write_file" && held) { held = false; await write.promise; }
      return system(command, args);
    });
    const registry = holdRegistry();
    await closeWorkspace();
    await openFile(0, "alpha.md");
    await toEdit();
    type(0, " unsaved");
    await wait(1_200);
    expect(calls("write_file"), "the autosave began").toHaveLength(1);
    type(0, " more");
    registry.resolve();
    await wait(50);
    expect(openFolders()).toEqual([]);
    if (how === "ends") write.resolve();
    else write.reject("No space left on device (os error 28)");
    await wait(50);
    expect(screen()[0]!.shows).toBe(`text: ${TEXT} more`);
    if (how === "ends") {
      expect(notice(0)).toBeNull();
      expect(alphaText()).toBe(TEXT);
      await ctrl("s");
      await wait(50);
    } else {
      expect(notice(0)?.textContent).toContain("no space left");
      await choose(0, "Try again");
    }
    expect(alphaText()).toBe(`${TEXT} more`);
    expect(notice(0)).toBeNull();
  }, TIMEOUT);

  it("a save that fails is told, and \"Save a copy…\" over the same file is that save", async () => {
    await mount({ tabs: [["alpha.md"]] });
    await typeWhileClosing(typed);
    const system = invoke.getMockImplementation()!;
    let full = true;
    invoke.mockImplementation(async (command, args) => {
      if (command === "write_file" && full) throw "No space left on device (os error 28)";
      return system(command, args);
    });
    await ctrl("s");
    await wait(50);
    expect(notice(0)?.textContent).toContain("no space left");
    full = false;
    saveDialog = `${ONE}/alpha.md`;
    await choose(0, "Save a copy…");
    expect(alphaText()).toBe(TEXT);
    expect(notice(0)).toBeNull();
    await ctrl("w");
    expect(dialog(), "nothing is unsaved").toBeNull();
  }, TIMEOUT);

  describe("the same file through the parent folder", () => {
    const SUB = `${ONE}/sub`;
    const FILE = `${SUB}/deep.md`;
    /** `/one` stays open; the text was typed in the tab of `/one/sub`. */
    async function closeSub() {
      disk.set(FILE, "# deep");
      await mount({ roots: [ONE, SUB] });
      const registry = holdRegistry();
      await closeWorkspace(1);
      await openFile(0, "deep.md");
      await toEdit();
      type(0, " mine");
      registry.resolve();
      await wait(50);
      expect(openFolders()).toEqual(["one"]);
    }

    it("a text saved there meanwhile is not replaced by Ctrl+S: the notice asks", async () => {
      await closeSub();
      await openFile(0, "sub/deep.md");
      await toEdit();
      type(0, " theirs");
      await wait(1_500);
      expect(disk.get(FILE)).toBe("# deep theirs");
      await click(paneAt(0)!.querySelector<HTMLElement>(".tab-bar-item")!);
      await wait(300);
      expect(screen()[0]!.shows).toBe("text: # deep mine");
      await ctrl("s");
      await wait(50);
      expect(disk.get(FILE)).toBe("# deep theirs");
      expect(notice(0)?.textContent).toContain("deep.md");
    }, TIMEOUT);

    it("Quit asks about it", async () => {
      await closeSub();
      await quit();
      expect(dialog()?.textContent).toContain("deep.md");
      expect(disk.get(FILE)).toBe("# deep");
    }, TIMEOUT);

    it("the file moved to the Trash there: the tab says so, and \"Save it again\" makes it", async () => {
      await closeSub();
      const system = invoke.getMockImplementation()!;
      invoke.mockImplementation(async (command, args) => {
        if (command === "trash_path") return void disk.delete(`${args.root}/${args.relative}`);
        return system(command, args);
      });
      fireEvent.contextMenu(Array.from(document.querySelectorAll<HTMLElement>(".tree-name")).find((el) => el.textContent === "sub/deep.md")!.closest(".tree-item")!);
      await settle();
      // The item has its key beside the name.
      await menuItem("Move to TrashDel");
      await answer("Move to Trash");
      await wait(300);
      expect(disk.has(FILE)).toBe(false);
      expect(screen()[0]!.shows).toBe("text: # deep mine");
      expect(notice(0)?.textContent).toContain("was moved to the Trash");
      await choose(0, "Save it again");
      expect(disk.get(FILE)).toBe("# deep mine");
      expect(notice(0)).toBeNull();
    }, TIMEOUT);

    it("the text saved by Ctrl+S is what the tab of the parent folder reads", async () => {
      await closeSub();
      await ctrl("s");
      await wait(50);
      await openFile(0, "sub/deep.md");
      await toEdit();
      expect(screen()[0]!.shows).toBe("text: # deep mine");
    }, TIMEOUT);
  });
});

describe("closing the split (MRK-277)", () => {
  const ways = {
    key: () => ctrl("\\"),
    button: () => click(document.querySelector<HTMLElement>('[aria-label="Split editor"]')!),
    command: () => runCommand("Split Editor"),
  };
  const everyWay = (Object.keys(ways) as (keyof typeof ways)[]).map((way) => ({ way }));

  it.each(everyWay)("with no folder, by the $way, the draft of pane 2 comes to the empty pane 1", async ({ way }) => {
    await mountWithDraft(1);
    await closeWorkspace();
    expect(screen()).toHaveLength(2);
    await ways[way]();
    await wait(50);
    expect(screen()).toEqual([{ pane: 0, tabs: ["[Draft.md]"], shows: "text: typed" }]);
    expect(document.querySelector('[aria-label="Split editor"]'), "one pane and no folder: no button").toBeNull();
  }, TIMEOUT);

  it.each(everyWay.flatMap(({ way }) => [{ way, left: "empty" }, { way, left: "on an empty tab" }]))(
    "with a folder open, by the $way, pane 1 $left: it shows what pane 2 was showing", async ({ way, left }) => {
      await mount({ panes: 2, tabs: [[], ["beta.md"]] });
      await focusPane(1);
      await newDraft(1, "typed");
      if (left === "on an empty tab") {
        await focusPane(0);
        await ctrl("t");
      }
      expect(screen()[0]!.shows).toBe("start screen");
      await ways[way]();
      await wait(50);
      expect(screen()).toEqual([{ pane: 0, tabs: expect.arrayContaining(["beta.md", "[Draft.md]"]), shows: "text: typed" }]);
      expect(openFolders()).toEqual(["one"]);
      // And it opens again, empty.
      await ways[way]();
      await wait(50);
      expect(screen()).toHaveLength(2);
      expect(screen()[1]!.tabs).toEqual([]);
    }, TIMEOUT);

  it("with a folder open, a document of pane 2 comes too, and the one behind an empty tab of pane 1 stays there", async () => {
    await mount({ panes: 2, tabs: [["alpha.md"], ["beta.md"]] });
    await focusPane(1);
    await toEdit();
    await focusPane(0);
    await ctrl("t");
    await ctrl("\\");
    await wait(300);
    expect(screen()).toEqual([{ pane: 0, tabs: ["alpha.md", "New Tab", "[beta.md]"], shows: "text: # beta" }]);
  }, TIMEOUT);

  it("of one file with two texts, it shows the one pane 2 was showing", async () => {
    await mountWithDraft(0);
    await typeWhileClosing({ pane: 0, name: "alpha.md", text: " left" }, { pane: 1, name: "alpha.md", text: " right" });
    await focusPane(0);
    await ctrl("t");
    await ctrl("\\");
    await wait(50);
    expect(screen()[0]!.shows).toBe("text: # alpha right");
  }, TIMEOUT);

  it.each(["shown", "still being read"])("pane 1 with a document %s keeps it on the screen", async (state) => {
    if (state === "still being read") {
      const system = invoke.getMockImplementation()!;
      invoke.mockImplementation(async (command, args) => {
        if (command === "read_file" && args.path === `${ONE}/alpha.md`) await new Promise((resolve) => setTimeout(resolve, 5_000));
        return system(command, args);
      });
    }
    await mount({ panes: 2, tabs: [["alpha.md"], ["beta.md"]] });
    await focusPane(1);
    await ctrl("\\");
    await wait(6_000);
    expect(screen()).toEqual([expect.objectContaining({ pane: 0, tabs: ["[alpha.md]", "beta.md"] })]);
  }, TIMEOUT);
});

describe("a draft saved where the app does not show it (MRK-273)", () => {
  const HIDDEN = "This file is hidden in the tree.";
  const TYPE = "Markdraw does not show this type of file.";
  /** The tree leaves out the names that start with a dot, as the app's own does. */
  function hideDotFiles() {
    const system = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command, args) => {
      const found = await system(command, args);
      return command === "read_dir" ? (found as FSEntry[]).filter(({ name }) => !name.startsWith(".")) : found;
    });
  }
  /** The notices about `path`. Each one is on the page twice, also for the screen
   *  reader, and outlives its test. */
  const told = (path: string) => [...new Set(Array.from(document.body.textContent!.matchAll(/Saved to .*?(?:tree|of file)\./g), ([text]) => text))]
    .filter((text) => text.includes(`${path}. `));

  /** Turns off "Show All Files", which a new installation has on. */
  async function hideOtherTypes() {
    await click(document.querySelector<HTMLElement>('[aria-label="Tree options"]')!);
    const item = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')).find((el) => el.textContent?.trim() === "Show All Files");
    expect(item?.getAttribute("aria-checked"), "on until now").toBe("true");
    await click(item!);
    await key({ key: "Escape" });
  }

  it.each([
    { path: `${ONE}/note.txt`, reason: TYPE },
    { path: `${ONE}/.note.md`, reason: HIDDEN },
    // Its folder opens on its own, and does not list it either.
    { path: `${TWO}/.note.md`, reason: HIDDEN },
  ])("$path: says where the text is, and asks again only after the next key", async ({ path, reason }) => {
    hideDotFiles();
    await mountWithDraft(0);
    if (reason === TYPE) await hideOtherTypes();
    saveDialog = path;
    await ctrl("s");
    await wait(300);
    expect(disk.get(path)).toBe("typed");
    expect(told(path)).toEqual([`Saved to ${path}. ${reason}`]);
    expect(screen()[0]).toMatchObject({ tabs: ["alpha.md", "[Draft.md]"], shows: "text: typed" });

    type(0, " more");
    await ctrl("w");
    expect(dialog()?.textContent).toContain("Save draft?");
    await answer("Cancel");
    editorOf(0)!.dispatch({ changes: { from: "typed".length, to: "typed more".length } });
    flush();
    expect(screen()[0]!.shows).toBe("text: typed");
    await quit();
    expect(dialog(), "Quit has nothing to ask about").toBeNull();
    expect(calls("plugin:process|exit")).toHaveLength(1);
    await ctrl("w");
    expect(dialog()).toBeNull();
    expect(screen()[0]!.tabs).toEqual(["[alpha.md]"]);
  }, TIMEOUT);

  describe("a type that the tree lists only with \"Show All Files\"", () => {
    /** What pane 0 shows of its document, whatever the viewer. */
    const view = () => ({
      shows: screen()[0]!.shows,
      image: paneAt(0)!.querySelector("img")?.getAttribute("src") ?? null,
    });
    const NAMES_OF_TYPES = ["note.txt", "note", "note.png", "note.zip"];

    it.each(NAMES_OF_TYPES)("on, %s: opens as the click in the tree does, in the place of the draft", async (name) => {
      await mount({ tabs: [["alpha.md"]] });
      await newDraft(0, "typed");
      // Its own path: the notices of other tests are still on the page.
      saveDialog = `${ONE}/on/${name}`;
      await ctrl("s");
      await wait(300);
      expect(told(`${ONE}/on/${name}`)).toEqual([]);
      expect(screen()[0]!.tabs).toEqual(["alpha.md", `[on/${name}]`]);
      const opened = view();
      if (name === "note.png") expect(opened.image).toContain(`${ONE}/on/note.png`);
      else expect(opened.shows).toBe("text: typed");

      await ctrl("w");
      expect(dialog(), "nothing to ask about").toBeNull();
      await openFile(0, `on/${name}`);
      expect(screen()[0]!.tabs).toContain(`[on/${name}]`);
      expect(view(), "the click shows the same").toEqual(opened);
    }, TIMEOUT);

    it.each(NAMES_OF_TYPES)("off, %s: the notice, and the draft stays", async (name) => {
      await mountWithDraft(0);
      await hideOtherTypes();
      saveDialog = `${ONE}/off/${name}`;
      await ctrl("s");
      await wait(300);
      expect(told(`${ONE}/off/${name}`)).toEqual([`Saved to ${ONE}/off/${name}. ${TYPE}`]);
      expect(screen()[0]).toMatchObject({ tabs: ["alpha.md", "[Draft.md]"], shows: "text: typed" });
    }, TIMEOUT);

    it("on, a binary file of that type that cannot be read as text is not taken for the draft", async () => {
      await mount({ tabs: [["alpha.md"]] });
      await newDraft(0, "typed");
      const path = `${ONE}/refused.zip`;
      const system = invoke.getMockImplementation()!;
      invoke.mockImplementation(async (command, args) => {
        if (command === "read_file" && args.path === path) throw "stream did not contain valid UTF-8";
        return system(command, args);
      });
      saveDialog = path;
      await ctrl("s");
      await wait(300);
      expect(told(path)).toEqual([]);
      expect(screen()[0]!.tabs).toEqual(["alpha.md", "[Draft.md]"]);
    }, TIMEOUT);

    it("on, a hidden file of that type is told as hidden", async () => {
      hideDotFiles();
      await mount({ tabs: [["alpha.md"]] });
      await newDraft(0, "typed");
      saveDialog = `${ONE}/.note.txt`;
      await ctrl("s");
      await wait(300);
      expect(told(`${ONE}/.note.txt`)).toEqual([`Saved to ${ONE}/.note.txt. ${HIDDEN}`]);
    }, TIMEOUT);
  });

  it.each([
    { name: "the tree of the open folder cannot be read", folder: ONE, file: "seen.md", refuse: "read_dir" },
    { name: "the file is gone before the tree is read", folder: ONE, file: "gone.md", refuse: "file" },
    { name: "the file is gone, in a folder opened for it", folder: TWO, file: "gone.md", refuse: "file" },
  ])("$name: it does not say that the file is hidden, and the draft still asks", async ({ folder, file, refuse }) => {
    await mountWithDraft(0);
    const path = `${folder}/${file}`;
    const system = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_dir" && disk.has(path)) {
        if (refuse === "read_dir") throw "Input/output error (os error 5)";
        disk.delete(path);
      }
      return system(command, args);
    });
    saveDialog = path;
    await ctrl("s");
    await wait(300);
    expect(calls("write_file")).toEqual([{ path, content: "typed" }]);
    expect(told(path)).toEqual([]);
    expect(screen()[0]).toMatchObject({ tabs: ["alpha.md", "[Draft.md]"], shows: "text: typed" });
    await ctrl("w");
    expect(dialog()?.textContent).toContain("Save draft?");
  }, TIMEOUT);

  it("the folder closes while its tree is read: it does not say that the file is hidden", async () => {
    await mountWithDraft(0);
    const path = `${ONE}/late.md`;
    const read = Promise.withResolvers<void>();
    const system = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command, args) => {
      const found = await system(command, args);
      if (command === "read_dir" && disk.has(path)) await read.promise;
      return found;
    });
    saveDialog = path;
    await ctrl("s");
    await wait(50);
    expect(disk.get(path)).toBe("typed");
    await closeWorkspace();
    read.resolve();
    await wait(300);
    expect(told(path)).toEqual([]);
    expect(screen()[0]).toMatchObject({ tabs: ["[Draft.md]"], shows: "text: typed" });
  }, TIMEOUT);

  it.each(["found", "refused"] as const)("saved in a folder that is still being opened, whose next read is %s: nothing false is said", async (next) => {
    await mountWithDraft(0);
    const path = `${TWO}/late.md`;
    // The person opens the folder, and the save opens it again.
    const holds = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const system = invoke.getMockImplementation()!;
    let reads = 0;
    invoke.mockImplementation(async (command, args) => {
      // Each read has what the folder held when it began.
      const found = await system(command, args);
      if (command !== "read_dir" || (args as { path?: string } | undefined)?.path !== TWO) return found;
      reads += 1;
      await holds[reads - 1]?.promise;
      if (reads > 2 && next === "refused") throw new Error("Input/output error (os error 5)");
      return found;
    });
    await openFolder(TWO);
    expect(reads).toBe(1);
    saveDialog = path;
    await ctrl("s");
    await wait(50);
    expect(reads).toBe(2);
    for (const hold of holds) {
      hold.resolve();
      await wait(50);
    }
    await wait(300);
    expect(disk.get(path)).toBe("typed");
    expect(openFolders()).toEqual(["one", "two"]);
    expect(told(path)).toEqual([]);
    expect(screen()[0]).toMatchObject(next === "found"
      ? { tabs: ["alpha.md", "[late.md]"], shows: "text: typed" }
      : { tabs: ["alpha.md", "[Draft.md]"], shows: "text: typed" });
  }, TIMEOUT);

  // Only these are of the drawing. The rest is the view of the person, and the file never has it.
  const settings = { viewBackgroundColor: "#ffffff", gridSize: 20, gridStep: 5, gridModeEnabled: false };
  const scene = { ...settings, scrollX: 0, scrollY: 0, zoom: { value: 1 }, selectedElementIds: {} };
  it.each([
    { what: "the background", change: { viewBackgroundColor: "#ffc9c9" }, asks: true },
    { what: "the grid", change: { gridSize: 40 }, asks: true },
    { what: "the step of the grid", change: { gridStep: 10 }, asks: true },
    { what: "the grid switch", change: { gridModeEnabled: true }, asks: true },
    { what: "a property that is not of the drawing", change: { newInTheCanvas: 1 }, asks: false },
    { what: "a scroll", change: { scrollX: 120, scrollY: -40 }, asks: false },
    { what: "a zoom", change: { zoom: { value: 2 } }, asks: false },
    { what: "a selection", change: { selectedElementIds: { box: true } }, asks: false },
  ])("a drawing already in a hidden file, and then $what: asks before it is lost: $asks", async ({ change, asks }) => {
    hideDotFiles();
    await mountWithDraft(0, "Excalidraw", "box");
    const draw = (appState: object) => (guestOf(0)!.save as (scene: object) => Promise<unknown>)({ elements: [{ id: "box" }], appState });
    await draw(scene);
    saveDialog = `${ONE}/.canvas.excalidraw`;
    await ctrl("s");
    await wait(300);
    expect(JSON.parse(disk.get(`${ONE}/.canvas.excalidraw`)!).appState).toEqual(settings);
    await draw({ ...scene, ...change });
    await wait(50);
    await quit();
    expect(dialog() !== null).toBe(asks);
    expect(calls("plugin:process|exit")).toHaveLength(asks ? 0 : 1);
    if (asks) await answer("Cancel");
    // Back to what the file has, with its properties in another order.
    await draw(Object.fromEntries(Object.entries(scene).reverse()));
    await wait(50);
    await ctrl("w");
    expect(dialog()).toBeNull();
  }, TIMEOUT);

  it("text typed while the file was written is not in it: the draft still asks", async () => {
    await mountWithDraft(0);
    await hideOtherTypes();
    const write = Promise.withResolvers<void>();
    const system = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command, args) => {
      if (command === "write_file") await write.promise;
      return system(command, args);
    });
    saveDialog = `${ONE}/note.txt`;
    await ctrl("s");
    type(0, " during");
    write.resolve();
    await wait(300);
    expect(disk.get(`${ONE}/note.txt`)).toBe("typed");
    await ctrl("w");
    expect(dialog()?.textContent).toContain("Save draft?");
  }, TIMEOUT);

  it("the split closed during the save dialog: the draft in the pane that is left does not ask", async () => {
    await mountWithDraft(1);
    await hideOtherTypes();
    const picked = Promise.withResolvers<string | null>();
    saveDialog = picked.promise;
    await ctrl("s");
    await ctrl("\\");
    picked.resolve(`${ONE}/note.txt`);
    await wait(300);
    await inUse(0, "Draft.md");
    await ctrl("w");
    expect(dialog()).toBeNull();
    expect(screen()[0]!.tabs).not.toContain("Draft.md");
  }, TIMEOUT);

  it("a drawing: the same, until the next stroke", async () => {
    hideDotFiles();
    await mountWithDraft(0, "Excalidraw", "box");
    saveDialog = `${ONE}/.box.excalidraw`;
    await ctrl("s");
    await wait(300);
    expect(told(`${ONE}/.box.excalidraw`)).toEqual([`Saved to ${ONE}/.box.excalidraw. ${HIDDEN}`]);
    await quit();
    expect(dialog()).toBeNull();
    await guestOf(0)!.save({ elements: [{ id: "box" }, { id: "line" }] });
    await wait(50);
    await ctrl("w");
    expect(dialog()?.textContent).toContain("Save draft?");
    await answer("Cancel");
    await guestOf(0)!.save({ elements: [{ id: "box" }] });
    await wait(50);
    await ctrl("w");
    expect(dialog()).toBeNull();
    expect(screen()[0]!.tabs).toEqual(["[alpha.md]"]);
  }, TIMEOUT);

  it.each([
    { name: "a write that fails", refuse: "write_file" },
    { name: "a folder that does not open", refuse: "read_dir" },
  ])("$name is no notice, and the draft still asks", async ({ refuse }) => {
    await mountWithDraft(0);
    const system = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command, args) => {
      if (command === refuse && String(args.path).startsWith(TWO)) throw "Permission denied (os error 13)";
      return system(command, args);
    });
    saveDialog = `${TWO}/note.md`;
    await ctrl("s");
    await wait(300);
    expect(told(`${TWO}/note.md`)).toEqual([]);
    await ctrl("w");
    expect(dialog()?.textContent).toContain("Save draft?");
  }, TIMEOUT);
});

describe("another tab in use before the saved draft is read (MRK-275)", () => {
  /** Saves the draft of pane 0 to `path`, and goes to alpha.md while it is read. */
  async function leaveDuringRead(path: string, answerRead: "found" | "refused", tabs = [["alpha.md"]]) {
    await mount({ tabs });
    await newDraft(0, "typed");
    const reads: PromiseWithResolvers<void>[] = [];
    const system = invoke.getMockImplementation()!;
    let released = false;
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_file" && args.path === path && disk.get(path) === "typed") {
        if (!released) {
          const read = Promise.withResolvers<void>();
          reads.push(read);
          await read.promise;
        }
        if (answerRead === "refused") throw "Input/output error (os error 5)";
      }
      return system(command, args);
    });
    saveDialog = path;
    await ctrl("s");
    await wait(50);
    expect(screen()[0]!.shows, "the file is being read").toBe("preview");
    // The search index reads it too.
    expect(reads.length).toBeGreaterThan(0);
    await click(paneAt(0)!.querySelector<HTMLElement>(".tab-bar-item")!);
    await wait(50);
    released = true;
    for (const read of reads) read.resolve();
    await wait(300);
  }

  it("the draft closes, the person stays where they are, and the tab of the file has the text", async () => {
    await leaveDuringRead(`${ONE}/kept.md`, "found");
    expect(screen()[0]!.tabs).toEqual(["[alpha.md]", "kept.md"]);
    await inUse(0, "kept.md");
    await toEdit();
    expect(screen()[0]!.shows).toBe("text: typed");
  }, TIMEOUT);

  it("the same over a file that was open already", async () => {
    await leaveDuringRead(`${ONE}/beta.md`, "found", [["alpha.md", "beta.md"]]);
    expect(screen()[0]!.tabs.filter((name) => name.includes("Draft"))).toEqual([]);
    await inUse(0, "beta.md");
    await toEdit();
    expect(screen()[0]!.shows).toBe("text: typed");
  }, TIMEOUT);

  it("when the read is refused, the draft stays, with no tab of the file", async () => {
    await leaveDuringRead(`${ONE}/kept.md`, "refused");
    expect(screen()[0]!.tabs).toEqual(["[alpha.md]", "Draft.md"]);
    await inUse(0, "Draft.md");
    expect(screen()[0]!.shows).toBe("text: typed");
    await ctrl("w");
    expect(dialog()?.textContent).toContain("Save draft?");
  }, TIMEOUT);
});

describe("a draft without text has an empty preview and no word count (MRK-81, MRK-251)", () => {
  it.each(["Markdown", "AsciiDoc"] as const)("%s", async (kind) => {
    const words = () => document.querySelector(".status-words")?.textContent;
    const preview = () => paneAt(0)?.querySelector("article.doc-body")?.textContent?.trim();
    await mount();
    await newDraft(0, "content", kind);
    const mode = Array.from(document.querySelectorAll<HTMLElement>('[role="tab"]')).find((el) =>
      (el.getAttribute("aria-label") ?? el.textContent)?.trim() === "Edit & Preview")!;
    await click(mode);
    // Longer than what the history joins in one step, so that undo brings the text back.
    await wait(1_000);
    expect([preview(), words()]).toEqual(["content", "1 word"]);

    const view = editorOf(0)!;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length } });
    await wait(400);
    expect([preview(), words()]).toEqual(["", undefined]);

    undo(view);
    await wait(400);
    expect([preview(), words()]).toEqual(["content", "1 word"]);
  }, TIMEOUT);
});
