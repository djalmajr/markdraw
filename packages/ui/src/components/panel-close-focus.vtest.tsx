// MRK-417 — after a tab of the right panel closes, the keyboard has a place.
// The real `App`, mounted: only the system (the disk, the window) is simulated,
// the way desktop-open-document.vtest.tsx does it. What the closings of the
// strip do with the keyboard is seen here as the person does: the button, the
// middle button, the menu of the tab, the keyboard, the question asked first.
// happy-dom has no layout and fakes the focus a press gives: every click that a
// browser would precede with a focus move does that focus here first.
import { createComponent, flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { setOpenRoots, setTabSession } from "@markdraw/core/tabs.ts";
import { documentKeyboardTarget } from "./palette-focus.tsx";
import type { FSEntry } from "@markdraw/core/types.ts";
import { switchLocale } from "@markdraw/i18n/solid";

const A = "/work/one";
const TIMEOUT = 60_000;

// happy-dom dispatches `selectionchange` inside the update of a focused editor;
// a real browser queues it. Same guard as desktop-open-document.vtest.tsx.
document.addEventListener("selectionchange", (event) => event.stopImmediatePropagation(), true);

let disk: Map<string, string>;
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
  disk = new Map([
    [`${A}/README.md`, "readme of one"], [`${A}/docs/page.md`, "page of one"], [`${A}/other.md`, "other of one"],
  ]);
  const invoke = async (command: string, args: Record<string, string>) => {
    switch (command) {
      case "read_dir": return readDir(args.path!);
      case "read_file":
        if (!disk.has(args.path!)) throw "No such file or directory (os error 2)";
        return disk.get(args.path!);
      case "write_file": disk.set(args.path!, args.content!); return;
      case "get_startup_args":
      case "ai_mcp_list_servers":
      case "mcp_discover":
      case "skills_discover": return [];
      case "plugin:app|version": return "1.0.0";
      case "plugin:updater|check": return null;
      case "plugin:event|listen": return 1;
      case "plugin:window|is_visible": return true;
    }
  };
  vi.stubGlobal("__TAURI_INTERNALS__", {
    invoke, convertFileSrc: (path: string) => `asset://${path}`, transformCallback: (callback: unknown) => void callback,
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
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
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

/** The app with `paneCount` panes of documents, the last one active. */
async function mount(paneCount: number) {
  localStorage.setItem("markdraw-pane-layout", JSON.stringify({ paneCount, activePaneIndex: paneCount - 1 }));
  setOpenRoots([{ id: A, path: A }]);
  const shown = paneCount === 2 ? "other.md" : "README.md";
  setTabSession(
    { tabs: [{ id: `${A}::${shown}`, filePath: shown, rootId: A, fileName: shown.split("/").pop()!, isPinned: true, editorMode: "edit" }], activeTabId: `${A}::${shown}` },
    "markdraw-tab-session-pane-0",
  );
  if (paneCount === 2) {
    setTabSession(
      { tabs: [{ id: `${A}::README.md`, filePath: "README.md", rootId: A, fileName: "README.md", isPinned: true, editorMode: "edit" }], activeTabId: `${A}::README.md` },
      "markdraw-tab-session-pane-1",
    );
  }
  const { App } = await import("../../../../apps/desktop/src/app.tsx");
  unmount = render(() => createComponent(App, {})).unmount;
  await settle(400);
}

const all = (selector: string, root: ParentNode = document) => Array.from(root.querySelectorAll<HTMLElement>(selector));
const paneAt = (pane: number) => document.querySelector<HTMLElement>(`[data-pane-index="${pane}"]`)!;
const activePane = () => document.querySelector<HTMLElement>(".pane-view-active")?.dataset.paneIndex;
const chatTabs = () => all('[data-rp-tab^="chat:"]');
const tabRow = (encoded: string) => document.querySelector<HTMLElement>(`[data-rp-tab="${encoded}"]`)!;
/** The tab in front in the strip. */
const frontTab = () => document.querySelector<HTMLElement>('[data-rp-tab][aria-selected="true"]')!;
const closeOf = (row: HTMLElement) => row.querySelector<HTMLElement>(".rp-tab-close")!;

/** A press that a browser answers with the focus on the target: focus, then click. */
async function pressClick(el: HTMLElement) {
  el.focus();
  await settle();
  fireEvent.pointerDown(el, { button: 0, pointerType: "mouse" });
  fireEvent.pointerUp(el, { button: 0, pointerType: "mouse" });
  fireEvent.click(el);
  await settle(400);
}

/** The middle button of the mouse over an element. */
async function middlePress(el: HTMLElement) {
  fireEvent.mouseDown(el, { button: 1 });
  await settle(400);
}

async function openMenuOf(row: HTMLElement) {
  fireEvent.contextMenu(row);
  await settle(400);
  expect(document.querySelector('[role="menu"]'), "the menu of the tab").not.toBeNull();
}

async function pickMenuItem(label: string) {
  const item = all('[role="menuitem"]').find((el) => el.textContent!.trim() === label)!;
  // The menu holds its own focus, as ui-sdk does with the keyboard.
  item.focus();
  await settle();
  fireEvent.click(item);
  await settle(400);
}

/** A key pressed where the focus is. */
async function ctrl(key: string, shiftKey = false) {
  fireEvent.keyDown(document.activeElement ?? document.body, { key, ctrlKey: true, shiftKey });
  await settle();
}

/** The second chat: the boot chat plus one made by the `+`. */
async function secondChat() {
  const before = chatTabs().length;
  await pressClick(document.querySelector<HTMLElement>('.rp-strip-actions .rp-icon-btn[aria-label="New chat"]')!);
  expect(chatTabs()).toHaveLength(before + 1);
}

const DIALOG = '[role="alertdialog"]';
const dialogButton = (name: string) =>
  all(`${DIALOG} button`).find((el) => el.textContent!.trim() === name)!;

describe("MRK-417 — a closing of the panel strip leaves the keyboard with a place", () => {
  it("[S2][S7] the button of the front chat closes it and the tab in front takes the keyboard, not the field of the chat", async () => {
    await mount(1);
    await secondChat();
    const closing = frontTab();
    expect(closing).toBe(chatTabs()[1]);
    await pressClick(closeOf(closing));
    // The closed tab is gone; another chat fronts (the boot invariant of MRK-60).
    expect(closing.isConnected).toBe(false);
    const place = frontTab();
    expect(place.isConnected).toBe(true);
    // happy-dom gives the focus to any element; a browser, only to one like this.
    expect(place.tabIndex).toBe(0);
    expect(document.activeElement, "the keyboard is on the tab that fronts").toBe(place);
    // S7: the field of the chat that came to the front did not take the keyboard.
    expect(document.activeElement!.classList.contains("ai-composer-input")).toBe(false);
    expect(document.activeElement).not.toBe(document.body);
  }, TIMEOUT);

  it("[S3][S4] the middle button closes a background chat and the person writing keeps the keyboard", async () => {
    await mount(1);
    await secondChat();
    // The person writes in the document of the pane: the editor of the pane
    // takes the keyboard the same way the app's own hand-offs give it.
    const document1 = documentKeyboardTarget()!;
    expect(paneAt(0).contains(document1), "the target is the document of the pane").toBe(true);
    document1.focus({ preventScroll: true });
    await settle();
    const background = chatTabs()[0]!;
    expect(document.activeElement).toBe(document1);
    await middlePress(background);
    expect(background.isConnected).toBe(false);
    expect(document.activeElement, "the closings of the panel do not take the keyboard from a person writing").toBe(document1);
  }, TIMEOUT);

  it("[S4] who gave up a “Rename” and writes in the chat keeps the keyboard when another tab closes", async () => {
    await mount(1);
    await secondChat();
    const behind = chatTabs().find((tab) => tab !== frontTab())!;
    await openMenuOf(frontTab());
    await pickMenuItem("Rename");
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await settle(400);
    expect(document.querySelector(".rp-tab-rename")).toBeNull();
    const field = document.querySelector<HTMLTextAreaElement>(".ai-panel .ai-composer-input")!;
    field.focus();
    await settle();
    await middlePress(behind);
    expect(behind.isConnected).toBe(false);
    expect(document.activeElement).toBe(field);
  }, TIMEOUT);

  it("[S3] “Close” in the menu of the tab hands the keyboard to the tab that fronts", async () => {
    await mount(1);
    await secondChat();
    const closing = frontTab();
    await openMenuOf(closing);
    await pickMenuItem("Close");
    expect(closing.isConnected).toBe(false);
    expect(document.activeElement, "the menu did not leave the keyboard on the page").toBe(frontTab());
  }, TIMEOUT);

  it.each(["Close", "Close All", "Archive"])("[S3] “%s” on a tab behind that had the focus hands it to the tab in front", async (label) => {
    await mount(1);
    await secondChat();
    const behind = chatTabs().find((tab) => tab !== frontTab())!;
    behind.focus();
    await settle();
    await openMenuOf(behind);
    await pickMenuItem(label);
    expect(behind.isConnected).toBe(false);
    expect(document.activeElement).toBe(frontTab());
  }, TIMEOUT);

  it("[S3] “Close Others” hands the keyboard to the tab that stayed in front", async () => {
    await mount(1);
    await secondChat();
    const staying = chatTabs()[0]!; // the background tab the menu is opened on
    const closing = frontTab();
    await openMenuOf(staying);
    await pickMenuItem("Close Others");
    expect(closing.isConnected, "the tab that was in front closed").toBe(false);
    expect(frontTab()).toBe(staying);
    expect(document.activeElement).toBe(staying);
  }, TIMEOUT);

  it("[C3] Enter on the focused Close button closes the tab and hands the keyboard to the next", async () => {
    await mount(1);
    await secondChat();
    const closing = frontTab();
    const button = closeOf(closing);
    button.focus();
    await settle();
    // happy-dom gives no keyboard activation to a button: the Enter of a
    // browser is a click on the focused button, and that is what is sent here,
    // after the keydown the row's handler sees and leaves to the button.
    fireEvent.keyDown(button, { key: "Enter" });
    fireEvent.click(button);
    await settle(400);
    expect(closing.isConnected).toBe(false);
    expect(document.activeElement, "the keyboard goes to the tab that fronts").toBe(frontTab());
  }, TIMEOUT);

  it("[C3] Space on the focused Close button closes the tab and hands the keyboard to the next", async () => {
    await mount(1);
    await secondChat();
    const closing = frontTab();
    const button = closeOf(closing);
    button.focus();
    await settle();
    fireEvent.keyDown(button, { key: " ", code: "Space" });
    fireEvent.click(button);
    await settle(400);
    expect(closing.isConnected).toBe(false);
    expect(document.activeElement, "the keyboard goes to the tab that fronts").toBe(frontTab());
  }, TIMEOUT);

  it.each([
    ["the tab in front", () => frontTab()],
    ["a tab behind", () => chatTabs()[0]!],
  ])("[C1] “Rename” on %s opens the field and the field keeps the keyboard", async (_where: string, pick: () => HTMLElement) => {
    await mount(1);
    await secondChat();
    const row = pick();
    await openMenuOf(row);
    await pickMenuItem("Rename");
    const field = row.querySelector<HTMLInputElement>(".rp-tab-rename");
    expect(field, "the rename field opened on the tab of the menu").not.toBeNull();
    expect(document.activeElement, "the field of the rename keeps the keyboard").toBe(field);
    // Typing as the tests of this app type into a field of the app (the same
    // sequence that answers for the composer in selection-escape-layers):
    // focus, value, caret, input event, flush.
    field!.focus();
    field!.value = "renamed here";
    field!.setSelectionRange(12, 12);
    fireEvent.input(field!);
    flush();
    fireEvent.keyDown(field!, { key: "Enter" });
    await settle(400);
    expect(row.textContent).toContain("renamed here");
  }, TIMEOUT);

  it("[C1] Escape on the menu of a tab behind does not move the keyboard to the tab in front", async () => {
    await mount(1);
    await secondChat();
    const behind = chatTabs()[0]!;
    const front = frontTab();
    expect(behind).not.toBe(front);
    behind.focus();
    await settle();
    await openMenuOf(behind);
    // The menu holds its own keyboard; Escape closes it as the keyboard does.
    const item = all('[role="menuitem"]')[0]!;
    item.focus();
    await settle();
    fireEvent.keyDown(item, { key: "Escape" });
    await settle(400);
    expect(document.querySelector('[role="menu"]'), "the menu closed").toBeNull();
    expect(behind.isConnected, "Escape closes no tab").toBe(true);
    expect(document.activeElement, "the keyboard stayed with the tab of the menu").toBe(behind);
  }, TIMEOUT);

  it("[S2] closing the Outline tab hands the keyboard to the chat that comes to the front", async () => {
    await mount(1);
    await pressClick(document.querySelector<HTMLElement>('[aria-label="Toggle table of contents"]')!);
    const outline = tabRow("toc");
    expect(outline.getAttribute("aria-selected")).toBe("true");
    await pressClick(closeOf(outline));
    expect(outline.isConnected).toBe(false);
    const place = frontTab();
    expect(place.getAttribute("data-rp-tab")).toMatch(/^chat:/);
    expect(document.activeElement).toBe(place);
  }, TIMEOUT);

  it("[C2][S5] the question asked first holds the keyboard; Cancel gives it back to the tab it came from, and the confirmed deletion gives it to the tab in front", async () => {
    await mount(1);
    await secondChat();
    const behind = chatTabs()[0]!;
    const front = frontTab();
    expect(behind).not.toBe(front);
    // The chat behind gets something to lose: it comes to the front, a line
    // waits in its field, chat 2 goes back in front, and the menu of the tab
    // behind asks for the deletion.
    await pressClick(behind);
    await ctrl("l");
    const field = document.querySelector<HTMLTextAreaElement>(".ai-panel .ai-composer-input")!;
    field.value = "keep me";
    fireEvent.input(field);
    await settle();
    await pressClick(front); // the parked draft makes the chat behind worth keeping
    behind.focus();
    await settle();
    await openMenuOf(behind);
    await pickMenuItem("Delete");
    const dialog = document.querySelector(DIALOG);
    expect(dialog, "the chat with something to lose asks first").not.toBeNull();
    expect(dialog!.contains(document.activeElement), "the question holds the keyboard").toBe(true);
    // Escape closes the question, as in the app test: what the strip owed the
    // keyboard before the question must land it back on the tab it came from.
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await settle(400);
    expect(document.querySelector(DIALOG)).toBeNull();
    expect(behind.isConnected, "Cancel keeps the chat").toBe(true);
    expect(behind.contains(document.activeElement), "Cancel gives the keyboard back to the tab it came from").toBe(true);
    expect(document.activeElement, "Cancel does not take the keyboard to the tab in front").not.toBe(front);

    await openMenuOf(behind);
    await pickMenuItem("Delete");
    await pressClick(dialogButton("Delete"));
    expect(document.querySelector(DIALOG)).toBeNull();
    expect(behind.isConnected).toBe(false);
    expect(document.activeElement, "the confirmed deletion does not leave the keyboard on the page").toBe(frontTab());
  }, TIMEOUT);

  it("[close] two closings one after the other: the last one says where the keyboard goes", async () => {
    await mount(1);
    await secondChat();
    await pressClick(closeOf(frontTab()));
    const second = frontTab();
    expect(document.activeElement).toBe(second);
    await pressClick(closeOf(second));
    expect(second.isConnected).toBe(false);
    expect(document.activeElement, "the last closing decides").toBe(frontTab());
  }, TIMEOUT);

  it("[S2] the panel closed while the keyboard was inside the strip gives it to the document of the pane in use", async () => {
    await mount(1);
    const row = frontTab();
    row.focus();
    await settle();
    // The toolbar's toggle answers without moving the focus, as the item of the
    // native menu does: the front chat, then the Outline, then the panel hides.
    const toggle = () => {
      fireEvent.click(document.querySelector('[aria-label="Toggle table of contents"]')!);
    };
    toggle();
    await settle(400);
    expect(tabRow("toc").getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement, "the tab that stayed keeps the keyboard").toBe(row);
    toggle();
    await settle(400);
    expect(document.querySelector(".toc-panel")!.classList.contains("toc-hidden"), "the panel hid").toBe(true);
    const place = document.activeElement!;
    expect(place).not.toBe(document.body);
    expect(paneAt(0).contains(place), "the document of the pane in use has the keyboard").toBe(true);
  }, TIMEOUT);

  it("[S6] the pane in use does not change because a tab of the panel closed, and Ctrl+1/2 still pick the pane", async () => {
    await mount(2);
    expect(activePane()).toBe("1");
    await ctrl("l");
    const row = frontTab();
    row.focus();
    await settle();
    await pressClick(closeOf(row));
    // Closing a panel tab changes the panel alone: the pane in use keeps its place.
    expect(activePane(), "the pane in use did not change").toBe("1");
    // The keys of the panes still answer afterwards. In Preview the keyboard
    // goes to the document (MRK-210), not to the editor behind it.
    await ctrl("1");
    expect(activePane()).toBe("0");
    expect(paneAt(0).contains(document.activeElement), "Ctrl+1 reached pane 0").toBe(true);
    await ctrl("2");
    expect(activePane()).toBe("1");
    expect(paneAt(1).contains(document.activeElement), "Ctrl+2 reached pane 1").toBe(true);
  }, TIMEOUT);
});
