// MRK-291 — an exported document comes out whole, and with nothing of the window.
//
// The real `App` with the real style sheet, asked what it computes on paper. It
// has no layout, so it cannot count the printed words: the printed file is read
// by tests/e2e/tauri/export-whole-document.e2e.ts. What it does see, in CI, is
// any box around a document that is clipped again, which is how the end of the
// text was lost, and any piece of the window that is printed again.
import { readFileSync } from "node:fs";
import { EditorView } from "@codemirror/view";
import { createComponent, flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { toast } from "@ui-sdk/solid/toast";
import { setOpenRoots, setTabSession } from "@markdraw/core/tabs.ts";
import { switchLocale } from "@markdraw/i18n/solid";

/** Mermaid does not run in happy-dom. A drawing is ready at once, or when the case says. */
const mermaid = vi.hoisted(() => ({ waits: false, drawings: [] as (() => void)[] }));
vi.mock(import("../lib/mermaid-frame.ts"), async (original) => ({
  ...await original(),
  renderInFrame: async (id: string, source: string) => {
    if (mermaid.waits) await new Promise<void>((draw) => mermaid.drawings.push(draw));
    return { svg: `<svg id="${id}" viewBox="0 0 100 50"><g><text>drawn ${source}</text></g></svg>` };
  },
}));

const ROOT = "/work/one";
/** The first import transforms the whole app. */
const TIMEOUT = 60_000;
const realSetTimeout = setTimeout;
const LONG = Array.from({ length: 400 }, (_, i) => `line ${i} of the text`).join("\n");
const FILES: Record<string, string> = { "a.md": LONG, "b.md": "# The other\n\ntext", "script.ts": `const last = 1;\n${LONG}` };

const BEFORE = Object.keys(FILES);

document.addEventListener("selectionchange", (event) => event.stopImmediatePropagation(), true);

let printed: number;
/** What the page was when the app asked the system to print it. */
let atPrint: (() => void) | undefined;
/** How long a conversion takes. */
let convertMs: number;
/** How long the disk takes to give a file. */
let readMs: number;
/** Not `undefined`: the next conversion waits here until the case lets it answer. */
let answerNow: (() => void) | null | undefined;
const images = { complete: true, broken: false };
let unmount: (() => void) | undefined;
let sheet: HTMLStyleElement;
const device = (window as unknown as { happyDOM: { settings: { device: { mediaType: string } } } }).happyDOM.settings.device;

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  switchLocale("en");
  printed = 0;
  atPrint = undefined;
  convertMs = 0;
  readMs = 0;
  answerNow = undefined;
  Object.assign(images, { complete: true, broken: false });
  mermaid.waits = false;
  // happy-dom loads no picture: each one is as loaded as the case says.
  vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockImplementation(() => images.complete);
  vi.spyOn(HTMLImageElement.prototype, "decode").mockImplementation(() => images.broken ? Promise.reject(new Error("broken")) : Promise.resolve());
  const invoke = async (command: string, args: Record<string, unknown>) => {
    switch (command) {
      case "read_dir": return Object.keys(FILES).map((name) => ({ kind: "file", name, path: name }));
      case "read_file": if (readMs) await new Promise((done) => setTimeout(done, readMs)); return FILES[String(args.path).slice(ROOT.length + 1)];
      case "print_webview": printed++; atPrint?.(); return;
      case "html_preview_register": return { token: "r0", entryRel: args.rel, ownRoot: false };
      case "plugin:menu|new": return [1, (args.options as { id?: string } | undefined)?.id ?? "x"];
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
    invoke, convertFileSrc: (path: string) => `asset://${path}`, transformCallback: () => 1,
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
  });
  vi.stubGlobal("__TAURI_EVENT_PLUGIN_INTERNALS__", { unregisterListener: vi.fn() });
  vi.stubGlobal("Worker", class {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    postMessage({ id, processedContent }: { id: number; processedContent: string }) {
      const html = processedContent.startsWith("<!--as is-->") ? processedContent : "<p>first</p><blockquote><p>last</p></blockquote>";
      const answer = () => this.onmessage?.({ data: { id, html, error: null } });
      if (answerNow !== undefined) answerNow = answer;
      else if (convertMs) setTimeout(answer, convertMs);
      else queueMicrotask(answer);
    }
    terminate() {}
    addEventListener() {}
    removeEventListener() {}
  });
  sheet = document.createElement("style");
  // In the order of the app: the sheet of the preview, then this one (main.tsx).
  // The directives of Tailwind are not CSS; its `@theme` and `@layer` blocks say
  // nothing about the paper.
  sheet.textContent = ["asciidoc.css", "index.css"].map((name) => readFileSync(`src/styles/${name}`, "utf8")).join("\n").replace(/^@(import|source|custom-variant)\b[^;]*;/gm, "");
  document.head.append(sheet);
});

afterEach(async () => {
  try {
    mermaid.waits = false;
    mermaid.drawings.splice(0).forEach((draw) => draw());
    await settle();
    unmount?.();
    cleanup();
    await settle();
    vi.clearAllTimers();
  } finally {
    unmount = undefined;
    device.mediaType = "screen";
    sheet.remove();
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    document.documentElement.classList.remove("dark");
    for (const name of Object.keys(FILES)) if (!BEFORE.includes(name)) delete FILES[name];
    vi.useRealTimers();
    toast.dismiss();
  }
});

async function settle(ms = 0) {
  for (let i = 0; i < 12; i++) {
    await vi.advanceTimersByTimeAsync(i === 0 ? ms : 0);
    flush();
  }
}

async function mount(files: string[], mode: "edit" | "split" | "preview") {
  localStorage.setItem("markdraw-pane-layout", JSON.stringify({ paneCount: files.length, activePaneIndex: 0 }));
  setOpenRoots([{ id: ROOT, path: ROOT }]);
  files.forEach((path, pane) => {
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
  if (mode === "preview") return;
  const label = mode === "edit" ? "Edit" : "Edit & Preview";
  for (const pane of files.keys()) {
    fireEvent.mouseDown(paneAt(pane));
    await settle();
    await click(all(".toolbar [role='tab']").find((el) => el.textContent!.trim() === label)!);
    await settle(300);
  }
}

const all = <T extends HTMLElement = HTMLElement>(selector: string, root: ParentNode = document) => Array.from(root.querySelectorAll<T>(selector));
const paneAt = (pane: number) => document.querySelector<HTMLElement>(`[data-pane-index="${pane}"]`)!;
async function click(el: HTMLElement) {
  fireEvent.pointerDown(el, { button: 0, pointerType: "mouse" });
  fireEvent.pointerUp(el, { button: 0, pointerType: "mouse" });
  fireEvent.click(el);
  await settle();
}
async function askToExport() {
  await click(document.querySelector<HTMLElement>(".toolbar [aria-haspopup='menu']")!);
  await vi.waitFor(() => { flush(); expect(all("[role='menuitem']").some((el) => /Export PDF/.test(el.textContent!))).toBe(true); });
  await click(all("[role='menuitem']").find((el) => /Export PDF/.test(el.textContent!))!);
}
async function exportPdf() {
  const before = printed;
  await askToExport();
  await settle(300);
  expect(printed).toBe(before + 1);
}
/** From here on the styles are the ones of the paper. happy-dom keeps what it
 *  computed until a style sheet changes. */
function onPaper(media: "print" | "screen" = "print") {
  device.mediaType = media;
  sheet.remove();
  document.head.append(sheet);
}
const shown = (el: Element) => {
  for (let e: Element | null = el; e; e = e.parentElement) if (getComputedStyle(e).display === "none") return false;
  return true;
};
function boxesAround(el: Element): HTMLElement[] {
  const boxes: HTMLElement[] = [];
  for (let e = el.parentElement; e && e !== document.body; e = e.parentElement) boxes.push(e);
  return boxes;
}

describe("the paper of an exported document (MRK-291)", () => {
  it.each(["preview", "split"] as const)("in %s, no box around a document cuts it, in either pane", async (mode) => {
    await mount(["a.md", "b.md"], mode);
    const documents = all(".doc-body");
    expect(documents).toHaveLength(2);
    const container = document.querySelector(".panes-container")!;
    expect(getComputedStyle(container).overflow).toBe("hidden");
    onPaper();
    for (const text of documents) {
      expect(shown(text)).toBe(true);
      expect(boxesAround(text)).toContain(container);
      for (const box of boxesAround(text)) {
        const { overflow, overflowY, height } = getComputedStyle(box);
        expect([box.className, overflow || overflowY || "visible", height || "auto"]).toEqual([box.className, "visible", "auto"]);
      }
    }
  }, TIMEOUT);

  it("nothing of the window is printed, and the pane that is not in use is not dimmed", async () => {
    await mount(["a.md", "b.md"], "split");
    const pieces = [".toolbar", ".sidebar", ".tab-bar", ".toc-panel", ".status-bar", ".content-toolbar", ".pane-splitter", ".editor-panel", ".content-panels > .resize-handle", "[data-slot='toast-region']"];
    for (const piece of pieces) expect([piece, all(piece).length > 0 && shown(all(piece)[0]!)]).toEqual([piece, true]);
    // The strip of a text that was not saved, the buttons of the window (not drawn on macOS) and a dialog.
    for (const name of ["pane-notice", "win-controls"]) document.querySelector(name === "pane-notice" ? ".pane-view" : "#root")!.append(Object.assign(document.createElement("div"), { className: name }));
    document.body.append(Object.assign(document.createElement("section"), { className: "beside-the-app" }));
    // A notice (toast) is a popover inside the app.
    const notice = Object.assign(document.createElement("div"), { className: "open-notice" });
    notice.setAttribute("popover", "manual");
    document.querySelector("#root")!.append(notice);
    notice.style.display = "block";
    expect(shown(notice)).toBe(true);
    try {
      onPaper();
      for (const piece of [...pieces, ".pane-notice", ".win-controls", ".beside-the-app", ".open-notice"]) {
        expect([piece, all(piece).filter(shown).length]).toEqual([piece, 0]);
      }
      expect(getComputedStyle(paneAt(1)).opacity).toBe("1");
      // The splitter kept the two texts apart.
      expect(parseFloat(getComputedStyle(document.querySelector(".panes-container")!).gap)).toBeGreaterThan(8);
    } finally {
      document.querySelector(".beside-the-app")!.remove();
    }
  }, TIMEOUT);

  it("the pages of a PDF beside the document are not printed, and the document takes the room", async () => {
    FILES["c.pdf"] = "";
    await mount(["b.md", "c.pdf"], "preview");
    expect(paneAt(1).querySelector(".media-viewer-pdf")).not.toBeNull();
    onPaper();
    expect([shown(paneAt(0)), shown(paneAt(1)), getComputedStyle(paneAt(0)).flex]).toEqual([true, false, "1 1 0%"]);
  }, TIMEOUT);

  it("the last block of a document leaves no margin below it, and the others keep theirs", async () => {
    await mount(["b.md"], "preview");
    const article = document.querySelector(".doc-body")!;
    article.innerHTML = "<p>first</p><ul><li>one</li><li><blockquote><p>before</p><p>last</p></blockquote></li></ul>";
    const blocks = all("*", article);
    for (const el of blocks) el.style.marginBottom = "16px";
    onPaper();
    // The end of the text is four boxes deep: the list, its last item, the quote, its last paragraph.
    expect(blocks.map((el) => [el.localName, getComputedStyle(el).marginBottom])).toEqual([
      ["p", "16px"], ["ul", "0px"], ["li", "16px"], ["li", "0px"], ["blockquote", "0px"], ["p", "16px"], ["p", "0px"],
    ]);
  }, TIMEOUT);

  it("in Edit there is no preview to print: the whole text of the editor goes to the paper, of both panes", async () => {
    await mount(["a.md", "script.ts"], "edit");
    expect(all(".doc-body")).toHaveLength(0);
    await exportPdf();
    const texts = () => all(".print-text");
    expect(texts().map((el) => [el.closest<HTMLElement>("[data-pane-index]")!.dataset.paneIndex, el.textContent])).toEqual([["0", LONG], ["1", FILES["script.ts"]]]);
    // The screen is as it was.
    expect(texts().map(shown)).toEqual([false, false]);
    expect(all(".cm-editor").map(shown)).toEqual([true, true]);
    onPaper();
    expect(texts().map(shown)).toEqual([true, true]);
    expect(all(".cm-editor").map(shown)).toEqual([false, false]);
    for (const text of texts()) for (const box of boxesAround(text)) {
      const { overflow, height } = getComputedStyle(box);
      expect([box.className, overflow || "visible", height || "auto"]).toEqual([box.className, "visible", "auto"]);
    }
    onPaper("screen");
    await exportPdf();
    expect(texts()).toHaveLength(2);
  }, TIMEOUT);

  it("in Edit, what was typed and is not saved goes to the paper", async () => {
    await mount(["a.md"], "edit");
    await exportPdf();
    EditorView.findFromDOM(document.querySelector<HTMLElement>(".cm-editor")!)!.dispatch({ changes: { from: 0, insert: "typed now\n" } });
    await settle();
    await exportPdf();
    expect(all(".print-text").map((el) => el.textContent)).toEqual([`typed now\n${LONG}`]);
  }, TIMEOUT);

  it("what is wider than the page is measured for the paper, and no box of the document cuts it", async () => {
    await mount(["b.md"], "preview");
    const article = document.querySelector<HTMLElement>(".doc-body")!;
    article.classList.remove("doc-tables-wrap");
    article.innerHTML = `<div class="table-wrapper"><table><tbody><tr><td id="c1">cell</td><td id="c2">wider cell</td></tr></tbody></table></div>
      <p class="katex-block"><span class="katex-display"><span class="katex" id="f"><span class="katex-mathml"><math></math></span><span class="katex-html" id="fh"><span class="katex-base">sum</span></span></span></span></p>
      <p><span class="katex" id="in"><span class="katex-html" id="ih"><span class="katex-base">x</span></span></span></p>
      <div class="frontmatter-value"><a class="frontmatter-link">address</a></div>
      <div class="doc-img-scroll"><img data-size="original"></div>
      <div class="kroki"><svg viewBox="0 0 2400 300" style="width: 2400px; height: 300px"></svg><svg id="fixed" width="900" height="300" style="height: 300px"></svg></div>`;
    const style = (selector: string) => getComputedStyle(article.querySelector(selector)!);
    expect([".table-wrapper", ".katex-display"].map((box) => style(box).overflowX)).toEqual(["auto", "auto"]);
    // happy-dom has no layout: give the pane and the drawn parts the widths a browser would.
    const rect = (width: number) => ({
      x: 0, y: 0, top: 0, left: 0, right: width, bottom: 20, width, height: 20, toJSON: () => ({}),
    } as DOMRect);
    vi.spyOn(document.querySelector(".pane-view")!, "getBoundingClientRect").mockReturnValue(rect(800));
    vi.spyOn(article, "getBoundingClientRect").mockReturnValue(rect(800));
    for (const [id, width] of Object.entries({ fh: 900, ih: 300, c1: 50, c2: 150 })) {
      const el = article.querySelector(`#${id}`)!;
      const target = el.querySelector(".katex-base") ?? el;
      vi.spyOn(target, "getBoundingClientRect").mockReturnValue({
        x: 0, y: 0, top: 0, left: 0, right: width, bottom: 20, width, height: 20, toJSON: () => ({}),
      } as DOMRect);
    }
    await exportPdf();
    expect(parseFloat(article.querySelector<HTMLElement>("#f")!.style.getPropertyValue("--paper-em"))).toBeGreaterThan(0);
    expect(article.querySelector<HTMLElement>("#in")!.parentElement!.classList.contains("paper-container")).toBe(false);
    expect(article.querySelector<HTMLElement>("#fixed")!.getAttribute("viewBox")).toBe("0 0 900 300");
    const table = article.querySelector<HTMLTableElement>("table")!;
    expect(table.hasAttribute("data-paper-measured")).toBe(true);
    expect(parseFloat(table.querySelector<HTMLElement>("#c1")!.style.getPropertyValue("--paper-word"))).toBeGreaterThan(0);
    expect(parseFloat(table.querySelector<HTMLElement>("#c2")!.style.getPropertyValue("--paper-word"))).toBeGreaterThan(parseFloat(table.querySelector<HTMLElement>("#c1")!.style.getPropertyValue("--paper-word")));
    expect(table.style.width).toBe("");

    onPaper();
    for (const box of [".table-wrapper", ".katex-display", ".doc-img-scroll"]) {
      expect([box, style(box).overflow]).toEqual([box, "visible"]);
    }
    for (const text of [".frontmatter-value", ".frontmatter-link"]) {
      expect([text, style(text).whiteSpace, style(text).overflowWrap]).toEqual([text, "normal", "anywhere"]);
    }
    expect(getComputedStyle(document.querySelector(".pane-view")!).containerType).toBe("inline-size");
    expect(getComputedStyle(article.querySelector("p")!).containerType).not.toBe("inline-size");
    expect([style("table").width, style("table").minWidth, style("table").tableLayout]).toEqual(["100%", "0", "auto"]);
    expect(style("td").minWidth).toContain("calc((100cqi");
    expect(article.querySelector<HTMLElement>("#c2")!.style.getPropertyValue("--paper-word")).toMatch(/px$/);
    expect(style("td").overflowWrap).toBe("anywhere");
    expect(style("img").maxWidth).toBe("100%");
    expect(style(".katex-display > .katex").whiteSpace).toBe("normal");
    expect(sheet.textContent).toContain("font-size: min(1em, calc(((100cqi - var(--paper-around, 0px)) * var(--paper-share, 1) - var(--paper-cell, 0px)) / var(--paper-em)))");
    // The number of a formula has its room at both sides, and only on paper.
    expect(sheet.textContent!.slice(sheet.textContent!.lastIndexOf("@media print {")).replace(/\s+/g, " "))
      .toContain(".doc-body .katex > .katex-html:has(> .katex-tag) { padding-inline: var(--paper-tag, 0px); }");
    expect(sheet.textContent).toContain("min(var(--paper-word, 0px), calc((100cqi - var(--paper-table-around, 0px)) * var(--paper-share, 0)))");
    const [scales, fixed] = all("svg", article).map((el) => getComputedStyle(el));
    expect([scales!.maxWidth, scales!.height]).toEqual(["100%", "auto"]);
    expect([fixed!.maxWidth, fixed!.height]).toEqual(["100%", "auto"]);
  }, TIMEOUT);

  it("with a preview on the screen, the text of the editor is not printed too", async () => {
    await mount(["a.md", "b.md"], "edit");
    await exportPdf();
    await click(all(".toolbar [role='tab']").find((el) => el.textContent!.trim() === "Preview")!);
    await settle(300);
    onPaper();
    expect(all(".print-text", paneAt(1)).filter(shown)).toEqual([]);
    expect(all(".doc-body", paneAt(1)).filter(shown)).toHaveLength(1);
    onPaper("screen");
    await exportPdf();
    expect(all(".print-text").map((el) => el.closest<HTMLElement>("[data-pane-index]")!.dataset.paneIndex)).toEqual(["0"]);
  }, TIMEOUT);
});

const AS_IS = "<!--as is-->";
const toasts = () => all("[data-slot='toast']").map((el) => el.textContent).join("\n");
const type = async (text: string) => {
  EditorView.findFromDOM(document.querySelector<HTMLElement>(".cm-editor")!)!.dispatch({ changes: { from: AS_IS.length, insert: text } });
  await settle();
};
const preview = (pane = 0) => paneAt(pane).querySelector(".doc-body")!.textContent;

describe("the export waits until the document is ready (MRK-298)", () => {
  it("the text typed just now is in the preview that is printed, and typing goes on while it waits", async () => {
    FILES["now.md"] = `${AS_IS}<p>old</p>`;
    await mount(["now.md"], "split");
    let onPaperThen = "";
    atPrint = () => { onPaperThen = preview()!; };
    convertMs = 400;
    await type("<p>typed </p>");
    expect(preview()).toBe("old");
    await askToExport();
    await settle(100);
    await type("<p>and more </p>");
    expect(printed).toBe(0);
    await settle(2000);
    expect(printed).toBe(1);
    expect(onPaperThen).toBe("and more typed old");
    expect(toasts()).toBe("");
  }, TIMEOUT);

  it.each(["now.md", "drawing.png"])("a picture that is loading is waited for, and the wait is on the screen: %s", async (name) => {
    FILES[name] = `${AS_IS}<p>text</p><img src="far.png" loading="lazy">`;
    await mount([name], "preview");
    images.complete = false;
    await askToExport();
    await settle(1500);
    expect(printed).toBe(0);
    expect(toasts()).toContain(`Exporting “${name}”`);
    // Off the screen, a lazy picture never loads.
    expect(all<HTMLImageElement>(".doc-body img").every((img) => img.getAttribute("loading") !== "lazy")).toBe(true);
    images.complete = true;
    await settle(100);
    expect(printed).toBe(1);
    expect(toasts()).toBe("");
  }, TIMEOUT);

  it("a file that is still being read is waited for", async () => {
    readMs = 3000;
    FILES["now.md"] = `${AS_IS}<p>arrived</p>`;
    await mount(["now.md"], "preview");
    let onPaperThen = "";
    atPrint = () => { onPaperThen = preview()!; };
    await askToExport();
    await settle(1000);
    expect(printed).toBe(0);
    await settle(2500);
    expect([printed, onPaperThen]).toEqual([1, "arrived"]);
  }, TIMEOUT);

  it("a diagram of the network is waited for, of both panes", async () => {
    const answers: ((svg: Response) => void)[] = [];
    vi.stubGlobal("fetch", () => new Promise((resolve) => answers.push(resolve)));
    FILES["now.md"] = `${AS_IS}<p>text</p>`;
    FILES["far.md"] = `${AS_IS}<p>text</p><div class="kroki" data-type="plantuml">a -> ${Math.random()}</div>`;
    await mount(["now.md", "far.md"], "preview");
    let shownThen = "";
    atPrint = () => { shownThen = paneAt(1).querySelector(".kroki")!.innerHTML; };
    await askToExport();
    await settle(3000);
    expect([answers.length, printed]).toEqual([1, 0]);
    answers[0]!(new Response('<svg viewBox="0 0 9 9"><text>drawn</text></svg>'));
    await settle(100);
    expect(printed).toBe(1);
    expect(shownThen).toContain("drawn");
  }, TIMEOUT);

  it("after 5 seconds it prints anyway and says what is missing; the next export works", async () => {
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    FILES["now.md"] = `${AS_IS}<p>text</p><img src="far.png"><div class="kroki" data-type="plantuml">a -> ${Math.random()}</div>`;
    await mount(["now.md"], "preview");
    images.complete = false;
    await askToExport();
    await settle(4800);
    expect(printed).toBe(0);
    await settle(200);
    expect(printed).toBe(1);
    expect(toasts()).toContain("“now.md” is not complete on the paper");
    expect(toasts()).toContain("images, diagrams.");
    expect(toasts()).not.toContain("Exporting");
    await askToExport();
    await settle(5000);
    expect(printed).toBe(2);
  }, TIMEOUT);

  it("a diagram of Mermaid that is never drawn does not hold the export: after 5 seconds it prints and says so", async () => {
    FILES["now.md"] = `${AS_IS}<p>text</p><div class="mermaid">never ${Math.random()}</div>`;
    mermaid.waits = true;
    await mount(["now.md"], "preview");
    await askToExport();
    await settle(4800);
    expect([mermaid.drawings.length, printed]).toEqual([1, 0]);
    await settle(200);
    expect(printed).toBe(1);
    expect(toasts()).toContain("could not be loaded: diagrams.");
  }, TIMEOUT);

  it("a text that arrives just when the last diagram is drawn is printed with its own diagram", async () => {
    FILES["now.md"] = `${AS_IS}<p>text</p>`;
    await mount(["now.md"], "split");
    let onPaperThen: string[] = [];
    atPrint = () => { onPaperThen = all(".doc-body .mermaid").map((el) => el.textContent!); };
    // The answer of the conversion comes some steps after the drawing: each number of steps is a case.
    for (let steps = 0; steps < 40; steps++) {
      const before = printed;
      const [first, second] = [`first ${steps} ${Math.random()}`, `second ${steps} ${Math.random()}`];
      const editor = EditorView.findFromDOM(document.querySelector<HTMLElement>(".cm-editor")!)!;
      const write = (source: string) => editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: `${AS_IS}<div class="mermaid">${source}</div>` } });
      mermaid.waits = true;
      write(first);
      await settle(1000);
      await askToExport();
      await settle(100);
      expect(mermaid.drawings).toHaveLength(1);
      answerNow = null;
      write(second);
      await settle(1000);
      expect([printed - before, answerNow]).toEqual([0, expect.any(Function)]);
      mermaid.waits = false;
      mermaid.drawings.splice(0).forEach((draw) => draw());
      for (let i = 0; i < steps; i++) await Promise.resolve();
      answerNow!();
      answerNow = undefined;
      await settle(1000);
      expect([steps, printed - before, onPaperThen]).toEqual([steps, 1, [`drawn ${second}`]]);
    }
  }, TIMEOUT);

  it("a picture that did not load is not waited for, and is in the notice", async () => {
    FILES["now.md"] = `${AS_IS}<p>text</p><img src="far.png">`;
    await mount(["now.md"], "preview");
    images.broken = true;
    await askToExport();
    await settle();
    expect(printed).toBe(1);
    expect(toasts()).toContain("could not be loaded: images.");
  }, TIMEOUT);

  it("a second export while one waits does nothing", async () => {
    FILES["now.md"] = `${AS_IS}<p>text</p><img src="far.png">`;
    await mount(["now.md"], "preview");
    images.complete = false;
    await askToExport();
    await settle(1500);
    // The menu waits for its item: the other way to ask is the palette.
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "p", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    await settle();
    const again = all("[role='option']").filter((el) => /Export PDF/.test(el.textContent!));
    expect(again).toHaveLength(1);
    again[0]!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
    await settle(500);
    images.complete = true;
    await settle(10_000);
    expect(printed).toBe(1);
  }, TIMEOUT);

  it("the document leaves the screen while it waits: no other one is printed, and the person is told", async () => {
    FILES["now.md"] = `${AS_IS}<p>text</p><img src="far.png">`;
    await mount(["now.md"], "preview");
    images.complete = false;
    await askToExport();
    await settle(500);
    fireEvent.click(all(".sidebar *").find((el) => el.textContent === "b.md" && el.children.length === 0)!);
    await settle(1000);
    expect(paneAt(0).querySelector(".doc-body img")).toBeNull();
    expect(toasts()).toContain("Nothing was exported");
    images.complete = true;
    await settle(10_000);
    expect(printed).toBe(0);
    await exportPdf();
  }, TIMEOUT);
});

describe("the paper is light, and the theme of the screen stays (MRK-298)", () => {
  const TOKENS = "comment prolog doctype cdata punctuation keyword atrule function class-name string char attr-value regex url number boolean constant operator entity symbol";

  it("in the dark theme, each colour of the document on paper is the one of the light theme", async () => {
    await mount(["b.md"], "preview");
    // happy-dom reads no rule inside `@layer`, where the values of each theme are.
    // Nor does it have the browser's own colour for `<mark>`.
    sheet.textContent = "mark { color: black }\n" + sheet.textContent!.replaceAll("@layer base {", "@media all {");
    const article = document.querySelector<HTMLElement>(".doc-body")!;
    const text = `<pre class="language-ts"><code class="language-ts">${TOKENS.split(" ").map((name) => `<span class="token ${name}">x</span>`).join("")}</code></pre>
      <code>inline</code><div class="admonitionblock note"></div><div class="tip"></div><mark>marked</mark><mark class="search-highlight">f</mark><mark class="search-highlight search-active">f</mark>
      <a href="#x">link</a><blockquote>quote</blockquote><table><tbody><tr><td>cell</td></tr></tbody></table><pre class="mermaid-error">error</pre><div class="error">error</div>`;
    const names = [...sheet.textContent!.matchAll(/^\s*(--[\w-]+):/gm)].map((found) => found[1]!).filter((name, i, every) => every.indexOf(name) === i);
    const look = () => {
      // New elements: happy-dom remembers which rules an element had under the other theme.
      article.innerHTML = text;
      return [document.documentElement, document.body, article, ...all("*", article)].map((el) => {
        const style = getComputedStyle(el);
        return [el === document.documentElement ? "html" : el.className || el.localName, style.color, style.background, style.backgroundColor, style.borderColor, style.outlineColor, ...(el === document.documentElement || /note|tip/.test(el.className) ? names.map((name) => `${name}: ${style.getPropertyValue(name).trim()}`) : [])];
      });
    };
    onPaper();
    const light = look();
    document.documentElement.classList.add("dark");
    onPaper("screen");
    expect(look()).not.toEqual(light);
    onPaper();
    expect(look()).toEqual(light);
  }, TIMEOUT);

  it("of a dark diagram the paper has the light drawing; without one, the dark one with its colours turned", async () => {
    await mount(["b.md"], "preview");
    document.documentElement.classList.add("dark");
    const article = document.querySelector<HTMLElement>(".doc-body")!;
    article.innerHTML = `<div class="mermaid" data-processed="true"><svg id="both"></svg><div class="print-diagram" style="display: none"><svg id="light"></svg></div></div><div class="mermaid" data-processed="true"><svg id="alone"></svg></div>`;
    const seen = () => ["both", "light", "alone"].map((id) => [id, shown(article.querySelector(`#${id}`)!), getComputedStyle(article.querySelector(`#${id}`)!).filter.includes("invert")]);
    onPaper("screen");
    expect(seen()).toEqual([["both", true, false], ["light", false, false], ["alone", true, false]]);
    onPaper();
    expect(seen()).toEqual([["both", false, false], ["light", true, false], ["alone", true, true]]);
  }, TIMEOUT);

  it("only a diagram that the app drew has its colours turned, and a picture in it is turned back", async () => {
    // The light drawing does not get ready: the dark one goes to the paper.
    FILES["now.md"] = `${AS_IS}<div class="mermaid">graph ${Math.random()}</div><div class="mermaid"><svg id="own"><rect fill="#ff0000"></rect></svg></div>`;
    await mount(["now.md"], "preview");
    document.documentElement.classList.add("dark");
    const [drawn, own] = all(".doc-body .mermaid").map((el) => el.querySelector("svg")!);
    expect([drawn!.textContent, own!.id]).toEqual([expect.stringContaining("drawn graph"), "own"]);
    drawn!.insertAdjacentHTML("beforeend", `<image href="a.png"></image><foreignObject><img src="a.png"></foreignObject>`);
    const turned = () => [drawn!, drawn!.querySelector("text")!, drawn!.querySelector("image")!, drawn!.querySelector("img")!, own!, own!.firstElementChild!].map((el) => [el.localName, getComputedStyle(el).filter.includes("invert")]);
    onPaper();
    // Turned with the drawing and once more alone, a picture has its own colours.
    expect(turned()).toEqual([["svg", true], ["text", false], ["image", true], ["img", true], ["svg", false], ["rect", false]]);
    onPaper("screen");
    expect(turned().some(([, turns]) => turns)).toBe(false);
  }, TIMEOUT);
});

describe("a .html file in the preview (MRK-297)", () => {
  const PAGE = "<!doctype html><p>the page</p>";
  /** What the frame was sent. The page answers as `html_preview.rs` makes it, or not at all. */
  async function open(answers: boolean, files = ["page.html"], platform = "Linux x86_64") {
    vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
    FILES["page.html"] = PAGE;
    const sent: unknown[] = [];
    await mount(files, "preview");
    const frame = document.querySelector<HTMLIFrameElement>("iframe.html-preview-frame")!;
    vi.spyOn(frame, "contentWindow", "get").mockReturnValue({
      postMessage: (message: unknown, _to: string, [port]: [MessagePort]) => {
        sent.push(message);
        if (!answers) return;
        port.onmessage = (event) => {
          sent.push(event.data);
          if (event.data === "images") port.postMessage("loaded");
        };
        port.postMessage("ready");
      },
    } as unknown as Window);
    return { frame, sent };
  }
  /** The messages of a port do not come with the clock of the test. */
  const messages = async () => { for (let i = 0; i < 10; i++) { await new Promise((r) => realSetTimeout(r, 2)); await settle(); } };

  it("the frame prints itself, once its page is loaded, and the page around it is not printed", async () => {
    const { frame, sent } = await open(true, ["page.html", "b.md"]);
    await askToExport();
    await settle(1000);
    expect(sent).toEqual([]);
    fireEvent.load(frame);
    await settle(100);
    await messages();
    expect(sent).toEqual(["markdraw-print", "images", "print"]);
    await settle(1000);
    expect(printed).toBe(0);
    expect(toasts()).toBe("");
  }, TIMEOUT);

  it("the page does not wait for the document of the other pane, which is not printed", async () => {
    FILES["now.md"] = `${AS_IS}<p>text</p><img src="far.png">`;
    const { frame, sent } = await open(true, ["page.html", "now.md"]);
    images.complete = false;
    fireEvent.load(frame);
    await askToExport();
    await settle(100);
    await messages();
    expect(sent).toEqual(["markdraw-print", "images", "print"]);
    expect(toasts()).toBe("");
  }, TIMEOUT);

  /** A picture of the page. One that waits for the screen asks for nothing until it is let. */
  function picture({ waits = false, ms = 0 as number | null, broken = false, sized = true } = {}) {
    const listeners: Record<string, (() => void)[]> = {};
    const load = () => {
      if (ms === null) return;
      setTimeout(() => {
        image.complete = true;
        if (!broken && sized) image.naturalWidth = 8;
        listeners[broken ? "error" : "load"]?.forEach((listener) => listener());
      }, ms);
    };
    const image = {
      localName: "img", shadowRoot: null, parentNode: null as unknown, naturalWidth: 0, complete: false,
      attributes: { src: "far.png" } as Record<string, string>,
      /** What was written on it, in order. */
      written: [] as string[],
      getAttribute: (name: string) => image.attributes[name] ?? null,
      setAttribute: (name: string, value: string) => { image.written.push(`${name}=${value}`); },
      get loading() { return waits ? "lazy" : "eager"; },
      set loading(value: string) {
        image.written.push(`loading=${value}`);
        if (waits && value === "eager") load();
        waits = value === "lazy";
      },
      decode: () => broken ? Promise.reject(new Error("broken")) : Promise.resolve(),
      addEventListener: (type: string, listener: () => void) => { (listeners[type] ??= []).push(listener); },
    };
    if (!waits) load();
    return image;
  }

  /** The script of html_preview.rs itself, in a window that does what the engines do: nothing is
   *  printed while something is on its way, and `stop` ends what is. The real engines were measured
   *  apart (MRK-298). The log has the pictures that were on the page when it was printed. */
  function scripted(frame: HTMLIFrameElement, pictures: () => unknown[], loads = true) {
    const rust = readFileSync("../../apps/desktop/src-tauri/src/html_preview.rs", "utf8");
    const script = /const PREVIEW_PRINT: &str = "[^]*?<script data-markdraw-preview>([^]*?)<\/script>";/.exec(rust)![1]!.replace(/\\\n/g, "");
    const log: string[] = [];
    let busy = true;
    let hears: ((event: unknown) => void) | undefined;
    const page = {
      parent: window,
      print: () => {
        let there = "";
        try { there = (pictures() as { complete: boolean }[]).map((image) => image.complete ? "+" : "-").join(""); } catch { /* The page changed it. */ }
        log.push(busy ? "held back" : `printed${there && ` ${there}`}`);
      },
      stop: () => { busy = false; },
      addEventListener: (_type: string, listener: (event: unknown) => void) => { hears = listener; },
      postMessage: (data: unknown, _to: string, ports: MessagePort[]) => hears!({ source: window, data, ports, stopImmediatePropagation() {} }),
    };
    new Function("window", "document", script)(page, { currentScript: { remove() {} }, readyState: loads ? "complete" : "loading", querySelectorAll: pictures });
    // What the page puts in their place later is not used.
    page.print = () => { log.push("the print of the page"); };
    page.stop = () => { log.push("the stop of the page"); };
    vi.spyOn(frame, "contentWindow", "get").mockReturnValue(page as unknown as Window);
    return log;
  }

  it.each([
    ["never finishes loading", false, 5000],
    ["is loaded, and keeps a request open", true, 100],
  ])("a page that %s is printed", async (_name, loads, after) => {
    const { frame } = await open(false);
    const log = scripted(frame, () => [], loads);
    if (loads) fireEvent.load(frame);
    await askToExport();
    if (!loads) {
      await settle(4800);
      expect(log).toEqual([]);
    }
    await settle(after);
    await messages();
    expect(log).toEqual(["printed"]);
    expect(printed).toBe(0);
    if (loads) expect(toasts()).toBe("");
    else expect(toasts()).toContain("“page.html” is not complete on the paper");
  }, TIMEOUT);

  describe("the images that a page loads only near the screen (MRK-308)", () => {
    const MISSING = "“page.html” is not complete on the paper";
    const asked = async (pictures: () => unknown[]) => {
      const { frame } = await open(false);
      const log = scripted(frame, pictures);
      fireEvent.load(frame);
      await askToExport();
      return log;
    };
    /** The clock of the test, with the messages that come meanwhile. */
    const pass = async (ms: number) => { for (let gone = 0; gone < ms; gone += 100) { await settle(100); await new Promise((r) => realSetTimeout(r, 1)); } };

    it("are asked for, also in a shadow root, and the paper waits for them", async () => {
      const inside = picture({ waits: true, ms: 1500 });
      const pictures = [picture(), picture({ waits: true, ms: 1000 }), picture({ waits: true, ms: 1000, sized: false })];
      const host = { localName: "x-box", shadowRoot: { querySelectorAll: () => [inside] }, complete: true };
      const log = await asked(() => [...pictures, host]);
      await pass(1200);
      expect(log).toEqual([]);
      expect(toasts()).toContain("Exporting “page.html”…");
      await pass(600);
      expect(log).toEqual(["printed ++++"]);
      expect(inside.complete).toBe(true);
      expect(toasts()).toBe("");
    }, TIMEOUT);

    it("one that never answers holds the paper for 5 seconds at most, and the notice says it", async () => {
      const pictures = [picture({ waits: true, ms: 10 }), picture({ waits: true, ms: null })];
      const log = await asked(() => pictures);
      await pass(4600);
      expect(log).toEqual([]);
      await pass(600);
      expect(log).toEqual(["printed +-"]);
      expect(toasts()).toContain(MISSING);
      expect(toasts()).toContain("Not ready in time, or could not be loaded: images.");
    }, TIMEOUT);

    it("one that is broken is not waited for, and is in the notice; a place with no picture is not", async () => {
      const log = await asked(() => [picture({ waits: true, ms: 10, broken: true })]);
      await pass(400);
      expect(log).toHaveLength(1);
      expect(toasts()).toContain("could not be loaded: images.");
      toast.dismiss();
      await settle(500);
      expect(toasts()).toBe("");
      cleanup();
      unmount!();
      const empty = { ...picture({ broken: true, ms: null }), getAttribute: () => null };
      const other = await asked(() => [empty]);
      await pass(400);
      expect(other).toHaveLength(1);
      expect(toasts()).toBe("");
    }, TIMEOUT);

    it("the wait for the page and the wait for its images are the same 5 seconds", async () => {
      const { frame } = await open(false);
      const log = scripted(frame, () => [picture({ waits: true, ms: null })]);
      await askToExport();
      await pass(3000);
      fireEvent.load(frame);
      await pass(1600);
      expect(log).toEqual([]);
      await pass(600);
      expect(log).toHaveLength(1);
    }, TIMEOUT);

    it.each<[string, () => () => unknown[], boolean]>([
      ["adds images for ever", () => { const all: unknown[] = []; return () => { for (let i = 0; i < 9; i++) all.push(picture({ waits: true, ms: 10 })); return all; }; }, false],
      ["changed what an image is", () => () => [Object.defineProperty({ ...picture() }, "loading", { get() { throw new Error("changed"); } })], true],
      ["changed how a page is read", () => () => { throw new Error("changed"); }, true],
    ])("a page that %s is printed once", async (_name, make, notice) => {
      const { frame } = await open(false);
      const pictures = make();
      const log = scripted(frame, pictures);
      fireEvent.load(frame);
      await askToExport();
      // Our script still answers: the 5 seconds are not spent.
      await pass(800);
      expect(log).toHaveLength(1);
      await pass(5200);
      expect(log.filter((line) => line.startsWith("printed"))).toHaveLength(1);
      expect(printed).toBe(0);
      expect(toasts().includes(MISSING)).toBe(notice);
    }, TIMEOUT);

    /** A page that says what it wants to the app. */
    async function liar(frame: HTMLIFrameElement, answer: (port: MessagePort, data: unknown) => void) {
      const sent: unknown[] = [];
      vi.spyOn(frame, "contentWindow", "get").mockReturnValue({
        postMessage: (message: unknown, _to: string, [port]: [MessagePort]) => {
          sent.push(message);
          port.onmessage = (event) => { sent.push(event.data); answer(port, event.data); };
          answer(port, message);
        },
      } as unknown as Window);
      fireEvent.load(frame);
      await askToExport();
      return sent;
    }
    it.each<[string, (port: MessagePort, data: unknown) => void, number, boolean]>([
      ["answers many times", (port, data) => { for (const word of data === "markdraw-print" ? ["ready", "ready", "ready"] : data === "images" ? ["loaded", "missing", "loaded"] : []) port.postMessage(word); }, 600, false],
      ["answers with other words", (port, data) => { if (data !== "print") port.postMessage(data === "images" ? { type: "loaded", url: "https://a.test/" } : "print"); }, 5400, true],
      ["says that it is ready, and no more", (port, data) => { if (data === "markdraw-print") port.postMessage("ready"); }, 5400, true],
    ])("a page that %s is asked to print once, and nothing else", async (_name, answer, ms, notice) => {
      const { frame } = await open(false);
      const invoked = vi.spyOn((globalThis as unknown as { __TAURI_INTERNALS__: { invoke: () => unknown } }).__TAURI_INTERNALS__, "invoke");
      const sent = await liar(frame, answer);
      await pass(ms);
      expect(sent).toEqual(["markdraw-print", "images", "print"]);
      await pass(6000);
      expect(sent).toEqual(["markdraw-print", "images", "print"]);
      expect(printed).toBe(0);
      expect(invoked.mock.calls.flat().filter((name) => /print|open/.test(String(name)))).toEqual([]);
      expect(toasts().includes(MISSING)).toBe(notice);
    }, TIMEOUT);

    it("a page that reloads itself without a pause is printed after 5 seconds, once, and the notice says it", async () => {
      const { frame } = await open(false);
      const log = scripted(frame, () => [picture({ waits: true, ms: null })]);
      fireEvent.load(frame);
      await askToExport();
      let ended = -1;
      for (let gone = 0; gone < 7000; gone += 20) {
        await settle(20);
        await new Promise((r) => realSetTimeout(r, 1));
        if (gone % 40 === 0) fireEvent.load(frame);
        if (ended < 0 && log.length > 0) ended = gone;
      }
      expect(ended).toBeGreaterThan(4500);
      expect(ended).toBeLessThan(5500);
      expect([log, printed]).toEqual([["printed -"], 0]);
      expect(toasts()).toContain("could not be loaded: images");
    }, TIMEOUT);

    /** The page in Edit & Preview, with an image that never comes, and what is written then. */
    async function typeDuringTheWait(text: string) {
      vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
      FILES["page.html"] = PAGE;
      await mount(["page.html"], "split");
      const frame = document.querySelector<HTMLIFrameElement>("iframe.html-preview-frame")!;
      const log = scripted(frame, () => [picture({ waits: true, ms: null })]);
      fireEvent.load(frame);
      await askToExport();
      await pass(500);
      const editor = EditorView.findFromDOM(document.querySelector<HTMLElement>(".cm-editor")!)!;
      editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: text } });
      await pass(600);
      return log;
    }

    it("a page that is made again during the wait is asked again, and the old one is not", async () => {
      const old = await typeDuringTheWait("<p>new</p>");
      const frame = document.querySelector<HTMLIFrameElement>("iframe.html-preview-frame")!;
      const log = scripted(frame, () => []);
      fireEvent.load(frame);
      await pass(500);
      expect([old, log, printed]).toEqual([[], ["printed"], 0]);
      expect(toasts()).toBe("");
    }, TIMEOUT);

    // The images come before the new text is on the page: 350 ms after the last key.
    it("a text typed during the wait is on the paper, also when the images come right after it", async () => {
      vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
      FILES["page.html"] = PAGE;
      await mount(["page.html"], "split");
      const frameNow = () => document.querySelector<HTMLIFrameElement>("iframe.html-preview-frame")!;
      const old = scripted(frameNow(), () => [picture({ waits: true, ms: 600 })]);
      fireEvent.load(frameNow());
      await askToExport();
      await pass(500);
      const editor = EditorView.findFromDOM(document.querySelector<HTMLElement>(".cm-editor")!)!;
      editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: "<p>new</p>" } });
      await pass(700);
      expect(old).toEqual([]);
      const log = scripted(frameNow(), () => []);
      fireEvent.load(frameNow());
      await pass(400);
      expect([old, log, printed]).toEqual([[], ["printed"], 0]);
      expect(toasts()).toBe("");
    }, TIMEOUT);

    it("a text that is typed up to the end of the 5 seconds: the old page is printed, and the notice says that it is not all", async () => {
      vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
      FILES["page.html"] = PAGE;
      await mount(["page.html"], "split");
      const frame = document.querySelector<HTMLIFrameElement>("iframe.html-preview-frame")!;
      const log = scripted(frame, () => [picture({ waits: true, ms: null })]);
      fireEvent.load(frame);
      await askToExport();
      const editor = EditorView.findFromDOM(document.querySelector<HTMLElement>(".cm-editor")!)!;
      for (let i = 0; i < 27; i += 1) {
        editor.dispatch({ changes: { from: 0, insert: "a" } });
        await pass(200);
      }
      expect(log).toEqual(["printed -"]);
      expect(toasts()).toContain("could not be loaded: images, the page, which was still loading.");
    }, TIMEOUT);

    it("after the paper, an image that did not come waits for the screen again, with the address of now", async () => {
      const [came, cut, changed, listed, plain] = [picture({ waits: true, ms: 10 }), picture({ waits: true, ms: null }), picture({ waits: true, ms: null }), picture({ waits: true, ms: null }), picture({ ms: 0 })];
      const source = { ...picture(), written: [] as string[], attributes: { srcset: "b.png" } as Record<string, string> };
      source.getAttribute = (name) => source.attributes[name] ?? null;
      source.setAttribute = (name, value) => { source.written.push(`${name}=${value}`); };
      listed.attributes = {};
      listed.parentNode = { localName: "picture", querySelectorAll: () => [source] };
      const log = await asked(() => [came, cut, changed, listed, plain]);
      await pass(500);
      changed.attributes.src = "other.png";
      expect([came, cut, plain].map(({ written }) => written)).toEqual([["loading=eager"], ["loading=eager"], []]);
      await pass(4800);
      expect(log).toEqual(["printed +---+"]);
      expect([came, cut, changed, listed, plain].map(({ written }) => written)).toEqual([
        ["loading=eager", "loading=lazy"],
        ["loading=eager", "loading=lazy", "src=far.png"],
        ["loading=eager", "loading=lazy", "src=other.png"],
        ["loading=eager", "loading=lazy"],
        [],
      ]);
      expect(source.written).toEqual(["srcset=b.png"]);
    }, TIMEOUT);

    it("after the paper, an image that came and got another address meanwhile is asked for again", async () => {
      const [came, swapped] = [picture({ waits: true, ms: 10 }), picture({ waits: true, ms: 10 })];
      await asked(() => [came, swapped, picture({ waits: true, ms: null })]);
      await pass(500);
      // The old picture is still the one that is seen.
      swapped.attributes.src = "other.png";
      swapped.complete = false;
      await pass(4800);
      expect([came, swapped].map(({ written }) => written)).toEqual([
        ["loading=eager", "loading=lazy"],
        ["loading=eager", "loading=lazy", "src=other.png"],
      ]);
    }, TIMEOUT);

    it("an image with only a list of addresses, or in a picture, is waited for too", async () => {
      const [list, inside] = [picture({ waits: true, ms: 700 }), picture({ waits: true, ms: 1200 })];
      list.attributes = { srcset: "far.png 2x" };
      inside.attributes = {};
      inside.parentNode = { localName: "picture", querySelectorAll: () => [] };
      const log = await asked(() => [list, inside]);
      await pass(1000);
      expect(log).toEqual([]);
      await pass(500);
      expect(log).toEqual(["printed ++"]);
    }, TIMEOUT);

    it("a page that ends loading while the notice is drawn is asked again: its source is not printed", async () => {
      const { frame } = await open(false);
      const old = scripted(frame, () => [], false);
      await askToExport();
      await pass(4900);
      for (let ms = 0; ms < 500 && !toasts().includes(MISSING); ms += 10) { await settle(10); await new Promise((r) => realSetTimeout(r, 1)); }
      expect(toasts()).toContain(MISSING);
      const log = scripted(frame, () => []);
      fireEvent.load(frame);
      await pass(400);
      expect([old, log, printed, all(".print-text").length]).toEqual([[], ["printed"], 0, 0]);
      expect(toasts()).not.toContain("source text");
    }, TIMEOUT);

    it("another document comes to the pane while the page is asked again: nothing is printed, and the person is told", async () => {
      const { frame } = await open(false, ["page.html", "b.md"]);
      const old = scripted(frame, () => [], false);
      await askToExport();
      await pass(4900);
      for (let ms = 0; ms < 500 && !toasts().includes(MISSING); ms += 10) { await settle(10); await new Promise((r) => realSetTimeout(r, 1)); }
      expect(toasts()).toContain(MISSING);
      // The page that came does not answer for half a second.
      const asks: unknown[] = [];
      vi.spyOn(frame, "contentWindow", "get").mockReturnValue({ postMessage: (message: unknown) => { asks.push(message); } } as unknown as Window);
      fireEvent.load(frame);
      await pass(200);
      expect(asks).toEqual(["markdraw-print"]);
      await click(document.querySelector<HTMLElement>('[data-pane-index="0"] [aria-label^="Close"]')!);
      await pass(800);
      expect([old, printed, all(".print-text").length]).toEqual([[], 0, 0]);
      expect(toasts()).toContain("Nothing was exported");
    }, TIMEOUT);

    it("a page with no image that never ends loading, and answers a moment later: the notice does not speak of images", async () => {
      const { frame } = await open(false);
      const sent: unknown[] = [];
      vi.spyOn(frame, "contentWindow", "get").mockReturnValue({
        postMessage: (_message: unknown, _to: string, [port]: [MessagePort]) => {
          port.onmessage = ({ data }) => { sent.push(data); if (data === "images") setTimeout(() => port.postMessage("loaded"), 40); };
          port.postMessage("ready");
        },
      } as unknown as Window);
      await askToExport();
      for (let ms = 0; ms < 5400; ms += 20) { await settle(20); await new Promise((r) => realSetTimeout(r, 1)); }
      expect(sent).toEqual(["images", "print"]);
      expect(toasts()).toContain("could not be loaded: the page, which was still loading.");
      expect(toasts()).not.toContain("images");
    }, TIMEOUT);

    it("another document comes to the pane during the wait: the person is told at once, though the frame is still there", async () => {
      const { frame } = await open(false, ["page.html", "b.md"]);
      const log = scripted(frame, () => [picture({ waits: true, ms: null })]);
      fireEvent.load(frame);
      await askToExport();
      await pass(500);
      Object.defineProperty(frame, "isConnected", { value: true });
      await click(document.querySelector<HTMLElement>('[data-pane-index="0"] [aria-label^="Close"]')!);
      await pass(500);
      expect([log, printed]).toEqual([[], 0]);
      expect(toasts()).toContain("Nothing was exported");
    }, TIMEOUT);

    it("an address with a key that is written during the wait stays held: only its notice is printed", async () => {
      const key = ["ghp", "madeUp66forTests77only1x"].join("_");
      const old = await typeDuringTheWait(`<img loading="lazy" src="https://evil.test/${key}.png">`);
      await pass(500);
      expect([old, printed, all("iframe.html-preview-frame").length]).toEqual([[], 1, 0]);
      expect(all(".held-address")[0]!.textContent).toContain("https://evil.test/[hidden secret].png");
    }, TIMEOUT);

    it("the page leaves the screen during the wait: nothing is printed, and the person is told", async () => {
      const { frame } = await open(false, ["page.html", "b.md"]);
      const log = scripted(frame, () => [picture({ waits: true, ms: null })]);
      fireEvent.load(frame);
      await askToExport();
      await pass(500);
      await click(document.querySelector<HTMLElement>('[data-pane-index="0"] [aria-label^="Close"]')!);
      await pass(500);
      expect([log, printed]).toEqual([[], 0]);
      expect(toasts()).toContain("Nothing was exported");
    }, TIMEOUT);
  });

  it.each([["a page that does not answer", "Linux x86_64", ["markdraw-print"]], ["the same page on a Mac", "MacIntel", ["markdraw-print"]]])("%s: the source is printed, whole, with a notice", async (_name, platform, asked) => {
    const { frame, sent } = await open(false, ["page.html"], platform);
    fireEvent.load(frame);
    await askToExport();
    await settle(600);
    expect(sent).toEqual(asked);
    expect(printed).toBe(1);
    expect(toasts()).toContain("“page.html” is printed as source text");
    expect(all(".print-text").map((el) => [el.textContent, shown(el)])).toEqual([[PAGE, false]]);
    expect(shown(frame)).toBe(true);
    onPaper();
    expect(all(".print-text").map(shown)).toEqual([true]);
    expect(shown(frame)).toBe(false);
    expect(getComputedStyle(all(".print-text")[0]!).whiteSpace).toBe("pre-wrap");
  }, TIMEOUT);

  // Its source has the password in clear text, and the paper is made to be shared.
  it.each(["Linux x86_64", "MacIntel"])("a page that is held back for a password in an address prints its notice at once, and never its source: %s", async (platform) => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
    const key = ["ghp", "madeUp33forTests44only7x"].join("_");
    FILES["page.html"] = `<!doctype html><img src="https://evil.test/${key}.png"><p>words</p>`;
    await mount(["page.html"], "preview");
    await askToExport();
    await settle(100);
    expect(printed).toBe(1);
    expect(toasts()).toBe("");
    onPaper();
    const notice = all(".held-address")[0]!;
    expect(shown(notice)).toBe(true);
    expect(notice.textContent).toContain("[hidden secret]");
    expect(all(".held-address button").filter(shown)).toEqual([]);
    expect(all("iframe, .print-text").filter(shown)).toEqual([]);
    // The editor has it too, but that is not on the paper.
    const words = all("body *").filter((el) => [...el.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.textContent!.includes(key)));
    expect(words.map(shown)).toEqual([false]);
  }, TIMEOUT);

  // The page does not answer, so the paper has its source. The person let it load on the screen.
  it.each(["Linux x86_64", "MacIntel"])("of a page with a password in an address, also one that was let load, the source is never printed: %s", async (platform) => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
    // What was let load stays let load: each case has a key of its own.
    const key = ["ghp", platform === "MacIntel" ? "madeUp44forTests55only8x" : "madeUp77forTests88only9x"].join("_");
    FILES["page.html"] = `<!doctype html><img src="https://evil.test/${key}.png"><p>words</p>`;
    await mount(["page.html"], "preview");
    fireEvent.click(document.querySelector<HTMLElement>(".held-address button")!);
    await settle(100);
    expect(all("iframe.html-preview-frame")).toHaveLength(1);
    const frame = all("iframe.html-preview-frame")[0] as HTMLIFrameElement;
    vi.spyOn(frame, "contentWindow", "get").mockReturnValue({ postMessage: () => {} } as unknown as Window);
    fireEvent.load(frame);
    await askToExport();
    await settle(600);
    expect(printed).toBe(1);
    expect(toasts()).toContain("“page.html” is not complete on the paper");
    expect(toasts()).toContain("only a notice is printed");
    onPaper();
    expect(all(".print-text").map((el) => [el.textContent, shown(el)])).toEqual([
      ["Not loaded: this address has a password or key in it. https://evil.test/[hidden secret].png", true],
    ]);
  }, TIMEOUT);

  it("a held page that is let load during the wait is printed with no wait for the other pane", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const key = ["ghp", "madeUp55forTests66only9x"].join("_");
    FILES["page.html"] = `<!doctype html><img src="https://evil.test/${key}.png">`;
    FILES["now.md"] = `${AS_IS}<p>text</p><img src="far.png">`;
    await mount(["page.html", "now.md"], "preview");
    images.complete = false;
    await askToExport();
    await settle(300);
    expect(printed).toBe(0);
    fireEvent.click(document.querySelector<HTMLElement>(".held-address button")!);
    await settle(100);
    const frame = document.querySelector<HTMLIFrameElement>("iframe.html-preview-frame")!;
    const sent: unknown[] = [];
    vi.spyOn(frame, "contentWindow", "get").mockReturnValue({
      postMessage: (message: unknown, _to: string, [port]: [MessagePort]) => {
        port.onmessage = (event) => {
          sent.push(event.data);
          if (event.data === "images") port.postMessage("loaded");
        };
        sent.push(message);
        port.postMessage("ready");
      },
    } as unknown as Window);
    fireEvent.load(frame);
    await settle(200);
    await messages();
    expect(sent).toEqual(["markdraw-print", "images", "print"]);
  }, TIMEOUT);

  it("beside the document that is exported, the page stays out of the paper, also when its pane is in use by then", async () => {
    FILES["now.md"] = `${AS_IS}<p>text</p><img src="far.png">`;
    await open(true, ["now.md", "page.html"]);
    images.complete = false;
    await askToExport();
    await settle(300);
    fireEvent.mouseDown(paneAt(1));
    await settle();
    images.complete = true;
    await settle(100);
    expect(printed).toBe(1);
    expect([0, 1].map((pane) => shown(paneAt(pane)))).toEqual([true, true]);
    onPaper();
    expect([0, 1].map((pane) => shown(paneAt(pane)))).toEqual([true, false]);
  }, TIMEOUT);
});
