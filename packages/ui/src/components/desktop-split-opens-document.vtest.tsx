// MRK-207 — "Split editor" opens the document of the pane in use in the new
// pane, in every way of splitting: the toolbar button, the key and the command
// of the palette (the toolbar of the extension shares the app-shell default).
// What waits off the disk is saved first and shows there too; a draft, an
// empty tab and no file leave the new pane empty. `Ctrl+\` again gives back
// one pane with no second tab of the same document, and the session of two
// panes of one document survives a restart.
//
// The real `App`, mounted: only the system (the disk, the dialogs, the window,
// the markdown worker) is simulated. happy-dom has no layout: the place of
// reading is checked in the app (tests/e2e/tauri/split-keeps-the-place.e2e.ts).
import { createComponent, flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { EditorView } from "@codemirror/view";
import { setOpenRoots, setTabSession } from "@markdraw/core/tabs.ts";
import type { FSEntry } from "@markdraw/core/types.ts";
import { switchLocale } from "@markdraw/i18n/solid";

const A = "/work/one";
/** The first import transforms the whole app. */
const TIMEOUT = 60_000;

// happy-dom dispatches `selectionchange` inside the update of a focused editor;
// a real browser queues it. Same guard as lib/dnd-html5-drop.vtest.ts.
document.addEventListener("selectionchange", (event) => event.stopImmediatePropagation(), true);

let disk: Map<string, string>;
/** What a write waits for: a disk that answers late. */
let slowDisk: Promise<void> | undefined;
/** The writes that were asked, and whether the disk refuses them. */
let writes: string[];
let isRefused: boolean;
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
  slowDisk = undefined;
  writes = [];
  isRefused = false;
  vi.useFakeTimers();
  localStorage.clear();
  switchLocale("en");
  disk = new Map([
    [`${A}/README.md`, "readme of one"],
    [`${A}/docs/page.md`, "page of one"],
    [`${A}/photo.png`, ""],
    [`${A}/paper.pdf`, ""],
    [`${A}/sketch.excalidraw`, '{"type":"excalidraw","elements":[]}'],
  ]);
  const callbacks: unknown[] = [];
  const invoke = async (command: string, args: Record<string, string>) => {
    switch (command) {
      case "read_dir": return readDir(args.path!);
      case "read_file":
        if (!disk.has(args.path!)) throw "No such file or directory (os error 2)";
        return disk.get(args.path!);
      case "write_file":
        writes.push(args.content!);
        await slowDisk;
        if (isRefused) throw "Permission denied (os error 13)";
        disk.set(args.path!, args.content!);
        return;
      case "open_directory_dialog": return null;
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
    invoke, convertFileSrc: (path: string) => `asset://${path}`, transformCallback: (callback: unknown) => callbacks.push(callback),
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

/** A pane comes back with these folders, and the tab of `path` in pane 0. */
async function mount(shown: { path: string; mode?: "edit" | "preview" } | null) {
  localStorage.setItem("markdraw-pane-layout", JSON.stringify({ paneCount: 1, activePaneIndex: 0 }));
  setOpenRoots([{ id: A, path: A }]);
  if (shown) {
    const id = `${A}::${shown.path}`;
    setTabSession(
      { tabs: [{ id, filePath: shown.path, rootId: A, fileName: shown.path.split("/").pop()!, isPinned: true, editorMode: "preview" }], activeTabId: id },
      "markdraw-tab-session-pane-0",
    );
  }
  const { App } = await import("../../../../apps/desktop/src/app.tsx");
  unmount = render(() => createComponent(App, {})).unmount;
  await settle(400);
}

/** The mounted app, if any, gone from the screen and from the variable. */
function teardown() {
  unmount?.();
  cleanup();
  unmount = undefined;
}

/** The app mounted again, with what the running one wrote to the storage. */
async function restart() {
  teardown();
  await settle();
  const { App } = await import("../../../../apps/desktop/src/app.tsx");
  unmount = render(() => createComponent(App, {})).unmount;
  await settle(400);
}

const all = (selector: string, root: ParentNode = document) => Array.from(root.querySelectorAll<HTMLElement>(selector));
const paneAt = (pane: number) => document.querySelector<HTMLElement>(`[data-pane-index="${pane}"]`)!;
const panes = () => all(".pane-view").length;
const tabsIn = (pane: number) => all(`[data-pane-index="${pane}"] [data-tab-id]`).map((el) => el.getAttribute("aria-label")!);
const editorOf = (pane: number) => EditorView.findFromDOM(paneAt(pane).querySelector<HTMLElement>(".cm-editor")!)!;
const textIn = (pane: number) => editorOf(pane).state.doc.toString();
const splitButton = () => document.querySelector<HTMLElement>("[aria-label='Split editor']")!;
const modeTab = (name: "Edit" | "Preview") => all(".toolbar [role='tab']").find((el) => el.textContent!.trim() === name)!;
const selectedMode = () => all(".toolbar [role='tab']").find((el) => el.getAttribute("aria-selected") === "true")!.textContent!.trim();
const emptyPrompt = (pane: number) => !!paneAt(pane).querySelector("h2")?.textContent?.includes("Select a file");
const guestOf = (pane: number) => paneAt(pane).querySelector("z-frame");

async function press(pane: HTMLElement) {
  fireEvent.mouseDown(pane);
  await settle();
}

async function click(el: HTMLElement) {
  fireEvent.pointerDown(el, { button: 0, pointerType: "mouse" });
  fireEvent.pointerUp(el, { button: 0, pointerType: "mouse" });
  fireEvent.click(el);
  await settle(400);
}

/** A key pressed where the focus is. */
async function key(k: string, opts: { ctrl?: boolean; shift?: boolean } = {}) {
  fireEvent.keyDown(document.activeElement ?? document.body, { key: k, ctrlKey: opts.ctrl ?? true, shiftKey: opts.shift ?? false });
  await settle();
}

async function runCommand(title: string) {
  await key("p", { shift: true });
  const option = all('[role="option"]').find((el) => el.textContent?.includes(title));
  expect(option, `the palette lists "${title}"`).toBeDefined();
  fireEvent.mouseDown(option!, { button: 0 });
  await settle(400);
}

function type(pane: number, text: string) {
  const view = editorOf(pane);
  view.dispatch({ changes: { from: view.state.doc.length, insert: text } });
  flush();
}

async function editMode() {
  await press(paneAt(0));
  await click(modeTab("Edit"));
}

describe("the split opens the document of the pane in use (MRK-207)", () => {
  it("the toolbar button: Edit shows the same text in the second pane, in Edit", async () => {
    await mount({ path: "docs/page.md" });
    await editMode();

    await click(splitButton());

    expect(panes()).toBe(2);
    expect(tabsIn(1)).toEqual(["page.md"]);
    expect(textIn(1)).toBe("page of one");
    // The mode of the first pane comes with the document.
    expect(selectedMode()).toBe("Edit");
    // The second pane has the focus, as it did with the empty pane.
    expect(document.querySelector(".pane-view-active")!.getAttribute("data-pane-index")).toBe("1");
  }, TIMEOUT);

  it("the key: Preview opens the document in the second pane, in Preview", async () => {
    await mount({ path: "docs/page.md" });
    await press(paneAt(0));

    await key("\\");

    expect(panes()).toBe(2);
    expect(tabsIn(1)).toEqual(["page.md"]);
    expect(selectedMode()).toBe("Preview");
    // The document is there: Edit shows its text.
    await click(modeTab("Edit"));
    expect(textIn(1)).toBe("page of one");
  }, TIMEOUT);

  it("the command of the palette: the same, with the tree's click as reference", async () => {
    await mount(null);
    await press(paneAt(0));
    await click(all(".tree-item").find((el) => el.textContent!.trim() === "README.md")!);
    await editMode();

    await runCommand("Split Editor");

    expect(panes()).toBe(2);
    expect(textIn(1)).toBe("readme of one");
  }, TIMEOUT);

  it("what was typed and is not on the disk shows in the second pane, and nothing is asked or lost", async () => {
    await mount({ path: "docs/page.md" });
    await editMode();
    type(0, " typed now");
    expect(disk.get(`${A}/docs/page.md`)).toBe("page of one"); // the autosave has not run yet

    await click(splitButton());

    // The split saved what waited, the way a left tab does, before opening.
    expect(disk.get(`${A}/docs/page.md`)).toBe("page of one typed now");
    expect(textIn(1)).toBe("page of one typed now");
    expect(document.querySelector("[role='dialog']")).toBeNull();

    // Typing in one of them asks nothing and loses nothing.
    type(1, " from two");
    await settle(1500);
    expect(document.querySelector("[role='dialog']")).toBeNull();
    expect(disk.get(`${A}/docs/page.md`)).toBe("page of one typed now from two");
    expect(textIn(1)).toBe("page of one typed now from two");
    expect(textIn(0)).toBe("page of one typed now");
  }, TIMEOUT);

  it("with a slow disk, what is typed in the first pane meanwhile shows in the second one too", async () => {
    await mount({ path: "docs/page.md" });
    await editMode();
    type(0, " typed now");
    let answer = () => {};
    slowDisk = new Promise((done) => { answer = done; });
    await click(splitButton());
    type(0, " and while it saves");
    answer();
    slowDisk = undefined;
    await settle(400);
    expect([textIn(0), textIn(1)]).toEqual(Array(2).fill("page of one typed now and while it saves"));
    expect(disk.get(`${A}/docs/page.md`)).toBe("page of one typed now and while it saves");
  }, TIMEOUT);

  it("a text that the disk refuses is tried once: the second pane shows the disk, and the first one keeps the text", async () => {
    await mount({ path: "docs/page.md" });
    await editMode();
    isRefused = true;
    type(0, " typed now");
    await click(splitButton());
    expect(writes).toEqual(["page of one typed now"]);
    expect([tabsIn(1), textIn(1)]).toEqual([["page.md"], "page of one"]);
    expect(textIn(0)).toBe("page of one typed now");
  }, TIMEOUT);

  it("with a slow disk, the file chosen meanwhile stays in the second pane, and a closed pane stays closed", async () => {
    for (const meanwhile of ["a file", "closed"]) {
      disk.set(`${A}/docs/page.md`, "page of one");
      await mount({ path: "docs/page.md" });
      await editMode();
      type(0, " typed now");
      let answer = () => {};
      slowDisk = new Promise((done) => { answer = done; });
      await click(splitButton());
      expect(tabsIn(1), meanwhile).toEqual([]);

      if (meanwhile === "closed") await key("\\");
      else await click(all(".tree-item").find((el) => el.textContent!.trim() === "README.md")!);
      answer();
      slowDisk = undefined;
      await settle(400);

      expect(disk.get(`${A}/docs/page.md`), meanwhile).toBe("page of one typed now");
      expect(tabsIn(0), meanwhile).toEqual(["page.md"]);
      if (meanwhile === "closed") expect(panes()).toBe(1);
      else expect(tabsIn(1)).toEqual(["README.md"]);
      teardown();
      await settle();
      localStorage.clear();
    }
  }, TIMEOUT);

  it("a draft, an empty tab and no file keep the second pane empty", async () => {
    await mount({ path: "docs/page.md" });
    await runCommand("New Scratch: Markdown");
    expect(tabsIn(0).some((name) => name.includes("Untitled"))).toBe(true);

    await key("\\");

    expect(panes()).toBe(2);
    expect(tabsIn(1)).toEqual([]);
    expect(emptyPrompt(1)).toBe(true);
    // The draft stays where it is, asked nothing: it is never in two panes.
    expect(tabsIn(0).length).toBe(2);
    expect(document.querySelector("[role='dialog']")).toBeNull();
    teardown();
    await settle();

    // An empty tab of "+": nothing to show.
    await mount({ path: "docs/page.md" });
    await press(paneAt(0));
    await click(paneAt(0).querySelector<HTMLElement>("[aria-label='New Tab']")!);
    await key("\\");
    expect(panes()).toBe(2);
    expect(tabsIn(1)).toEqual([]);
    expect(emptyPrompt(1)).toBe(true);
    teardown();
    await settle();

    // With no file open at all.
    localStorage.removeItem("markdraw-tab-session-pane-0");
    localStorage.removeItem("markdraw-tab-session-pane-1");
    await mount(null);
    await runCommand("Split Editor");
    expect(panes()).toBe(2);
    expect(tabsIn(1)).toEqual([]);
    expect(emptyPrompt(1)).toBe(true);
  }, TIMEOUT);

  it("an image, a PDF and a drawing open in the second pane too", async () => {
    for (const name of ["photo.png", "paper.pdf", "sketch.excalidraw"]) {
      await mount(null);
      await press(paneAt(0));
      await click(all(".tree-item").find((el) => el.textContent!.trim() === name)!);
      await settle(400);

      await key("\\");

      expect(panes(), name).toBe(2);
      expect(tabsIn(1), name).toEqual([name]);
      expect(emptyPrompt(1), name).toBe(false);
      if (name.endsWith(".excalidraw")) {
        // The one scene of the drawing is shown by both panes; what a pane
        // draws goes to it (the e2e drawing-both-panes, MRK-351).
        expect(guestOf(0), name).not.toBeNull();
        expect(guestOf(1), name).not.toBeNull();
      } else {
        expect(paneAt(1).querySelector(".media-filename")?.textContent, name).toBe(name);
      }
      teardown();
      await settle();
    }
  }, TIMEOUT);
});

describe("the split closes back to one pane with no second tab (MRK-207)", () => {
  it("Ctrl+\\ again gives one pane and one tab of the document", async () => {
    await mount({ path: "docs/page.md" });
    await editMode();
    await click(splitButton());

    await press(paneAt(0));
    await key("\\");

    expect(panes()).toBe(1);
    expect(tabsIn(0)).toEqual(["page.md"]);
    expect(textIn(0)).toBe("page of one");
  }, TIMEOUT);

  it("an edit in the second pane survives the collapse, once", async () => {
    await mount({ path: "docs/page.md" });
    await editMode();
    await click(splitButton());
    type(1, " edited in two");

    await press(paneAt(0));
    await key("\\");

    expect(panes()).toBe(1);
    expect(tabsIn(0)).toEqual(["page.md"]);
    expect(textIn(0)).toBe("page of one edited in two");
  }, TIMEOUT);

  it("edits in both panes collapse to one tab holding the newer text", async () => {
    await mount({ path: "docs/page.md" });
    await editMode();
    await click(splitButton());
    type(0, " older");
    await settle(1200);
    type(1, " newer");
    await settle(1500);

    await press(paneAt(0));
    await key("\\");

    expect(panes()).toBe(1);
    expect(tabsIn(0)).toEqual(["page.md"]);
    // The two panes hold divergent texts; the collapse keeps the newer one,
    // the way the newest text of two panes always wins (MRK-161).
    expect(textIn(0)).toBe("page of one newer");
  }, TIMEOUT);
});

describe("two panes of one document survive a restart (MRK-207)", () => {
  it("the session written with the split comes back as two panes of the document", async () => {
    await mount({ path: "docs/page.md" });
    await editMode();
    await click(splitButton());
    await settle(400);

    await restart();

    expect(panes()).toBe(2);
    expect(tabsIn(0)).toEqual(["page.md"]);
    expect(tabsIn(1)).toEqual(["page.md"]);
    expect(disk.get(`${A}/docs/page.md`)).toBe("page of one");
  }, TIMEOUT);
});
