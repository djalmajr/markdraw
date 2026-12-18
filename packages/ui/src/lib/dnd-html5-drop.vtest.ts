// F1 regression tests for the Linux HTML5 drop path (MRK-111): with the
// window handlers installed in the capture phase, a file drop must never
// reach CodeMirror — its own drop handler would read the dropped file and
// insert its text into the open document while the drop also opens the file
// as a workspace root — and must never reach any page handler below the
// window. A text drag must still reach the editor untouched.
//
// This lives under packages/ui because that is the only Vitest (happy-dom)
// setup in the repo: apps/desktop's `test` script is `bun test e2e/specs`
// and Bun's runtime has no DOM. The editor under test is the same
// @codemirror/view packages/ui renders with (CM 6.43).
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => {
    throw new Error("setupTauriDnd is not exercised by this vtest");
  },
}));
vi.mock("@markdraw/ui/components/ui/toast.tsx", () => ({ showToast: () => {} }));
vi.mock("../../../../apps/desktop/src/lib/fs.ts", () => ({ readTree: async () => [] }));

import {
  createHtml5DropHandlers,
  installHtml5Drop,
} from "../../../../apps/desktop/src/lib/dnd.ts";

// happy-dom dispatches `selectionchange` synchronously (real browsers queue
// it), so CodeMirror's DOMObserver re-enters `EditorView.update` mid-dispatch
// and throws "Calls to EditorView.update are not allowed while an update is in
// progress" — a happy-dom artifact, not app behavior (the reviewer's probe hit
// it too). Swallow selectionchange before any EditorView registers its
// listener: at the event's target (document) listeners run in registration
// order, so this one wins. Registered at module scope, i.e. before any view.
document.addEventListener("selectionchange", (event) => {
  event.stopImmediatePropagation();
});

type FakeDataTransfer = {
  types: string[];
  files?: File[];
  getData: (type: string) => string;
};

function dispatchDrop(target: Element, dataTransfer: FakeDataTransfer) {
  const event = new Event("drop", { bubbles: true, cancelable: true }) as Event & {
    dataTransfer?: FakeDataTransfer;
    clientX?: number;
    clientY?: number;
  };
  event.dataTransfer = dataTransfer;
  event.clientX = 5;
  event.clientY = 5;
  target.dispatchEvent(event);
}

function fileDrop(target: Element, uri: string, fileName: string, body: string) {
  const file = new File([body], fileName, { type: "text/markdown" });
  dispatchDrop(target, {
    types: ["Files", "text/uri-list"],
    files: [file],
    getData: (type) => (type === "text/uri-list" ? uri : ""),
  });
}

function textDrop(target: Element, text: string) {
  dispatchDrop(target, {
    // CodeMirror reads the dropped text via getData("Text").
    types: ["text/plain"],
    getData: (type) => (type === "Text" || type === "text/plain" ? text : ""),
  });
}

let host: HTMLDivElement | undefined;
let view: EditorView | undefined;
let disposeDrop: (() => void) | undefined;

afterEach(() => {
  disposeDrop?.();
  disposeDrop = undefined;
  view?.destroy();
  view = undefined;
  host?.remove();
  host = undefined;
});

function mountEditor(doc: string, parent: HTMLElement) {
  view = new EditorView({ state: EditorState.create({ doc }), parent });
  // happy-dom has no layout; real WebKit resolves a position for any point
  // inside the editor (the reviewer's probe stubbed this the same way).
  (view as unknown as { posAtCoords: () => number }).posAtCoords = () => 3;
  return view;
}

function installDropHandlers(opened: string[], failed: Array<string | undefined>) {
  const handlers = createHtml5DropHandlers({
    onDropPath: (path) => opened.push(path),
    onDropFailed: (name) => failed.push(name),
    setDragOver: () => {},
  });
  disposeDrop = installHtml5Drop(window, handlers);
}

describe("HTML5 file drops stop at the window (F1)", () => {
  it("a file drop never reaches CodeMirror or a page handler below the window", async () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    const inner = document.createElement("div");
    host.appendChild(inner);
    // Ancestors of the drop target, below window: none of their bubble
    // listeners may see the event, nor the target's own after capture.
    const editor = mountEditor("my notes\n", inner);
    const pageSaw: string[] = [];
    host.addEventListener("drop", () => pageSaw.push("host"));
    inner.addEventListener("drop", () => pageSaw.push("inner"));
    // contentDOM's own bubble listener: capture-phase stopping at the window
    // means the event never reaches the target phase at all.
    editor.contentDOM.addEventListener("drop", () => pageSaw.push("contentDOM"));

    const opened: string[] = [];
    const failed: Array<string | undefined> = [];
    installDropHandlers(opened, failed);

    fileDrop(editor.contentDOM, "file:///home/u/dropped.md", "dropped.md", "# DROPPED CONTENT\n");
    // Give a (buggy, non-stopped) async file read by CodeMirror time to land
    // before asserting the document stayed unchanged.
    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(opened).toEqual(["/home/u/dropped.md"]);
    expect(failed).toEqual([]);
    expect(pageSaw).toEqual([]);
    expect(editor.state.doc.toString()).toBe("my notes\n");
  });
});

describe("non-file drags are untouched (F1)", () => {
  // A browser or in-app link/image drag carries text/uri-list next to
  // text/plain and no Files, with a non-file URI (round-2 F1). The window
  // handler must leave it alone on drop: CodeMirror owns the link and
  // inserts it, nothing is reported.
  function linkDrop(target: Element, url: string) {
    dispatchDrop(target, {
      types: ["text/uri-list", "text/plain"],
      files: [],
      getData: (type) =>
        type === "text/uri-list" || type === "text/plain" || type === "Text" ? url : "",
    });
  }

  it("a link-only drop reaches CodeMirror: the URL lands in the doc and the event is not stopped", async () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    const editor = mountEditor("notes\n", host);
    const pageSaw: string[] = [];
    host.addEventListener("drop", () => pageSaw.push("host"));
    editor.contentDOM.addEventListener("drop", () => pageSaw.push("contentDOM"));

    const opened: string[] = [];
    const failed: Array<string | undefined> = [];
    installDropHandlers(opened, failed);

    linkDrop(editor.contentDOM, "https://example.com/a");
    await new Promise((resolve) => setTimeout(resolve, 80));

    // CodeMirror handled the drop: the link landed in the document…
    expect(editor.state.doc.toString()).toContain("https://example.com/a");
    // …and the event kept propagating to the page (the window handler left it alone).
    expect(pageSaw).toContain("contentDOM");
    expect(pageSaw).toContain("host");
    // Nothing was opened and nothing failed: the false "Couldn't open the
    // dropped item" error toast for a link drag is gone (the unit tests pin
    // the handler-level flags).
    expect(opened).toEqual([]);
    expect(failed).toEqual([]);
  });

  it("a text drag still reaches the editor and CodeMirror inserts the text", async () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    const editor = mountEditor("my notes\n", host);
    const pageSaw: string[] = [];
    host.addEventListener("drop", () => pageSaw.push("host"));
    editor.contentDOM.addEventListener("drop", () => pageSaw.push("contentDOM"));

    const opened: string[] = [];
    const failed: Array<string | undefined> = [];
    installDropHandlers(opened, failed);

    textDrop(editor.contentDOM, "HELLO TEXT");
    await new Promise((resolve) => setTimeout(resolve, 50));

    // CodeMirror handled the drop: the text landed in the document…
    expect(editor.state.doc.toString()).toContain("HELLO TEXT");
    // …and the event kept propagating to the page (the window handler left it alone).
    expect(pageSaw).toContain("contentDOM");
    expect(pageSaw).toContain("host");
    expect(opened).toEqual([]);
    expect(failed).toEqual([]);
  });
});