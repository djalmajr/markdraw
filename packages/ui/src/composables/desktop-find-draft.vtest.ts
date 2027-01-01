// The search of a draft (MRK-78, MRK-117): saved as a file, the draft is another
// document, and its search follows it, with the current result; a folder that
// closes takes the search of the file.
//
// The real `App`, mounted: only the system (the disk, the dialogs, the window) is
// simulated. Every step is a gesture of the person.
import { createComponent, flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { EditorView } from "@codemirror/view";
import { setOpenRoots } from "@markdraw/core/tabs.ts";
import type { FSEntry } from "@markdraw/core/types.ts";

const ONE = "/one";
const TWO = "/two";
/** The first import transforms the whole app. */
const TIMEOUT = 60_000;
const MISSING = "No such file or directory (os error 2)";
const TEXT = "needle one\n\nneedle two\n\nneedle three";

// happy-dom dispatches `selectionchange` inside the update of a focused editor;
// a real browser queues it. Same guard as lib/dnd-html5-drop.vtest.ts.
document.addEventListener("selectionchange", (event) => event.stopImmediatePropagation(), true);

const invoke = vi.fn<(command: string, args: Record<string, unknown>) => Promise<unknown>>();
let disk: Map<string, string>;
/** The answer of the save dialog; a promise keeps it open. */
let saveDialog: Promise<string | null> | string | null;
let callbacks: ((event: unknown) => void)[];
/** The disk writes nothing. */
let refused: boolean;
let unmount: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  callbacks = [];
  saveDialog = null;
  refused = false;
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
      case "write_file":
        if (refused) throw "Permission denied (os error 13)";
        disk.set(path, args.content as string);
        return;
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
      queueMicrotask(() => this.onmessage?.({ data: { id, html: "<p>needle one</p><p>needle two</p><p>needle three</p>", error: null } }));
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

const paneAt = (pane: number) => document.querySelector<HTMLElement>(`[data-pane-index="${pane}"]`);
const shown = (el: Element | null | undefined) => !!el && !el.closest('[hidden], [style*="display: none"]');
const editorOf = (pane: number) => {
  const el = paneAt(pane)?.querySelector<HTMLElement>(".cm-editor");
  return el && shown(el) ? EditorView.findFromDOM(el) : null;
};
const openFolders = () => Array.from(document.querySelectorAll(".workspace-root-name"), (el) => el.textContent);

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


async function menuItem(label: string) {
  const item = await vi.waitFor(() => {
    flush();
    const found = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((el) => el.textContent?.trim() === label);
    expect(found, `the menu has "${label}"`).toBeDefined();
    return found!;
  });
  await click(item);
}
/** "Close Workspace" in the menu of the folder `name`. */
async function closeWorkspace(name: string) {
  await click(document.querySelectorAll<HTMLElement>('[aria-label="Workspace actions"]')[openFolders().indexOf(name)]!);
  await menuItem("Close Workspace");
  await wait(300);
}
async function runCommand(title: string) {
  await ctrl("p", true);
  const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find((el) => el.textContent?.includes(title));
  expect(option, `the palette lists "${title}"`).toBeDefined();
  option!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
  await settle();
}

type Bar = "editor" | "preview";
const BARS: Bar[] = ["editor", "preview"];
const barOf = (which: Bar) => {
  const el = paneAt(0)?.querySelector<HTMLElement>(`.search-overlay-${which}`);
  return el && !el.classList.contains("search-overlay-hidden") ? el : null;
};
/** The term and the current result of each bar, or null when it is closed. */
const searches = () => BARS.map((which) => {
  const bar = barOf(which);
  return bar && `${bar.querySelector("input")!.value} ${bar.querySelector(".search-count")!.textContent!.trim()}`;
});
const text = () => editorOf(0)?.state.doc.toString();
const tabs = () => Array.from(paneAt(0)?.querySelectorAll(".tab-bar-item-name") ?? [], (el) => el.textContent);

/** A draft with text, in split mode, and its second result in the two bars. */
async function searchedDraft() {
  localStorage.setItem("markdraw-pane-layout", JSON.stringify({ paneCount: 1, activePaneIndex: 0 }));
  setOpenRoots([ONE, TWO].map((path) => ({ id: path, path })));
  const { App } = await import("../../../../apps/desktop/src/app.tsx");
  unmount = render(() => createComponent(App, {})).unmount;
  await settle();
  await wait(50);
  await runCommand("New Scratch: Markdown");
  const view = editorOf(0)!;
  view.dispatch({ changes: { from: 0, insert: TEXT } });
  flush();
  await wait(500);
  await runCommand("Editor Mode: Edit & Preview");
  await wait(500);
  editorOf(0)!.focus();
  editorOf(0)!.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true }));
  await settle();
  (document.activeElement as HTMLElement).blur();
  await key({ key: "f", ctrlKey: true });
  for (const which of BARS) {
    fireEvent.input(barOf(which)!.querySelector("input")!, { target: { value: "needle" } });
    await wait(300);
    await click(barOf(which)!.querySelector<HTMLElement>('button[aria-label="Next"]')!);
  }
  await wait(300);
  (document.activeElement as HTMLElement | null)?.blur();
  expect(searches()).toEqual(["needle 2/3", "needle 2/3"]);
}
async function save(path: string | null) {
  saveDialog = path;
  await ctrl("s");
  await wait(500);
}

describe("the search of a draft that is saved", () => {
  it("follows it to its file, with the same result, and goes with the folder of the file", async () => {
    await searchedDraft();
    await save(`${ONE}/kept.md`);
    expect([tabs(), text()]).toEqual([["kept.md"], TEXT]);
    expect(searches()).toEqual(["needle 2/3", "needle 2/3"]);

    await closeWorkspace("two");
    expect(searches()).toEqual(["needle 2/3", "needle 2/3"]);
    await closeWorkspace("one");
    expect(openFolders()).toEqual([]);

    // The next document on the screen has neither the term nor a bar.
    await runCommand("New Scratch: Markdown");
    await runCommand("Editor Mode: Edit & Preview");
    await wait(300);
    expect(searches()).toEqual([null, null]);
    (document.activeElement as HTMLElement | null)?.blur();
    await key({ key: "f", ctrlKey: true });
    expect(searches()).toEqual([null, " 0/0"]);
  }, TIMEOUT);

  it.each([
    ["the person gives up", null, false],
    ["the disk refuses", `${ONE}/kept.md`, true],
  ])("stays with the draft when %s, and does not go with the folder", async (_why, path, refuses) => {
    await searchedDraft();
    refused = refuses;
    await save(path);
    await closeWorkspace("one");
    await closeWorkspace("two");
    expect(text()).toBe(TEXT);
    expect(searches()).toEqual(["needle 2/3", "needle 2/3"]);
  }, TIMEOUT);

  it("goes back to the draft when the saved file does not open", async () => {
    await searchedDraft();
    const system = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_file" && args.path === `${ONE}/kept.md`) throw "Input/output error (os error 5)";
      return system(command, args);
    });
    await save(`${ONE}/kept.md`);
    expect(disk.get(`${ONE}/kept.md`)).toBe(TEXT);
    expect(text()).toBe(TEXT);
    expect(searches()).toEqual(["needle 2/3", "needle 2/3"]);
    await closeWorkspace("one");
    await closeWorkspace("two");
    expect(searches()).toEqual(["needle 2/3", "needle 2/3"]);
  }, TIMEOUT);

  it("stays with the draft that got more text during the save, and stays open behind its file", async () => {
    await searchedDraft();
    const picked = Promise.withResolvers<string | null>();
    saveDialog = picked.promise;
    await ctrl("s");
    editorOf(0)!.dispatch({ changes: { from: TEXT.length, insert: " more" } });
    flush();
    await wait(500);
    picked.resolve(`${ONE}/kept.md`);
    await wait(500);
    expect(tabs()).toEqual([expect.stringContaining("Untitled"), "kept.md"]);
    expect(text()).toBe(TEXT);
    expect(searches()).toEqual(["needle 2/3", "needle 2/3"]);
    await closeWorkspace("one");
    await closeWorkspace("two");
    expect([tabs(), text()]).toEqual([[expect.stringContaining("Untitled")], `${TEXT} more`]);
    expect(searches().map((each) => each?.split(" ")[0])).toEqual(["needle", "needle"]);
  }, TIMEOUT);
});
