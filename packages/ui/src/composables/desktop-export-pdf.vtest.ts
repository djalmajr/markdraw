// MRK-284 and MRK-285 — "Export PDF" with a PDF open saves a copy of the file.
//
// The real `App`, mounted: only the system (the disk, the dialog, the native
// menu, the printer) is simulated. The bytes and the refusals are of the Rust
// command, `save_file_copy` in apps/desktop/src-tauri/src/lib.rs.
import { createComponent, flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { setOpenRoots, setTabSession } from "@markdraw/core/tabs.ts";
import type { FSEntry } from "@markdraw/core/types.ts";
import { switchLocale } from "@markdraw/i18n/solid";

const ROOT = "/work/one";
/** The first import transforms the whole app. */
const TIMEOUT = 60_000;
const TREE: FSEntry[] = [
  { kind: "directory", name: "docs", path: "docs", children: [{ kind: "file", name: "paper.pdf", path: "docs/paper.pdf" }] },
  { kind: "file", name: "other.pdf", path: "other.pdf" },
  { kind: "file", name: "notes.md", path: "notes.md" },
  { kind: "file", name: "photo.png", path: "photo.png" },
];

document.addEventListener("selectionchange", (event) => event.stopImmediatePropagation(), true);
vi.mock("pdfjs-dist", () => ({
  GlobalWorkerOptions: {},
  getDocument: () => ({ promise: new Promise(() => {}), destroy: async () => {} }),
}));

const invoke = vi.fn<(command: string, args: Record<string, unknown>) => Promise<unknown>>();
/** The answer of the save dialog; a promise keeps it open. */
let picked: Promise<string | null> | string | null;
/** The answer of the copy. */
let copied: () => Promise<void>;
/** The words of the export in the native menu, and what a click on it does. */
let nativeText: string | undefined;
let clickNative: () => void;
let unmount: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  switchLocale("en");
  picked = null;
  copied = async () => {};
  nativeText = undefined;
  const callbacks: ((event: unknown) => void)[] = [];
  invoke.mockImplementation(async (command, args) => {
    const options = args?.options as { id?: string; text?: string } | undefined;
    switch (command) {
      case "read_dir": return TREE;
      case "read_file": return "# notes";
      case "save_file_dialog": return picked;
      case "save_file_copy": return copied();
      case "plugin:menu|new":
        if (options?.id === "export-pdf") {
          nativeText = options.text;
          const handler = args.handler as { onmessage: (id: string) => void };
          clickNative = () => handler.onmessage("export-pdf");
        }
        return [options?.id === "export-pdf" ? 77 : 1, options?.id ?? "x"];
      case "plugin:menu|set_text":
        if (args.rid === 77) nativeText = args.text as string;
        return;
      case "plugin:app|version": return "0.0.0";
      case "get_startup_args":
      case "ai_mcp_list_servers":
      case "mcp_discover":
      case "skills_discover": return [];
      case "plugin:event|listen": return 1;
      case "plugin:window|is_visible": return true;
    }
  });
  vi.stubGlobal("fetch", async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) }));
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
    await settle();
    unmount?.();
    cleanup();
    await settle(3);
    vi.clearAllTimers();
  } finally {
    unmount = undefined;
    switchLocale("en");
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
const paneAt = (pane: number) => document.querySelector<HTMLElement>(`[data-pane-index="${pane}"]`)!;
const toasts = () => Array.from(document.querySelectorAll('[role="alert"], [role="status"]'), (el) => el.textContent).join("\n");

async function mount(tabs: string[][], active = 0) {
  localStorage.setItem("markdraw-pane-layout", JSON.stringify({ paneCount: tabs.length, activePaneIndex: active }));
  setOpenRoots([{ id: ROOT, path: ROOT }]);
  tabs.forEach((paths, pane) => {
    const saved = paths.map((path) => ({
      id: `${ROOT}::${path}`, filePath: path, rootId: ROOT, fileName: path.split("/").at(-1)!, isPinned: true, editorMode: "preview" as const,
    }));
    if (saved.length > 0) setTabSession({ tabs: saved, activeTabId: saved[0]!.id }, `markdraw-tab-session-pane-${pane}`);
  });
  const { App } = await import("../../../../apps/desktop/src/app.tsx");
  unmount = render(() => createComponent(App, {})).unmount;
  await settle();
  await wait(300);
}

async function focusPane(pane: number) {
  fireEvent.mouseDown(paneAt(pane));
  await settle();
}
async function click(el: HTMLElement) {
  fireEvent.pointerDown(el, { button: 0, pointerType: "mouse" });
  fireEvent.pointerUp(el, { button: 0, pointerType: "mouse" });
  fireEvent.click(el);
  await settle();
}
const labels = (role: string) => Array.from(document.querySelectorAll<HTMLElement>(`[role="${role}"]`));
const EXPORT = /export pdf|exportar pdf|copy…|cópia…|copia…/i;

/** The export in the menu of the toolbar, which this opens. */
async function inToolbarMenu() {
  await click(document.querySelector<HTMLElement>(".toolbar [aria-haspopup='menu']")!);
  return vi.waitFor(() => {
    flush();
    const items = labels("menuitem").filter((el) => EXPORT.test(el.textContent!));
    expect(items).toHaveLength(1);
    return items[0]!;
  });
}
/** The export in the command palette, which this opens. */
async function inPalette() {
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "p", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
  await settle();
  const options = labels("option").filter((el) => EXPORT.test(el.textContent!));
  expect(options).toHaveLength(1);
  return options[0]!;
}
async function escape() {
  (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  await wait(300);
}

const WAYS = {
  "the menu of the toolbar": async () => click(await inToolbarMenu()),
  "the command palette": async () => {
    (await inPalette()).dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
    await settle();
  },
  "the native menu": async () => { clickNative(); await settle(); },
};

const PAPER = { root: ROOT, relativePath: "docs/paper.pdf", target: "/home/me/copy.pdf" };

describe("export-pdf with a PDF open (MRK-284)", () => {
  it.each(Object.entries(WAYS))("%s asks beside the file, by its name, and copies it there", async (_way, run) => {
    await mount([["docs/paper.pdf"]]);
    picked = "/home/me/copy.pdf";
    await run();
    expect(calls("save_file_dialog")).toEqual([{ defaultDir: `${ROOT}/docs`, defaultName: "paper.pdf" }]);
    expect(calls("save_file_copy")).toEqual([PAPER]);
    expect(calls("print_webview")).toEqual([]);
    expect(calls("write_file")).toEqual([]);
  }, TIMEOUT);

  it("a file at the top of the folder starts there", async () => {
    await mount([["other.pdf"]]);
    await WAYS["the native menu"]();
    expect(calls("save_file_dialog")).toEqual([{ defaultDir: ROOT, defaultName: "other.pdf" }]);
  }, TIMEOUT);

  it("a dialog that is cancelled copies nothing and says nothing, and the next one works", async () => {
    await mount([["docs/paper.pdf"]]);
    const before = toasts();
    await WAYS["the native menu"]();
    expect(calls("save_file_copy")).toEqual([]);
    expect(toasts()).toBe(before);
    picked = "/home/me/copy.pdf";
    await WAYS["the native menu"]();
    expect(calls("save_file_copy")).toEqual([PAPER]);
  }, TIMEOUT);

  it("the menu of the toolbar closes at once, while the export still waits for an answer", async () => {
    await mount([["docs/paper.pdf"]]);
    const dialog = Promise.withResolvers<string | null>();
    picked = dialog.promise;
    await click(await inToolbarMenu());
    await wait(300);
    expect(calls("save_file_dialog")).toHaveLength(1);
    expect(labels("menuitem")).toEqual([]);
    dialog.resolve(null);
    await settle();
  }, TIMEOUT);

  it("another document and another pane while the dialog is open: the copy is of the file that was asked, once", async () => {
    await mount([["docs/paper.pdf", "other.pdf"], ["notes.md"]]);
    const dialog = Promise.withResolvers<string | null>();
    picked = dialog.promise;
    await WAYS["the native menu"]();
    await click(paneAt(0).querySelectorAll<HTMLElement>(".tab-bar-item")[1]!);
    await wait(300);
    expect(paneAt(0).querySelector(".media-filename")?.textContent).toBe("other.pdf");
    await WAYS["the native menu"]();
    await focusPane(1);
    await WAYS["the native menu"]();
    expect(calls("save_file_dialog")).toHaveLength(1);
    expect(calls("print_webview")).toEqual([]);
    dialog.resolve("/home/me/copy.pdf");
    await settle();
    expect(calls("save_file_copy")).toEqual([PAPER]);
  }, TIMEOUT);

  it("a second folder is opened with the PDF of the first on the screen: the copy is of the first", async () => {
    await mount([["docs/paper.pdf"]]);
    const answer = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command, args) => command === "open_directory_dialog" ? "/work/two" : answer(command, args));
    await click(document.querySelector<HTMLElement>(".toolbar [aria-haspopup='menu']")!);
    await click(labels("menuitem").find((el) => /open folder/i.test(el.textContent!))!);
    await wait(500);
    expect(calls("mcp_set_roots").at(-1)).toMatchObject({ roots: [{ path: ROOT }, { path: "/work/two" }] });
    expect(paneAt(0).querySelector(".media-filename")?.textContent).toBe("paper.pdf");
    picked = "/home/me/copy.pdf";
    await WAYS["the native menu"]();
    expect(calls("save_file_copy")).toEqual([PAPER]);
  }, TIMEOUT);

  it("in a split the action is of the pane in use", async () => {
    await mount([["docs/paper.pdf"], ["notes.md"]], 1);
    await WAYS["the native menu"]();
    expect(calls("print_webview")).toHaveLength(1);
    expect(calls("save_file_dialog")).toEqual([]);
    await focusPane(0);
    await WAYS["the native menu"]();
    expect(calls("print_webview")).toHaveLength(1);
    expect(calls("save_file_dialog")).toEqual([{ defaultDir: `${ROOT}/docs`, defaultName: "paper.pdf" }]);
  }, TIMEOUT);

  it("an image is still printed", async () => {
    await mount([["photo.png"]]);
    expect(nativeText).toBe("Export PDF");
    await WAYS["the native menu"]();
    expect(calls("print_webview")).toHaveLength(1);
    expect(calls("save_file_dialog")).toEqual([]);
  }, TIMEOUT);

  it.each([
    ["the file is gone", { step: "read", message: "No such file or directory (os error 2)" }, "Couldn't open “paper.pdf”"],
    ["the disk is full", { step: "write", message: "No space left on device (os error 28)" }, "“copy.pdf” could not be saved. There is no space left on the disk."],
  ])("%s: the person is told", async (_name, error, told) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await mount([["docs/paper.pdf"]]);
    picked = "/home/me/copy.pdf";
    copied = () => Promise.reject(error);
    await WAYS["the native menu"]();
    expect(document.body.textContent).toContain(told);
    expect(document.body.textContent).not.toContain("Your text is still here");
  }, TIMEOUT);
});

describe("export-pdf: the words of the action", () => {
  it.each([
    ["en", "Save a copy…", "Export PDF"],
    ["pt-BR", "Salvar uma cópia…", "Exportar PDF"],
    ["es", "Guardar una copia…", "Exportar PDF"],
  ] as const)("%s: they follow the document of the pane in use, everywhere", async (locale, copy, print) => {
    await mount([["docs/paper.pdf"], ["notes.md"]]);
    switchLocale(locale);
    await settle();
    for (const [pane, words] of [[0, copy], [1, print], [0, copy]] as const) {
      await focusPane(pane);
      expect(nativeText).toBe(words);
      expect((await inToolbarMenu()).textContent!.trim()).toBe(words);
      await escape();
      expect((await inPalette()).textContent).toContain(words);
      await escape();
    }
  }, TIMEOUT);
});

describe("export-pdf: what goes to the paper of a split", () => {
  /** The panes that `@media print` leaves on the paper. The splitter is not asked:
   *  happy-dom matches `:has()` with a chain inside too often. */
  async function onPaper() {
    const { readFileSync } = await import("node:fs");
    const css = readFileSync("src/styles/index.css", "utf8");
    const start = css.indexOf("@media print {");
    const print = css.slice(start, css.indexOf("\n}\n", start)).replace(/\/\*[\s\S]*?\*\//g, "");
    const hidden = [...print.matchAll(/\n {2}(\.panes-container[^{]*)\{\s*display: none !important;/g)].map((rule) => rule[1]!.trim());
    expect(hidden).toHaveLength(1);
    return [0, 1].filter((pane) => !paneAt(pane).matches(hidden[0]!));
  }

  it("a PDF beside the document that is exported stays out, on either side", async () => {
    await mount([["docs/paper.pdf"], ["notes.md"]], 1);
    expect(await onPaper()).toEqual([1]);
    unmount!();
    await mount([["notes.md"], ["docs/paper.pdf"]], 0);
    expect(await onPaper()).toEqual([0]);
  }, TIMEOUT);

  it("a document or an image beside it goes as before", async () => {
    await mount([["photo.png"], ["notes.md"]], 1);
    expect(await onPaper()).toEqual([0, 1]);
  }, TIMEOUT);
});
