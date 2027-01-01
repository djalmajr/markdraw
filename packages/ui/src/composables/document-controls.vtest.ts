// MRK-290 — a document is shown inside the page of the app, and acts only on itself.
//
// The real `App`, with a document that takes the names the app uses. What the
// filter does with each attribute is in lib/html-fragment.vtest.ts.
import { EditorView } from "@codemirror/view";
import { createComponent, flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { setChatSessionsIndex } from "@markdraw/core/ai-chat-sessions.ts";
import { setOpenRoots, setTabSession } from "@markdraw/core/tabs.ts";
import { switchLocale } from "@markdraw/i18n/solid";
import { installHyprlandMaximize } from "../../../../apps/desktop/src/lib/hyprland-maximize.ts";

const ROOT = "/work/one";
/** The first import transforms the whole app. */
const TIMEOUT = 60_000;
let files: Record<string, string>;
let printed: number;
/** What the app asked of the system. */
let asked: { command: string; args: Record<string, any> }[];
let callbacks: ((message: unknown) => void)[];
let unmount: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  switchLocale("en");
  files = {};
  printed = 0;
  asked = [];
  callbacks = [];
  const invoke = async (command: string, args: Record<string, any>) => {
    asked.push({ command, args });
    switch (command) {
      case "read_dir": return Object.keys(files).map((name) => ({ kind: "file", name, path: name }));
      case "read_file": return files[String(args.path).slice(ROOT.length + 1)];
      case "print_webview": printed++; return;
      case "plugin:menu|new": return [1, args.options?.id ?? "x"];
      case "plugin:app|version": return "0.0.0";
      case "get_startup_args":
      case "ai_mcp_list_servers":
      case "mcp_discover":
      case "skills_discover": return [];
      case "window_capabilities": return { minimize: true, maximize: true };
      case "plugin:event|listen": return 1;
      case "plugin:window|is_visible": return true;
    }
  };
  vi.stubGlobal("__TAURI_INTERNALS__", {
    invoke, convertFileSrc: (path: string) => `asset://${path}`,
    transformCallback: (callback: (message: unknown) => void) => callbacks.push(callback),
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
  });
  vi.stubGlobal("__TAURI_EVENT_PLUGIN_INTERNALS__", { unregisterListener: vi.fn() });
  // Each file is already what its conversion gives.
  vi.stubGlobal("Worker", class {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    postMessage({ id, processedContent }: { id: number; processedContent: string }) {
      queueMicrotask(() => this.onmessage?.({ data: { id, html: processedContent, error: null } }));
    }
    terminate() {}
    addEventListener() {}
    removeEventListener() {}
  });
});

afterEach(async () => {
  try {
    await settle();
    getSelection()!.removeAllRanges();
    unmount?.();
    cleanup();
    await settle();
    vi.clearAllTimers();
  } finally {
    unmount = undefined;
    localStorage.clear();
    vi.unstubAllEnvs();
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

const all = <T extends HTMLElement = HTMLElement>(selector: string, root: ParentNode = document) => Array.from(root.querySelectorAll<T>(selector));
const paneAt = (pane: number) => all(`[data-pane-index="${pane}"]`).find((el) => !el.closest(".doc-body"))!;
const documentAt = (pane: number) => paneAt(pane).querySelector<HTMLElement>(".doc-body")!;

/** One pane for each document, the first in use. */
async function mount(documents: string[], active = 0) {
  localStorage.setItem("markdraw-pane-layout", JSON.stringify({ paneCount: documents.length, activePaneIndex: active }));
  setOpenRoots([{ id: ROOT, path: ROOT }]);
  documents.forEach((text, pane) => {
    const path = `${pane}.md`;
    files[path] = text;
    const id = `${ROOT}::${path}`;
    setTabSession({ tabs: [{ id, filePath: path, rootId: ROOT, fileName: path, isPinned: true, editorMode: "preview" }], activeTabId: id }, `markdraw-tab-session-pane-${pane}`);
  });
  const { App } = await import("../../../../apps/desktop/src/app.tsx");
  const root = document.createElement("div");
  root.id = "root";
  document.body.append(root);
  const app = render(() => createComponent(App, {}), { container: root });
  unmount = () => { app.unmount(); root.remove(); };
  await settle(400);
  for (const pane of documents.keys()) expect(documentAt(pane).textContent).not.toBe("");
}

/** Gives an element of the document a name that the app uses. The cleaner takes the
 *  names of the app out of what a document writes, and does not see this one: as
 *  the ones in a drawing, or what is added to the document later. */
function take(pane: number, selector: string, name: string) {
  documentAt(pane).querySelector(selector)!.className = name;
}

async function click(el: HTMLElement) {
  fireEvent.pointerDown(el, { button: 0, pointerType: "mouse" });
  fireEvent.pointerUp(el, { button: 0, pointerType: "mouse" });
  fireEvent.click(el, { detail: 1 });
  await settle();
}
async function showMode(pane: number, label: string) {
  fireEvent.mouseDown(paneAt(pane));
  await settle();
  await click(all(".toolbar [role='tab']").find((el) => el.textContent!.trim() === label)!);
  await settle(300);
}
async function press(key: string, target: Element = document.activeElement!, keys: object = {}) {
  fireEvent.keyDown(target, { key, ...keys });
  await settle(50);
}
async function exportPdf() {
  await click(document.querySelector<HTMLElement>(".toolbar [aria-haspopup='menu']")!);
  await click(all("[role='menuitem']").find((el) => /Export PDF/.test(el.textContent!))!);
  await settle(300);
  expect(printed).toBe(1);
}
function send(event: string, payload: unknown) {
  const { args } = asked.findLast(({ command, args }) => command === "plugin:event|listen" && args.event === event)!;
  callbacks[args.handler - 1]!({ event, id: 1, payload });
}

describe("the window", () => {
  /** What a browser does with an id, and happy-dom does not. */
  function nameElementsOnWindow(name: string) {
    Object.defineProperty(window, name, { configurable: true, get: () => document.getElementById(name) ?? undefined });
    onTestFinished(() => { Reflect.deleteProperty(window, name); });
  }

  /** What the close button did. */
  const ends = () => asked.map(({ command }) => command).filter((command) => /exit|destroy|hide_main_window|window\|(?:hide|minimize)$/.test(command));

  it("a heading with the name of the update does not change what the close button does", async () => {
    vi.stubEnv("DEV", false);
    localStorage.setItem("markdraw-window-close-behavior", "tray");
    await mount(['<h1 id="__markdraw_updating">updating</h1>']);
    expect(document.getElementById("__markdraw_updating")!.localName).toBe("h1");
    nameElementsOnWindow("__markdraw_updating");
    send("tauri://close-requested", null);
    await settle(100);
    // For an update, the app would quit.
    expect(ends()).toEqual([expect.stringMatching(/hide|minimize/)]);
  }, TIMEOUT);

  it("quits while an update is on its way, also for who chose to keep the app running", async () => {
    vi.stubEnv("DEV", false);
    localStorage.setItem("markdraw-window-close-behavior", "tray");
    await mount(["<p>text</p>"]);
    const { installUpdate } = await import("../../../../apps/desktop/src/lib/updater.ts");
    const download = Promise.withResolvers<void>();
    const update = installUpdate({ download: () => download.promise, install: async () => {} });
    send("tauri://close-requested", null);
    await settle(100);
    download.reject(new Error("the test is over"));
    await update;
    expect(ends()).toEqual(["plugin:process|exit"]);
  }, TIMEOUT);

  it("is not moved nor maximized by a press on a document", async () => {
    await mount(['<p id="text" data-tauri-drag-region="">text</p>']);
    const calls: string[] = [];
    const remove = installHyprlandMaximize(window, async (command) => { calls.push(command); }, () => calls.push("drag"));
    try {
      const pressed = (el: Element) => fireEvent.mouseDown(el, { button: 0, detail: 2 });
      pressed(documentAt(0).querySelector("#text")!);
      expect(calls).toEqual([]);
      pressed(all("[data-tauri-drag-region]")[0]!);
      expect(calls).toEqual(["toggle_maximize_instant"]);
    } finally {
      remove();
    }
  }, TIMEOUT);
});

describe("the controls of the app", () => {
  it("a label presses the control of its own document, also with the same document beside it", async () => {
    const text = '<p><label for="agree"><b>Agree</b></label> <input type="checkbox" id="agree"></p>';
    await mount([text, text]);
    const boxes = [0, 1].map((pane) => documentAt(pane).querySelector("input")!);
    documentAt(1).querySelector("b")!.click();
    expect(boxes.map((box) => box.checked)).toEqual([false, true]);
    documentAt(0).querySelector("b")!.click();
    expect(boxes.map((box) => box.checked)).toEqual([true, true]);
  }, TIMEOUT);

  it("a choice in a document does not clear the one of the document beside it", async () => {
    const text = '<p>size <input type="radio" name="size" value="s"><input type="radio" name="size" value="m"></p>';
    await mount([text, text]);
    const [left, right] = [0, 1].map((pane) => all<HTMLInputElement>("input", documentAt(pane)));
    left![0]!.click();
    right![1]!.click();
    expect([...left!, ...right!].map((radio) => radio.checked)).toEqual([true, false, false, true]);
    left![1]!.click();
    expect([...left!, ...right!].map((radio) => radio.checked)).toEqual([false, true, false, true]);
  }, TIMEOUT);

  it("a palette names its own list, whatever a document calls the same", async () => {
    await mount(['<p>text<i id="palette-list"></i><i id="palette-row-0"></i></p>']);
    await press("p", document.body, { ctrlKey: true, code: "KeyP" });
    const input = document.querySelector(".quick-open-input")!;
    expect(["aria-controls", "aria-activedescendant"].map((name) => document.getElementById(input.getAttribute(name)!)!.getAttribute("role"))).toEqual(["listbox", "option"]);
    await press("Escape");
  }, TIMEOUT);

  it("no name that the app gives to its elements is on a document", async () => {
    const names = Array.from({ length: 1500 }, (_, i) => `<i id="cl-${i}"></i><i id="ui-sdk-cl-${i}-tab-ai"></i>`).join("");
    await mount([`<p>text${names}</p>`]);
    await press(",", document.body, { ctrlKey: true, code: "Comma" });
    await settle(300);
    const panel = document.querySelector(".settings-content")!;
    expect(document.getElementById(panel.getAttribute("aria-labelledby")!)!.getAttribute("role")).toBe("tab");
    const chat = all("[role='switch'][aria-labelledby]").map((el) => document.getElementById(el.getAttribute("aria-labelledby")!)!);
    expect(chat.length).toBeGreaterThan(0);
    expect(chat.filter((label) => documentAt(0).contains(label))).toEqual([]);
  }, TIMEOUT);
});

describe("the keys", () => {
  it("find opens in the document, wherever the focus is in it", async () => {
    await mount(['<div id="box"><button id="here">text</button></div>']);
    take(0, "#box", "editor-panel");
    documentAt(0).querySelector<HTMLElement>("#here")!.focus();
    await press("f", document.activeElement!, { ctrlKey: true });
    expect(all(".search-overlay-preview:not(.search-overlay-hidden)")).toHaveLength(1);
  }, TIMEOUT);

  it("find opens in the document also with the editor beside it", async () => {
    await mount(['<div id="box"><button id="here">text</button></div>']);
    await showMode(0, "Edit & Preview");
    take(0, "#box", "editor-panel");
    documentAt(0).querySelector<HTMLElement>("#here")!.focus();
    await press("f", document.activeElement!, { ctrlKey: true });
    expect(all(".search-overlay:not(.search-overlay-hidden)").map((el) => el.classList.contains("search-overlay-preview"))).toEqual([true]);
  }, TIMEOUT);

  it("the keys of the document stay on it while the search of the editor is open", async () => {
    await mount(['<div id="box"><button id="here">text</button></div>']);
    await showMode(0, "Edit & Preview");
    take(0, "#box", "editor-panel");
    const search = () => all(".search-overlay-editor:not(.search-overlay-hidden)").length;
    all(".cm-content")[0]!.focus();
    await press("f", document.activeElement!, { ctrlKey: true });
    expect(search()).toBe(1);
    documentAt(0).querySelector<HTMLElement>("#here")!.focus();
    // The browser presses the button only when nobody prevents the key.
    expect(fireEvent.keyDown(document.activeElement!, { key: "Enter" })).toBe(true);
    await press("Escape");
    expect(search()).toBe(1);
    all(".search-overlay-editor input")[0]!.focus();
    await press("Escape");
    expect(search()).toBe(0);
  }, TIMEOUT);

  it.each([["the editor", "cm-editor"], ["the chat", "ai-panel"]])("a selection goes to the chat from the text it was made in, beside what is called as %s", async (_what, name) => {
    await mount(['<div id="box"><button id="here">text</button></div><p id="chosen">chosen words</p>']);
    await showMode(0, "Edit & Preview");
    take(0, "#box", name);
    EditorView.findFromDOM(all(".cm-editor").find((el) => !el.closest(".doc-body"))!)!.dispatch({ selection: { anchor: 0, head: 4 } });
    documentAt(0).querySelector<HTMLElement>("#here")!.focus();
    getSelection()!.selectAllChildren(documentAt(0).querySelector("#chosen")!);
    await press("l", document.activeElement!, { ctrlKey: true, code: "KeyL" });
    await settle(300);
    // The name of a selection of the editor has its lines.
    expect(all<HTMLTextAreaElement>(".ai-composer-input").map((field) => field.value)).toEqual(["@0.md:sel "]);
  }, TIMEOUT);

  it("a palette that closes goes back to the pane in use", async () => {
    await mount(['<div id="box"><div tabindex="0" id="other">other</div></div>', "<p>used</p>"], 1);
    take(0, "#box", "pane-view-active");
    take(0, "#other", "cm-content");
    (document.activeElement as HTMLElement | null)?.blur();
    await press("p", document.body, { ctrlKey: true, code: "KeyP" });
    expect(document.activeElement!.className).toContain("quick-open-input");
    await press("Escape");
    expect(document.activeElement).toBe(documentAt(1).closest(".content"));
    expect(document.activeElement).toHaveAttribute("aria-label", "1.md");
  }, TIMEOUT);
});

describe("the menu of a picture", () => {
  it("closes with a press on the document", async () => {
    await mount(['<p><img src="a.png" alt="a"></p><p id="here">text</p>']);
    take(0, "#here", "img-size-menu");
    const menus = () => all(".img-size-menu").filter((el) => !el.closest(".doc-body"));
    await click(documentAt(0).querySelector("img")!);
    await settle(50);
    expect(menus()).toHaveLength(1);
    fireEvent.mouseDown(documentAt(0).querySelector("#here")!);
    await settle();
    expect(menus()).toHaveLength(0);
  }, TIMEOUT);
});

describe("what goes out of the app", () => {
  it("the text of a document stays on it after an export", async () => {
    await mount(['<p>first</p><pre class="print-text">second</pre>']);
    await exportPdf();
    expect(documentAt(0).textContent).toBe("firstsecond");
  }, TIMEOUT);

  it("the text that an export put beside the document leaves with the next one", async () => {
    await mount(["<p>first</p>"]);
    await showMode(0, "Edit");
    await exportPdf();
    expect(all(".print-text")).toHaveLength(1);
    printed = 0;
    await exportPdf();
    expect(all(".print-text")).toHaveLength(1);
  }, TIMEOUT);

  it("a document is on the paper beside the other, whatever its classes", async () => {
    await mount(["<p>first</p>", '<p>second</p>']);
    take(1, "p", "media-viewer-pdf");
    await exportPdf();
    expect(paneAt(1).hasAttribute("data-not-printed")).toBe(false);
  }, TIMEOUT);

  it("the text of an editor goes to the paper in its own pane", async () => {
    await mount(['<div data-pane-index="1"><div class="editor-container">first</div></div>', "<p>second</p>"]);
    await showMode(1, "Edit");
    await exportPdf();
    expect(all(".print-text").map((el) => [paneAt(1).contains(el), el.textContent])).toEqual([[true, "<p>second</p>"]]);
  }, TIMEOUT);

  describe("the selection that another program asks for", () => {
    async function selection() {
      send("mcp-state-request", { id: "q", kind: "selection" });
      await settle();
      return asked.findLast(({ command }) => command === "mcp_state_respond")!.args.response.data.selection;
    }

    it("is the one of the document, with the focus in what is called as the editor", async () => {
      await mount(['<div id="box"><button id="here">text</button></div><p id="chosen">chosen words</p>']);
      await showMode(0, "Edit & Preview");
      take(0, "#box", "cm-editor");
      const editor = EditorView.findFromDOM(all(".cm-editor").find((el) => !el.closest(".doc-body"))!)!;
      editor.dispatch({ selection: { anchor: 0, head: 4 } });
      documentAt(0).querySelector<HTMLElement>("#here")!.focus();
      getSelection()!.selectAllChildren(documentAt(0).querySelector("#chosen")!);
      expect(await selection()).toMatchObject({ source: "preview", text: "chosen words" });
    }, TIMEOUT);

    it.each([
      ['<div id="box">one </div><p>two</p>'],
      ['<p>one </p><div id="box">two</div>'],
    ])("goes from one part of the document to another: %s", async (html) => {
      await mount([html]);
      take(0, "#box", "doc-body");
      const [from, to] = Array.from(documentAt(0).children, (el) => el.firstChild!);
      getSelection()!.setBaseAndExtent(from!, 0, to!, 3);
      expect(await selection()).toMatchObject({ source: "preview", text: "one two" });
    }, TIMEOUT);
  });
});

describe("the chat", () => {
  const session = (id: string, isOpen: boolean) => ({ id, title: id, createdAt: 1, lastActiveAt: Date.now(), isArchived: false, isOpen });

  /** A document that says it is a menu, and the name of the chat being typed. */
  async function renameChat() {
    setChatSessionsIndex({ sessions: [session("now", true)], activeId: "now" });
    await mount(['<ul role="menu" tabindex="0"><li>text</li></ul>']);
    await press("l", document.body, { ctrlKey: true, code: "KeyL" });
    await settle(300);
    fireEvent.dblClick(document.querySelector('[data-rp-tab="chat:now"] .rp-tab-name') ?? document.querySelector('[data-rp-tab="chat:now"]')!);
    await settle(50);
    const field = document.querySelector<HTMLInputElement>(".rp-tab-rename")!;
    field.focus();
    fireEvent.input(field, { target: { value: "new name" } });
    await settle();
  }

  it("a new name of a chat waits while the menu of its tab is open", async () => {
    await renameChat();
    fireEvent.contextMenu(document.querySelector('[data-rp-tab="chat:now"]')!, { button: 2 });
    await settle(300);
    const menu = all('[role="menu"]').find((el) => !el.closest(".doc-body"))!;
    if (!menu.contains(document.activeElement)) menu.querySelector<HTMLElement>('[role="menuitem"]')!.focus();
    await settle(50);
    expect(document.querySelector<HTMLInputElement>(".rp-tab-rename")?.value).toBe("new name");
  }, TIMEOUT);

  it("a new name of a chat is kept when the focus goes to a document that says it is a menu", async () => {
    await renameChat();
    documentAt(0).querySelector("ul")!.focus();
    await settle(50);
    expect(document.querySelector(".rp-tab-rename")).toBeNull();
    expect(document.querySelector('[data-rp-tab="chat:now"]')!.textContent).toContain("new name");
  }, TIMEOUT);
  const composer = () => all<HTMLTextAreaElement>(".ai-composer-input").find((el) => !el.closest(".doc-body"))!;
  const question = () => all('[role="alertdialog"]').filter((el) => /Delete chat/.test(el.textContent!));

  it("asks before it deletes what was typed", async () => {
    setChatSessionsIndex({ sessions: [session("now", true)], activeId: "now" });
    await mount(['<div id="box">text<textarea></textarea></div>']);
    take(0, "#box", "ai-panel");
    take(0, "textarea", "ai-composer-input");
    await press("l", document.body, { ctrlKey: true, code: "KeyL" });
    await settle(300);
    fireEvent.input(composer(), { target: { value: "typed" } });
    await settle();
    fireEvent.contextMenu(document.querySelector('[data-rp-tab="chat:now"]')!, { button: 2 });
    await settle(50);
    await click(all("[role='menuitem']").find((el) => el.textContent!.trim() === "Delete")!);
    expect(question()).toHaveLength(1);
    await click(all("button", question()[0]!).find((el) => el.textContent!.trim() === "Cancel")!);
    await settle(300);
  }, TIMEOUT);

  it("takes the focus when a chat of the history opens", async () => {
    setChatSessionsIndex({ sessions: [session("now", true), session("before", false)], activeId: "now" });
    await mount(['<div id="box">text<textarea></textarea></div>']);
    take(0, "#box", "ai-panel");
    take(0, "textarea", "ai-composer-input");
    await press("l", document.body, { ctrlKey: true, code: "KeyL" });
    await settle(300);
    await click(document.querySelector<HTMLElement>('[aria-label="Chat history"]')!);
    await settle(50);
    await click(all(".rp-history-list li > button").find((el) => el.textContent!.includes("before"))!);
    await settle(500);
    expect(document.activeElement).toBe(composer());
  }, TIMEOUT);

  it("takes the focus after a menu of the tree, with a menu in the document", async () => {
    setChatSessionsIndex({ sessions: [session("now", true)], activeId: "now" });
    await mount(['<ul role="menu"><li>text</li></ul>']);
    await press("l", document.body, { ctrlKey: true, code: "KeyL" });
    await settle(300);
    composer().blur();
    fireEvent.contextMenu(all(".tree-item").find((el) => el.textContent!.includes("0.md"))!, { button: 2 });
    await settle(50);
    await click(all("[role='menuitem']").find((el) => /chat/i.test(el.textContent!))!);
    await settle(3_000);
    expect(document.activeElement).toBe(composer());
  }, TIMEOUT);
});
