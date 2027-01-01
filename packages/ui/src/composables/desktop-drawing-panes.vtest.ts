// MRK-363 — a drawing in both panes: where a draft can be, and the canvas that
// Ctrl+I acts on. The assistant finds it the same way: drawing-canvases.test.ts.
//
// The real `App`, mounted: only the system and the page of the drawing are simulated, with
// the memory of the Rust process, which outlives the pages. Every step is a gesture of the
// person: the tree, the palette, the keys, the tab bar and its menu.
import { createComponent, flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { setOpenRoots, setTabSession } from "@markdraw/core/tabs.ts";
import type { FSEntry } from "@markdraw/core/types.ts";

const ONE = "/one";
const SKETCH = "sketch.excalidraw";
const DRAFT = "Untitled-";
/** The first import transforms the whole app. */
const TIMEOUT = 60_000;

document.addEventListener("selectionchange", (event) => event.stopImmediatePropagation(), true);

interface Sent { key: string; content?: { text: string; base: string } }
interface Shape { id: string; type?: string }
interface Guest extends HTMLElement {
  drawingData?: { elements: Shape[] };
  save: (scene: { elements: Shape[] }) => Promise<unknown>;
  getScene?: () => Promise<{ elements: Shape[]; appState: object }>;
}

const invoke = vi.fn<(command: string, args: Record<string, unknown>) => Promise<unknown>>();
let disk: Map<string, string>;
let unmount: (() => void) | undefined;
/** What the process of the app keeps of the page: see src-tauri/src/unsaved_text.rs. */
let rust: { page: number; cameBack: boolean; tabs: Sent[] };

async function system(command: string, args: Record<string, unknown>): Promise<unknown> {
  const path = args?.path as string;
  const inside = [...disk.keys()].filter((file) => file.startsWith(`${path}/`));
  switch (command) {
    case "unsaved_text_read": {
      const answer = { page: (rust.page += 1), cameBack: rust.cameBack, tabs: structuredClone(rust.tabs) };
      rust.cameBack = false;
      return answer;
    }
    case "unsaved_text_replace": {
      if (args.page !== rust.page) return true;
      const before = rust.tabs;
      rust.tabs = (structuredClone(args.tabs) as Sent[])
        .map((tab) => ({ ...tab, content: tab.content ?? before.find(({ key }) => key === tab.key)?.content }));
      return true;
    }
    case "read_dir": return inside.map((file): FSEntry => ({ kind: "file", name: file.slice(path.length + 1), path: file.slice(path.length + 1) }));
    case "read_file":
      if (disk.has(path)) return disk.get(path);
      throw "No such file or directory (os error 2)";
    case "write_file": disk.set(path, args.content as string); return;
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
  rust = { page: 0, cameBack: false, tabs: [] };
  disk = new Map([
    [`${ONE}/alpha.md`, "# alpha"], [`${ONE}/beta.md`, "# beta"],
    [`${ONE}/${SKETCH}`, JSON.stringify({ type: "excalidraw", elements: [{ id: "one", type: "rectangle" }, { id: "two", type: "rectangle" }] })],
  ]);
  setOpenRoots([{ id: ONE, path: ONE }]);
  invoke.mockImplementation(system);
  vi.stubGlobal("__TAURI_INTERNALS__", {
    invoke, convertFileSrc: (path: string) => `asset://${path}`, transformCallback: () => 1,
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

function endPage() {
  unmount?.();
  unmount = undefined;
  cleanup();
}

afterEach(async () => {
  try {
    for (const button of document.querySelectorAll<HTMLElement>('[role="alertdialog"] button')) button.click();
    await settle();
    endPage();
    await wait(3_000);
    vi.clearAllTimers();
  } finally {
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

async function openPage() {
  const { App } = await import("../../../../apps/desktop/src/app.tsx");
  unmount = render(() => createComponent(App, {})).unmount;
  await settle();
  await wait(50);
}
/** The app starts with these files as fixed tabs, the first one in use, in each pane. */
async function mount(...tabs: string[][]) {
  localStorage.setItem("markdraw-pane-layout", JSON.stringify({ paneCount: tabs.length, activePaneIndex: 0 }));
  tabs.forEach((names, pane) => {
    const saved = names.map((name) => ({
      id: `${ONE}::${name}`, filePath: name, rootId: ONE, fileName: name, isPinned: true, editorMode: "edit" as const,
    }));
    if (saved.length > 0) setTabSession({ tabs: saved, activeTabId: saved[0]!.id }, `markdraw-tab-session-pane-${pane}`);
  });
  await openPage();
  await wait(300);
}

const paneAt = (pane: number) => document.querySelector<HTMLElement>(`[data-pane-index="${pane}"]`)!;
const paneCount = () => document.querySelectorAll("[data-pane-index]").length;
const guestOf = (pane: number) => paneAt(pane).querySelector("z-frame") as unknown as Guest | null;
const tabNames = (pane: number) => Array.from(paneAt(pane).querySelectorAll(".tab-bar-item-name"), (el) => el.textContent!);
const tab = (pane: number, name: string) =>
  Array.from(paneAt(pane).querySelectorAll<HTMLElement>(".tab-bar-item")).find((el) => el.textContent!.includes(name))!;

async function key(value: string, more: KeyboardEventInit = {}) {
  document.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: value, ctrlKey: true, ...more }));
  await wait(300);
}
async function click(el: HTMLElement) {
  fireEvent.pointerDown(el, { button: 0, pointerType: "mouse" });
  fireEvent.mouseDown(el, { button: 0 });
  fireEvent.pointerUp(el, { button: 0, pointerType: "mouse" });
  fireEvent.click(el);
  await wait(300);
}
async function focusPane(pane: number) {
  fireEvent.mouseDown(paneAt(pane));
  await settle();
}
async function runCommand(title: string) {
  await key("p", { shiftKey: true });
  const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find((el) => el.textContent?.includes(title))!;
  option.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
  await wait(300);
}
async function tabMenu(pane: number, name: string, item: string) {
  fireEvent.contextMenu(tab(pane, name));
  await wait(50);
  const found = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((el) => el.textContent?.trim() === item);
  expect(found, `the menu of the tab has "${item}"`).toBeDefined();
  await click(found!);
}

describe("a drawing with no file is in one pane at a time", () => {
  /** The draft, wherever it is: its tabs, its canvas, and what is drawn on it. */
  function expectOneDraft(pane: number) {
    const places = Array.from({ length: paneCount() }, (_, at) => tabNames(at).filter((name) => name.startsWith(DRAFT)).map(() => at)).flat();
    expect(places).toEqual([pane]);
  }
  async function draw(pane: number) {
    await focusPane(pane);
    await runCommand("New Scratch: Excalidraw");
    await guestOf(pane)!.save({ elements: [{ id: "box" }] });
    await wait(50);
    expectOneDraft(pane);
  }
  const shapes = (pane: number) => guestOf(pane)!.drawingData!.elements.map(({ id }) => id);

  it("\"Open in Split Pane\" and \"Move to Other Pane\" take it to the other pane, with the last stroke", async () => {
    await mount(["alpha.md"]);
    await draw(0);
    const move = async (from: number, item: string, strokes: string[]) => {
      // Drawn just before the menu.
      await guestOf(from)!.save({ elements: strokes.map((id) => ({ id })) });
      await tabMenu(from, DRAFT, item);
      expectOneDraft(1 - from);
      expect(shapes(1 - from)).toEqual(strokes);
      expect(guestOf(from)).toBeNull();
    };
    await move(0, "Open in Split Pane", ["box", "line"]);
    expect(paneCount()).toBe(2);
    await move(1, "Move to Other Pane", ["box", "line", "arrow"]);
    await move(0, "Move to Other Pane", ["box", "line", "arrow", "text"]);
    await key("t", { shiftKey: true });
    expectOneDraft(1);
  }, TIMEOUT);

  it("\"Go back\", \"Go forward\" and Ctrl+Shift+T in the other pane do not bring it there", async () => {
    await mount(["alpha.md"], ["beta.md"]);
    await draw(0);
    await click(tab(0, "alpha.md"));
    await click(tab(0, DRAFT));
    await focusPane(1);
    for (const label of ["Go back", "Go back", "Go forward", "Go forward"]) {
      const button = document.querySelector<HTMLElement>(`[aria-label="${label}"]`);
      if (button) await click(button);
      expectOneDraft(0);
    }
    await key("t", { shiftKey: true });
    expectOneDraft(0);
    expect(shapes(0)).toBeDefined();
  }, TIMEOUT);

  it("the split that closes takes it to pane 1 with its strokes, and a new split does not have it", async () => {
    await mount(["alpha.md"], ["beta.md"]);
    await draw(1);
    await key("\\");
    expect(paneCount()).toBe(1);
    expectOneDraft(0);
    await click(tab(0, DRAFT));
    expect(shapes(0)).toEqual(["box"]);
    await key("\\");
    expect(paneCount()).toBe(2);
    expectOneDraft(0);
    await focusPane(1);
    await key("t", { shiftKey: true });
    expectOneDraft(0);
  }, TIMEOUT);

  it("discarded in one pane and opened again there, it is not in the other", async () => {
    await mount(["alpha.md"], ["beta.md"]);
    await draw(1);
    await key("w");
    Array.from(document.querySelectorAll<HTMLElement>('[role="alertdialog"] button')).find((el) => el.textContent?.trim() === "Discard")!.click();
    await wait(300);
    expect([...tabNames(0), ...tabNames(1)].filter((name) => name.startsWith(DRAFT))).toEqual([]);
    await focusPane(0);
    await key("t", { shiftKey: true });
    expect(tabNames(0).filter((name) => name.startsWith(DRAFT))).toEqual([]);
    await focusPane(1);
    await key("t", { shiftKey: true });
    expectOneDraft(1);
  }, TIMEOUT);

  it("after the page ends it comes back to its pane only, and a new draft gets another name", async () => {
    await mount(["alpha.md"], ["beta.md"]);
    await draw(1);
    const [name] = tabNames(1).filter((each) => each.startsWith(DRAFT));
    await wait(3_000);
    expect(rust.tabs).toHaveLength(1);
    // The process of the page is gone: what it does on its way out reaches nobody.
    const had = structuredClone(rust);
    endPage();
    rust = { ...had, cameBack: true };
    await openPage();
    await wait(300);
    expectOneDraft(1);
    expect(shapes(1)).toEqual(["box"]);
    await focusPane(0);
    await runCommand("New Scratch: Excalidraw");
    const [other] = tabNames(0).filter((each) => each.startsWith(DRAFT));
    expect(other).toBeDefined();
    expect(other).not.toBe(name);
  }, TIMEOUT);
});

describe("Ctrl+I acts on the canvas of the active pane", () => {
  const both = () => mount([SKETCH, "alpha.md"], [SKETCH, "beta.md"]);
  /** The person selected a shape on the canvas of `pane`, and nothing on the other one. */
  function selectOnlyIn(pane: number) {
    for (let at = 0; at < paneCount(); at += 1) {
      const guest = guestOf(at);
      if (!guest) continue;
      guest.getScene = async () => ({
        elements: guest.drawingData!.elements, appState: { selectedElementIds: at === pane ? { one: true } : {} },
      });
    }
  }
  /** Whether Ctrl+I puts the selection of the drawing in the field of the chat. */
  async function takesSelection(): Promise<boolean> {
    await key("i");
    return document.querySelector<HTMLTextAreaElement>(".ai-composer-input")!.value.includes(`@${SKETCH}:sel`);
  }

  it.each([0, 1])("with both open, pane %i in use: its selection, and never the one of the other pane", async (pane) => {
    await both();
    await focusPane(pane);
    selectOnlyIn(1 - pane);
    expect(await takesSelection(), "selected in the other pane").toBe(false);
    selectOnlyIn(pane);
    expect(await takesSelection(), "selected in this pane").toBe(true);
  }, TIMEOUT);

  it.each([0, 1])("the tab of pane %i closes: the other pane keeps its canvas", async (pane) => {
    await both();
    await focusPane(pane);
    await key("w");
    expect(guestOf(pane)).toBeNull();
    await focusPane(1 - pane);
    selectOnlyIn(1 - pane);
    expect(await takesSelection()).toBe(true);
  }, TIMEOUT);

  it("the split closes: pane 1 keeps its canvas", async () => {
    await both();
    await key("\\");
    expect(paneCount()).toBe(1);
    selectOnlyIn(0);
    expect(await takesSelection()).toBe(true);
  }, TIMEOUT);

  it.each([0, 1])("pane 2 goes to another tab and comes back: pane %i has its own canvas", async (pane) => {
    await both();
    await click(tab(1, "beta.md"));
    expect(guestOf(1)).toBeNull();
    await click(tab(1, SKETCH));
    await focusPane(pane);
    selectOnlyIn(pane);
    expect(await takesSelection()).toBe(true);
  }, TIMEOUT);
});
