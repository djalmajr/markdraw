// MRK-284 and MRK-285 — "Export PDF" with a PDF open saves a copy of the file.
//
// The real `App`, mounted: only the system (the disk, the dialog, the native
// menu, the printer) is simulated. The bytes and the refusals are of the Rust
// command, `save_file_copy` in apps/desktop/src-tauri/src/lib.rs.
import { createComponent, flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { setOpenRoots, setTabSession } from "@markdraw/core/tabs.ts";
import { toast } from "@ui-sdk/solid/toast";
import type { FSEntry } from "@markdraw/core/types.ts";
import { switchLocale } from "@markdraw/i18n/solid";

const ROOT = "/work/one";
/** The first import transforms the whole app. */
const TIMEOUT = 60_000;
const realSetTimeout = setTimeout;
const TREE: FSEntry[] = [
  { kind: "directory", name: "docs", path: "docs", children: [{ kind: "file", name: "paper.pdf", path: "docs/paper.pdf" }] },
  { kind: "file", name: "other.pdf", path: "other.pdf" },
  { kind: "file", name: "notes.md", path: "notes.md" },
  { kind: "file", name: "page.html", path: "page.html" },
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

/** The paper window of a Mac (`print_page.rs`): what it was asked, and the answer
 *  of each command, which the case gives when it wants the export to move. */
interface Paper {
  prepared: { address: string; waitMs: number }[];
  cancels: number;
  dialogs: { done: () => void; fail: (error: unknown) => void }[];
  answer: null | ((word: "loaded" | "missing" | Error) => void);
  /** What `cancel` waits for, when a case makes it slow. */
  slowCancel?: Promise<void>;
}
const freshPaper = (): Paper => ({ prepared: [], cancels: 0, dialogs: [], answer: null });
let paper: Paper;

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  switchLocale("en");
  picked = null;
  copied = async () => {};
  nativeText = undefined;
  paper = freshPaper();
  const callbacks: ((event: unknown) => void)[] = [];
  // The invoke of the app may arrive as (command, payload) or as one request
  // object: both shapes answer the same way here.
  invoke.mockImplementation(async (...callArgs: unknown[]) => {
    const [first, second] = callArgs as [unknown, unknown];
    const cmd = typeof first === "string" ? first : String((first as { cmd?: string })?.cmd ?? "");
    const payload = (typeof first === "string" ? second : (first as { payload?: unknown })?.payload) as
      | Record<string, unknown>
      | undefined;
    const options = payload?.options as { id?: string; text?: string } | undefined;
    switch (cmd) {
      case "read_dir": return TREE;
      case "read_file": return "# notes";
      case "save_file_dialog": return picked;
      case "save_file_copy": return copied();
      case "html_preview_register": return { token: "r0", entryRel: payload?.rel, ownRoot: false };
      case "page_print_prepare": {
        paper.prepared.push({ address: String(payload?.address), waitMs: Number(payload?.waitMs) });
        return new Promise((resolve, reject) => {
          paper.answer = (word) => (word instanceof Error ? reject(word) : resolve(word));
        });
      }
      case "page_print_run":
        return new Promise((resolve, reject) => {
          paper.dialogs.push({ done: () => resolve(undefined), fail: (error) => reject(error) });
        });
      case "page_print_cancel":
        paper.cancels += 1;
        return paper.slowCancel;
      case "plugin:menu|new":
        if (options?.id === "export-pdf") {
          nativeText = options.text;
          const handler = payload?.handler as { onmessage: (id: string) => void };
          clickNative = () => handler.onmessage("export-pdf");
        }
        return [options?.id === "export-pdf" ? 77 : 1, options?.id ?? "x"];
      case "plugin:menu|set_text":
        if (payload?.rid === 77) nativeText = payload.text as string;
        return;
      case "plugin:app|version": return "0.0.0";
      case "window_capabilities": return { minimize: true, maximize: true };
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
    // The store of the notices outlives the app: an old warning of another case
    // would answer for a new one of the next.
    toast.dismiss();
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

const calls = (command: string) =>
  invoke.mock.calls
    .filter(([first]) => (typeof first === "string" ? first === command : (first as { cmd?: string })?.cmd === command))
    .map(([first, second]) => (typeof first === "string" ? second : (first as { payload?: unknown })?.payload));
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
    expect(calls("save_file_dialog")).toEqual([{ callId: expect.any(String), defaultDir: `${ROOT}/docs`, defaultName: "paper.pdf" }]);
    expect(calls("save_file_copy")).toEqual([PAPER]);
    expect(calls("print_webview")).toEqual([]);
    expect(calls("write_file")).toEqual([]);
  }, TIMEOUT);

  it("a file at the top of the folder starts there", async () => {
    await mount([["other.pdf"]]);
    await WAYS["the native menu"]();
    expect(calls("save_file_dialog")).toEqual([{ callId: expect.any(String), defaultDir: ROOT, defaultName: "other.pdf" }]);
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
    expect(calls("save_file_dialog")).toEqual([{ callId: expect.any(String), defaultDir: `${ROOT}/docs`, defaultName: "paper.pdf" }]);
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

describe("export-pdf of a page on a Mac (MRK-390)", () => {
  const frameOf = () => document.querySelector<HTMLIFrameElement>("iframe.html-preview-frame")!;
  /** The notices of this case: what the toast of now says, not the region around it. */
  const toasts = () => Array.from(document.querySelectorAll("[data-slot='toast']"), (el) => el.textContent).join("\n");
  /** The page answers as `html_preview.rs` makes it: ready, then where it is.
   *  The spy rides the prototype: the overlay push can replace the element,
   *  and the page has to answer whichever frame is the live one. */
  function fakeFrame(frame: HTMLIFrameElement, answer?: unknown, at = /^[^:]+:\/\/[^/]*/.exec(frame.src)![0]) {
    const sent: unknown[] = [];
    vi.spyOn(Object.getPrototypeOf(frame) as object, "contentWindow", "get").mockReturnValue({
      postMessage: (message: unknown, to: string, [port]: [MessagePort]) => {
        // The browser gives it only to the origin that it is for.
        if (to !== "*" && to !== at) return;
        sent.push(message);
        port.onmessage = (event) => {
          sent.push(event.data);
          if (event.data === "where") port.postMessage(answer === undefined ? frame.src : answer);
        };
        port.postMessage("ready");
      },
    } as unknown as Window);
    return sent;
  }
  /** The messages of a port do not come with the clock of the test. */
  async function messages() {
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => realSetTimeout(r, 2));
      await settle();
    }
  }
  /** Mounts, fakes the page in the frame, asks for the export, and lets the
   *  page load: the export waits for it, and only then asks the frame. */
  async function mountAsked(platform: string, page: (frame: HTMLIFrameElement) => unknown) {
    vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
    // A notice of an earlier case lives as long as its own warning: let it end,
    // and take whatever it left on the screen, before this case can answer for it.
    await mount([["page.html", "notes.md"]]);
    // The live buffer arrives after the first paint and is pushed to the frame
    // with a debounce: the frame only settles into its final address after that.
    await wait(400);
    const frame = frameOf();
    page(frame);
    picked = "/home/me/page.pdf";
    await WAYS["the menu of the toolbar"]();
    await settle(1000);
    fireEvent.load(frameOf());
    // The export looks at the page again every 50ms.
    await wait(100);
    await messages();
    return frame;
  }

  it("the page prints by the paper window, and the export is not over before the dialog ends", async () => {
    let sent: unknown[] = [];
    await mountAsked("MacIntel", (f) => { sent = fakeFrame(f); });
    // The frame is asked where it is, and never told to print itself.
    expect(sent).toEqual(["markdraw-print", "where"]);
    expect(paper.prepared.map((each) => each.address)).toEqual([frameOf().src]);
    expect(paper.prepared[0]!.waitMs).toBeGreaterThan(0);
    paper.answer!("loaded");
    await settle();
    expect(paper.dialogs).toHaveLength(1);
    expect(calls("print_webview")).toEqual([]);
    // A second request does not begin with the dialog on the screen.
    await WAYS["the menu of the toolbar"]();
    expect(paper.prepared).toHaveLength(1);
    expect(paper.dialogs).toHaveLength(1);
    paper.dialogs[0]!.done();
    await settle();
    // The paper is given up once, even after a print: the system answers a
    // cancel that comes too late with nothing.
    expect(paper.cancels).toBe(1);
    expect(toasts()).not.toContain("printed as source text");
    expect(toasts()).not.toContain("is not complete");
  }, TIMEOUT);

  it("the page that a link led the frame to is the one the paper opens, part of the address with it", async () => {
    await mountAsked("MacIntel", (f) => fakeFrame(f, "markdraw-preview://r0/other/page.html#part"));
    expect(paper.prepared.map((each) => each.address)).toEqual(["markdraw-preview://r0/other/page.html#part"]);
    paper.answer!("loaded");
    await settle();
    paper.dialogs[0]!.done();
    await settle();
    expect(calls("print_webview")).toEqual([]);
    expect(toasts()).not.toContain("printed as source text");
    expect(toasts()).not.toContain("is not complete");
  }, TIMEOUT);

  it.each([
    ["another scheme", "https://evil.test/page.html"],
    ["another folder", "markdraw-preview://other/page.html"],
    ["no address at all", "not an address"],
  ])("a page that answers %s: the address of the frame is the one opened", async (_name, answer) => {
    await mountAsked("MacIntel", (f) => fakeFrame(f, answer));
    expect(paper.prepared.map((each) => each.address)).toEqual([frameOf().src]);
    paper.answer!("loaded");
    await settle();
    paper.dialogs[0]!.done();
    await settle();
    expect(calls("print_webview")).toEqual([]);
  }, TIMEOUT);

  it("a site in the frame that answers as a page of the folder is not asked: the source is printed", async () => {
    let sent: unknown[] = [];
    await mountAsked("MacIntel", (f) => { sent = fakeFrame(f, new URL("other.html", f.src).href, "https://site.test"); });
    await wait(600);
    expect(sent).toEqual([]);
    expect(paper.prepared).toEqual([]);
    expect(calls("print_webview")).toHaveLength(1);
    expect(toasts()).toContain("is printed as source text");
  }, TIMEOUT);

  it("a page of the web in the frame does not answer: its source is printed, with the notice", async () => {
    const sent: unknown[] = [];
    await mountAsked("MacIntel", (f) => {
      vi.spyOn(Object.getPrototypeOf(f) as object, "contentWindow", "get").mockReturnValue({
        postMessage: (message: unknown) => { sent.push(message); },
      } as unknown as Window);
    });
    await wait(600);
    expect(sent).toEqual(["markdraw-print"]);
    expect(paper.prepared).toEqual([]);
    expect(calls("print_webview")).toHaveLength(1);
    expect(toasts()).toContain("is printed as source text");
  }, TIMEOUT);

  it("a paper that answers that an image is missing says it, and the dialog comes anyway", async () => {
    await mountAsked("MacIntel", fakeFrame);
    paper.answer!("missing");
    await wait(100);
    await messages();
    await wait(20);
    expect(toasts()).toContain("could not be loaded: images");
    expect(paper.dialogs).toHaveLength(1);
    paper.dialogs[0]!.done();
    await settle();
    expect(calls("print_webview")).toEqual([]);
  }, TIMEOUT);

  it("the page made again while the paper prepares: cancel, and the paper is asked again", async () => {
    await mountAsked("MacIntel", fakeFrame);
    expect(paper.prepared).toHaveLength(1);
    fireEvent.load(frameOf());
    await wait(60);
    expect(paper.cancels).toBe(1);
    expect(paper.dialogs).toEqual([]);
    await messages();
    expect(paper.prepared).toHaveLength(2);
    paper.answer!("loaded");
    await settle();
    paper.dialogs[0]!.done();
    await settle();
    // The cancelled paper and the printed one: each is given up once.
    expect(paper.cancels).toBe(2);
    expect(calls("print_webview")).toEqual([]);
    expect(toasts()).not.toContain("printed as source text");
    expect(toasts()).not.toContain("Nothing was exported");
  }, TIMEOUT);

  it("a slow cancel ends before the paper is asked again: late, it would close the new one", async () => {
    let end!: () => void;
    await mountAsked("MacIntel", fakeFrame);
    paper.slowCancel = new Promise((done) => { end = done; });
    fireEvent.load(frameOf());
    await wait(60);
    await messages();
    await wait(600);
    expect([paper.cancels, paper.prepared.length]).toEqual([1, 1]);
    end();
    await wait(60);
    await messages();
    expect([paper.cancels, paper.prepared.length]).toEqual([1, 2]);
    paper.answer!("loaded");
    await settle();
    paper.dialogs[0]!.done();
    await settle();
  }, TIMEOUT);

  it("another document comes while the notice of what is missing is drawn: nothing is printed", async () => {
    await mountAsked("MacIntel", fakeFrame);
    paper.answer!("missing");
    await vi.waitFor(() => expect(toasts()).toContain("could not be loaded: images"), { interval: 1 });
    await click(paneAt(0).querySelectorAll<HTMLElement>(".tab-bar-item")[1]!);
    await wait(100);
    await messages();
    expect(paper.dialogs).toEqual([]);
    expect(calls("print_webview")).toEqual([]);
    expect(toasts()).toContain("Nothing was exported");
    expect(paper.cancels).toBe(1);
  }, TIMEOUT);

  it("another document comes to the pane while the paper prepares: cancel, nothing is printed, and the person is told", async () => {
    await mountAsked("MacIntel", fakeFrame);
    expect(paper.prepared).toHaveLength(1);
    await click(paneAt(0).querySelectorAll<HTMLElement>(".tab-bar-item")[1]!);
    await wait(60);
    await messages();
    await wait(20);
    expect(paper.cancels).toBe(1);
    expect(paper.dialogs).toEqual([]);
    expect(calls("print_webview")).toEqual([]);
    expect(toasts()).toContain("Nothing was exported");
  }, TIMEOUT);

  it("a paper that did not open: the source is printed, with the notice, and it is given up", async () => {
    await mountAsked("MacIntel", fakeFrame);
    paper.answer!(new Error("the paper did not open"));
    await wait(100);
    await messages();
    await wait(20);
    expect(paper.dialogs).toEqual([]);
    expect(calls("print_webview")).toHaveLength(1);
    expect(toasts()).toContain("is printed as source text");
    expect(paper.cancels).toBe(1);
  }, TIMEOUT);

  it("a paper that cannot print: the source is printed, with the notice", async () => {
    await mountAsked("MacIntel", fakeFrame);
    paper.answer!("loaded");
    await settle();
    paper.dialogs[0]!.fail(new Error("this macOS cannot print the page"));
    await wait(100);
    await messages();
    await wait(20);
    expect(calls("print_webview")).toHaveLength(1);
    expect(toasts()).toContain("is printed as source text");
  }, TIMEOUT);

  it("on Linux the page still prints itself: no paper command is ever asked", async () => {
    const sent: unknown[] = [];
    await mountAsked("Linux x86_64", (f) => {
      vi.spyOn(Object.getPrototypeOf(f) as object, "contentWindow", "get").mockReturnValue({
        postMessage: (message: unknown, _to: string, [port]: [MessagePort]) => {
          sent.push(message);
          port.onmessage = (event) => {
            sent.push(event.data);
            if (event.data === "images") port.postMessage("loaded");
          };
          port.postMessage("ready");
        },
      } as unknown as Window);
    });
    await wait(60);
    await messages();
    await wait(20);
    expect(sent).toEqual(["markdraw-print", "images", "print"]);
    expect(paper.prepared).toEqual([]);
    expect(paper.dialogs).toEqual([]);
    expect(calls("print_webview")).toEqual([]);
    expect(toasts()).not.toContain("printed as source text");
    expect(toasts()).not.toContain("is not complete");
  }, TIMEOUT);
});
