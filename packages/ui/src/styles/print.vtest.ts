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
import { setOpenRoots, setTabSession } from "@markdraw/core/tabs.ts";
import { switchLocale } from "@markdraw/i18n/solid";

const ROOT = "/work/one";
/** The first import transforms the whole app. */
const TIMEOUT = 60_000;
const LONG = Array.from({ length: 400 }, (_, i) => `line ${i} of the text`).join("\n");
const FILES: Record<string, string> = { "a.md": LONG, "b.md": "# The other\n\ntext", "script.ts": `const last = 1;\n${LONG}` };

document.addEventListener("selectionchange", (event) => event.stopImmediatePropagation(), true);

let printed: number;
let unmount: (() => void) | undefined;
let sheet: HTMLStyleElement;
const device = (window as unknown as { happyDOM: { settings: { device: { mediaType: string } } } }).happyDOM.settings.device;

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  switchLocale("en");
  printed = 0;
  const invoke = async (command: string, args: Record<string, unknown>) => {
    switch (command) {
      case "read_dir": return Object.keys(FILES).map((name) => ({ kind: "file", name, path: name }));
      case "read_file": return FILES[String(args.path).slice(ROOT.length + 1)];
      case "print_webview": printed++; return;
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
    postMessage({ id }: { id: number }) {
      queueMicrotask(() => this.onmessage?.({ data: { id, html: "<p>first</p><blockquote><p>last</p></blockquote>", error: null } }));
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
    vi.useRealTimers();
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

const all = (selector: string, root: ParentNode = document) => Array.from(root.querySelectorAll<HTMLElement>(selector));
const paneAt = (pane: number) => document.querySelector<HTMLElement>(`[data-pane-index="${pane}"]`)!;
async function click(el: HTMLElement) {
  fireEvent.pointerDown(el, { button: 0, pointerType: "mouse" });
  fireEvent.pointerUp(el, { button: 0, pointerType: "mouse" });
  fireEvent.click(el);
  await settle();
}
async function exportPdf() {
  const before = printed;
  await click(document.querySelector<HTMLElement>(".toolbar [aria-haspopup='menu']")!);
  await vi.waitFor(() => { flush(); expect(all("[role='menuitem']").some((el) => /Export PDF/.test(el.textContent!))).toBe(true); });
  await click(all("[role='menuitem']").find((el) => /Export PDF/.test(el.textContent!))!);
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

  it("what is wider than the page wraps or shrinks, and no box of the document cuts it", async () => {
    await mount(["b.md"], "preview");
    const article = document.querySelector<HTMLElement>(".doc-body")!;
    article.classList.remove("doc-tables-wrap");
    article.innerHTML = `<div class="table-wrapper"><table><tbody><tr><td>cell</td></tr></tbody></table></div>
      <span class="katex-display"><span class="katex">sum</span></span>
      <div class="frontmatter-value"><a class="frontmatter-link">address</a></div>
      <div class="doc-img-scroll"><img data-size="original"></div>
      <div class="kroki"><svg viewBox="0 0 2400 300" style="width: 2400px; height: 300px"></svg><svg width="900" height="300" style="height: 300px"></svg></div>`;
    const style = (selector: string) => getComputedStyle(article.querySelector(selector)!);
    expect([".table-wrapper", ".katex-display"].map((box) => style(box).overflowX)).toEqual(["auto", "auto"]);
    onPaper();
    for (const box of [".table-wrapper", ".katex-display"]) expect([box, style(box).overflow]).toEqual([box, "visible"]);
    for (const text of [".frontmatter-value", ".frontmatter-link"]) {
      expect([text, style(text).whiteSpace, style(text).overflowWrap]).toEqual([text, "normal", "anywhere"]);
    }
    const table = style("table");
    expect([table.width, table.minWidth, table.tableLayout]).toEqual(["100%", "0", "fixed"]);
    expect(style("td").overflowWrap).toBe("anywhere");
    expect(style(".katex").whiteSpace).toBe("normal");
    expect(style("img").maxWidth).toBe("100%");
    const [scales, fixed] = all("svg", article).map((el) => getComputedStyle(el));
    expect([scales!.maxWidth, scales!.height]).toEqual(["100%", "auto"]);
    // Without a viewBox it would be cut, not made smaller.
    expect([fixed!.maxWidth, fixed!.height]).not.toContain("100%");
    expect(fixed!.height).toBe("300px");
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
