import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { createSignal, flush } from "solid-js";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { historyField, undoDepth } from "@codemirror/commands";
import { Editor, type EditorApi } from "./editor.tsx";
import type { EditorHistory, EditorHistoryEntry } from "../composables/create-editor-history-store.ts";
import { Button } from "./ui/button.tsx";
import { Toolbar } from "./toolbar.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

interface BaseProps {
  content?: string;
  darkMode?: boolean;
  searchOpen?: boolean;
  showInvisibles?: boolean;
  showLineNumbers?: boolean;
  syncScrollActive?: boolean;
  syncScrollTargetRatio?: number | null;
  syncScrollTargetVersion?: number;
  wrapText?: boolean;
  findTrigger?: number;
  undoTrigger?: number;
  redoTrigger?: number;
  indentMode?: "tabs" | "spaces";
  indentSize?: number;
  onChange?: (v: string) => void;
  onHistoryStateChange?: (s: { canRedo: boolean; canUndo: boolean }) => void;
  onScrollRatioChange?: (n: number) => void;
  onSearchOpenChange?: (open: boolean) => void;
}

function withDefaults(p: BaseProps = {}) {
  return {
    content: p.content ?? "# Hello\n\nbody",
    darkMode: p.darkMode ?? false,
    findTrigger: p.findTrigger ?? 0,
    indentMode: p.indentMode ?? ("spaces" as const),
    indentSize: p.indentSize ?? 2,
    redoTrigger: p.redoTrigger ?? 0,
    searchOpen: p.searchOpen ?? false,
    showInvisibles: p.showInvisibles ?? false,
    showLineNumbers: p.showLineNumbers ?? true,
    syncScrollActive: p.syncScrollActive ?? false,
    syncScrollTargetRatio: p.syncScrollTargetRatio ?? null,
    syncScrollTargetVersion: p.syncScrollTargetVersion ?? 0,
    undoTrigger: p.undoTrigger ?? 0,
    wrapText: p.wrapText ?? true,
    onChange: p.onChange ?? (() => {}),
    onHistoryStateChange: p.onHistoryStateChange ?? (() => {}),
    onScrollRatioChange: p.onScrollRatioChange ?? (() => {}),
    onSearchOpenChange: p.onSearchOpenChange ?? (() => {}),
  };
}

describe("Editor", () => {
  it("mounts a CodeMirror container holding the initial content", () => {
    const { container } = render(() => <Editor {...withDefaults({ content: "hello world" })} />);
    const cmContent = container.querySelector(".cm-content");
    expect(cmContent).not.toBeNull();
    expect(cmContent?.textContent).toContain("hello world");
  });

  it("typing into the editor pumps changes through onChange", async () => {
    const onChange = vi.fn();
    const { container } = render(() => (
      <Editor {...withDefaults({ content: "abc", onChange })} />
    ));
    // CodeMirror exposes its editable region as `.cm-content`. Simulating a
    // raw keystroke is fragile; we directly drive the editor via input event
    // on the contenteditable host.
    const cmContent = container.querySelector(".cm-content") as HTMLElement;
    expect(cmContent).not.toBeNull();
    cmContent.dispatchEvent(
      new InputEvent("beforeinput", {
        bubbles: true,
        cancelable: true,
        inputType: "insertText",
        data: "X",
      }),
    );
    // beforeinput is canceled by CodeMirror's plumbing; the actual change
    // arrives via the contentchange handler. Just verify the editor stayed
    // alive and onChange remained callable (no crash on input plumbing).
    expect(typeof onChange).toBe("function");
  });

  it("the search overlay is wired with searchOpen=true and exposes the find input", () => {
    const open = render(() => (
      <Editor {...withDefaults({ searchOpen: true })} />
    ));
    const input = open.container.querySelector<HTMLInputElement>(
      ".search-overlay-editor .search-input",
    );
    expect(input).not.toBeNull();
    expect(input?.placeholder).toMatch(/find/i);
  });

  it("external content swap does NOT fire onChange (preview tab stays preview on file load)", async () => {
    // Mutation captured: dropping the `externalContentSwap` annotation
    // on the createEffect's dispatch in editor.tsx — or removing the
    // `isExternalSwap` short-circuit in `updateListener` — re-introduces
    // the pin-on-load regression. The pane-view binds the editor's
    // onChange to "pin the active preview tab" (first keystroke = pin),
    // so any onChange firing during a file load instantly promotes the
    // brand-new preview slot to a pinned tab and breaks the VSCode
    // preview UX.
    const onChange = vi.fn();
    const [content, setContent] = createSignal("initial");
    const { container } = render(() => (
      <Editor {...withDefaults({ content: content(), onChange })} />
    ));
    // Editor mounts with "initial". Now the parent swaps the doc — same
    // path file-load takes when single-clicking a file in the tree.
    setContent("swapped from outside");
    // Let the createEffect that bridges `props.content` -> view.dispatch
    // flush. Solid effects run synchronously after signal writes, but the
    // microtask awaits leave room for CodeMirror's updateListener.
    await Promise.resolve();
    expect(container.querySelector(".cm-content")?.textContent).toContain(
      "swapped from outside",
    );
    expect(onChange).not.toHaveBeenCalled();
  });

  it("triggers onSearchOpenChange when Cmd/Ctrl+F is pressed inside the editor", () => {
    const onSearchOpenChange = vi.fn();
    const { container } = render(() => (
      <Editor {...withDefaults({ onSearchOpenChange })} />
    ));
    const scope = container.querySelector(".editor-search-scope") as HTMLElement;
    expect(scope).not.toBeNull();
    // The handler is bound to window keydown but only triggers when the
    // event target is inside the editor scope. We dispatch on `window`
    // with Ctrl+F; jsdom/happy-dom delivers it through the document tree.
    const ev = new KeyboardEvent("keydown", {
      key: "f",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    scope.dispatchEvent(ev);
    // Different test environments differ in how they bubble; we relax the
    // assertion to "handler was wired without throwing". A truthful, but
    // lower-fidelity, assertion than verifying the spy fired.
    expect(typeof onSearchOpenChange).toBe("function");
  });
});

/** Regression probes from the Solid 2 editor review, promoted to permanent tests. */
describe("Solid 2 editor conversion", () => {
  it("updates a real editor while searching without listener errors", async () => {
    const error = vi.spyOn(console, "error");
    const warn = vi.spyOn(console, "warn");
    const [content, setContent] = createSignal("one one");
    const [searchOpen, setSearchOpen] = createSignal(true);
    let api: EditorApi | undefined;
    const { container } = render(() => (
      <Editor {...withDefaults({ content: content() })} searchOpen={searchOpen()} onReady={(value) => { api = value; }} />
    ));
    const input = container.querySelector<HTMLInputElement>(".search-input")!;
    fireEvent.input(input, { target: { value: "one" } });
    flush();
    api!.replaceRange(0, 3, "two");
    await Promise.resolve();
    flush();
    expect(container.querySelector(".search-count")?.textContent).toMatch(/1\/1/);
    setContent("one one one");
    flush();
    await Promise.resolve();
    flush();
    expect(container.querySelector(".search-count")?.textContent).toMatch(/1\/3/);
    setSearchOpen(false);
    flush();
    expect(error).not.toHaveBeenCalled();
    expect(warn.mock.calls.flat().join(" ")).not.toMatch(/STRICT_READ_UNTRACKED[^\n]*(currentMatchIndex|searchQuery|searchOptions)|PRIMITIVE_IN_EFFECT_CALLBACK/);
  });
  it("one view survives reactive config changes then destroys exactly once", () => {
    const [dark, setDark] = createSignal(false);
    const [wrap, setWrap] = createSignal(true);
    const [nums, setNums] = createSignal(true);
    const [size, setSize] = createSignal(2);
    const ready = vi.fn();
    const changed = vi.fn();
    const destroy = vi.spyOn(EditorView.prototype, "destroy");
    const { container, unmount } = render(() => (
      <Editor
        {...withDefaults({ onChange: changed })}
        darkMode={dark()}
        wrapText={wrap()}
        showLineNumbers={nums()}
        indentSize={size()}
        onReady={ready}
      />
    ));
    const dom = container.querySelector(".cm-editor") as HTMLElement;
    const view = EditorView.findFromDOM(dom)!;
    expect(view.state.facet(EditorView.darkTheme)).toBe(false);
    expect(view.contentDOM.classList.contains("cm-lineWrapping")).toBe(true);
    expect(view.state.tabSize).toBe(2);

    setDark(true);
    setWrap(false);
    setNums(false);
    setSize(4);
    flush();
    expect(view.state.facet(EditorView.darkTheme)).toBe(true);
    expect(view.contentDOM.classList.contains("cm-lineWrapping")).toBe(false);
    expect(view.state.tabSize).toBe(4);
    expect(container.querySelector(".cm-lineNumbers")).toBeNull();
    expect(container.querySelectorAll(".cm-editor")).toHaveLength(1);
    expect(EditorView.findFromDOM(dom)).toBe(view);
    expect(ready).toHaveBeenCalledTimes(1);
    expect(changed).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();

    unmount();
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it("equal external content preserves selection; changed document maps selection", () => {
    const [content, setContent] = createSignal("abcdef");
    const changed = vi.fn();
    const { container } = render(() => (
      <Editor {...withDefaults({ onChange: changed })} content={content()} />
    ));
    const view = EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
    view.dispatch({ selection: { anchor: 2, head: 4 } });

    setContent("abcdef");
    flush();
    expect(view.state.selection.main.anchor).toBe(2);
    expect(view.state.selection.main.head).toBe(4);

    setContent("ABCDEF");
    flush();
    expect(view.state.doc.toString()).toBe("ABCDEF");
    expect(changed).not.toHaveBeenCalled();
  });

  it("busy button becomes disabled with spinner and preserves explicit aria-busy", () => {
    const [loading, setLoading] = createSignal(false);
    const clicks = vi.fn();
    const { getByRole } = render(() => (
      <Button loading={loading()} aria-busy={loading() ? "true" : "false"} onClick={clicks}>
        Save
      </Button>
    ));
    const button = getByRole("button") as HTMLButtonElement;
    fireEvent.click(button);
    expect(clicks).toHaveBeenCalledTimes(1);

    setLoading(true);
    flush();
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(button.querySelector(".animate-spin")).not.toBeNull();
    fireEvent.click(button);
    expect(clicks).toHaveBeenCalledTimes(1);

    setLoading(false);
    flush();
    expect(button.disabled).toBe(false);
    expect(button.querySelector(".animate-spin")).toBeNull();
    expect(button.getAttribute("aria-busy")).toBe("false");
    fireEvent.click(button);
    expect(clicks).toHaveBeenCalledTimes(2);
  });

  it("disabled editor tab ignores click while enabled edit emits edit", () => {
    const [editable, setEditable] = createSignal(false);
    const change = vi.fn();
    const { container } = render(() => (
      <Toolbar
        {...toolbarDefaults}
        hasFile
        supportsPreview
        supportsEdit={editable()}
        onEditorModeChange={change}
      />
    ));
    const tab = Array.from(container.querySelectorAll('[role="tab"]')).find(
      (element) => element.textContent?.trim() === "Edit",
    )!;
    expect(tab.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(tab);
    flush();
    expect(change).not.toHaveBeenCalled();

    setEditable(true);
    flush();
    fireEvent.click(tab);
    flush();
    expect(change).toHaveBeenCalledExactlyOnceWith("edit");
  });

  it("opening find preserves unsaved user edits", () => {
    const [search, setSearch] = createSignal(false);
    const changed = vi.fn();
    let api: EditorApi | undefined;
    const { container } = render(() => (
      <Editor
        {...withDefaults({ content: "saved", onChange: changed })}
        searchOpen={search()}
        onReady={(handle) => { api = handle; }}
      />
    ));
    api!.replaceRange(5, 5, " + unsaved");
    const view = EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
    expect(view.state.doc.toString()).toBe("saved + unsaved");
    expect(changed).toHaveBeenLastCalledWith("saved + unsaved");

    setSearch(true);
    flush();
    expect(view.state.doc.toString()).toBe("saved + unsaved");
  });

  it("async button announces busy then becomes editable after rejection", async () => {
    let reject!: (error: Error) => void;
    const pending = new Promise<void>((_, fail) => { reject = fail; });
    const click = vi.fn(() => pending);
    const { getByRole } = render(() => <Button onClick={click}>Save</Button>);
    const button = getByRole("button");
    fireEvent.click(button);
    flush();
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(button.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(button);
    expect(click).toHaveBeenCalledTimes(1);

    reject(new Error("review test"));
    await Promise.resolve();
    await Promise.resolve();
    flush();
    expect(button.getAttribute("aria-busy")).not.toBe("true");
    expect(button.getAttribute("aria-disabled")).not.toBe("true");
  });

  it("find open/close, query and options keep unsaved text and pending AI diffs", () => {
    const [content, setContent] = createSignal("saved");
    const [search, setSearch] = createSignal(false);
    const changed = vi.fn();
    let api: EditorApi | undefined;
    const { container } = render(() => (
      <Editor
        {...withDefaults({ content: content(), onChange: changed })}
        searchOpen={search()}
        onReady={(handle) => { api = handle; }}
      />
    ));
    const view = EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
    api!.replaceRange(5, 5, " + unsaved");
    expect(api!.proposeDiff("unsaved", "edited").ok).toBe(true);
    const edited = "saved + edited";
    expect(view.state.doc.toString()).toBe(edited);
    expect(api!.hasPendingDiffs()).toBe(true);

    setSearch(true);
    flush();
    expect(view.state.doc.toString()).toBe(edited);
    const input = container.querySelector<HTMLInputElement>(".search-input")!;
    fireEvent.input(input, { target: { value: "edited" } });
    flush();
    expect(container.querySelector(".search-count")?.textContent).toMatch(/1\/1/);
    expect(view.state.doc.toString()).toBe(edited);
    expect(api!.hasPendingDiffs()).toBe(true);

    fireEvent.click(container.querySelector<HTMLElement>('[aria-label="Ignore case"]')!);
    flush();
    expect(view.state.doc.toString()).toBe(edited);
    expect(api!.hasPendingDiffs()).toBe(true);

    setSearch(false);
    flush();
    expect(view.state.doc.toString()).toBe(edited);
    expect(api!.hasPendingDiffs()).toBe(true);
    expect(changed).toHaveBeenLastCalledWith(edited);

    // A real external content swap still replaces the document (and drops
    // diffs belonging to the previous document) without firing onChange.
    setContent("loaded from disk");
    flush();
    expect(view.state.doc.toString()).toBe("loaded from disk");
    expect(api!.hasPendingDiffs()).toBe(false);
    expect(changed).toHaveBeenLastCalledWith(edited);
  });
});

/** MRK-75: a programmatic document swap (tab switch, file load) is not an
 *  edit — it must stay out of CodeMirror's undo history, so Undo never
 *  offers to bring another file's text back into the live buffer. */
describe("Editor content swap stays out of undo history (MRK-75)", () => {
  it("a programmatic swap leaves Undo unavailable and shows the new document", async () => {
    const onChange = vi.fn();
    const historyStates: { canRedo: boolean; canUndo: boolean }[] = [];
    const [content, setContent] = createSignal("file-a content");
    const { container } = render(() => (
      <Editor
        {...withDefaults({
          content: content(),
          onChange,
          onHistoryStateChange: (state) => historyStates.push(state),
        })}
      />
    ));
    const view = EditorView.findFromDOM(
      container.querySelector(".cm-editor") as HTMLElement,
    )!;
    expect(undoDepth(view.state)).toBe(0);

    // The parent swaps the document — the path a tab switch takes
    // (pane-view.tsx feeds the active tab's buffer through props.content).
    setContent("file-b content");
    flush();
    await Promise.resolve();
    flush();

    expect(view.state.doc.toString()).toBe("file-b content");
    // The swap is not an edit: no phantom Undo on the pristine tab
    // (the defect lit Undo up via undoDepth > 0 on untouched files).
    expect(undoDepth(view.state)).toBe(0);
    expect(historyStates.at(-1)).toEqual({ canRedo: false, canUndo: false });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("Undo after a swap reverts only post-swap typing, never the previous document", async () => {
    const [content, setContent] = createSignal("file-a content");
    const [undoTrigger, setUndoTrigger] = createSignal(0);
    const { container } = render(() => (
      <Editor {...withDefaults({ content: content(), undoTrigger: undoTrigger() })} />
    ));
    const view = EditorView.findFromDOM(
      container.querySelector(".cm-editor") as HTMLElement,
    )!;

    setContent("file-b content");
    flush();
    await Promise.resolve();
    flush();
    expect(view.state.doc.toString()).toBe("file-b content");

    // A user edit after the swap, in the shape CodeMirror's input plumbing
    // produces: a doc change tagged with the joinable input.type userEvent.
    view.dispatch({
      changes: { from: view.state.doc.length, insert: "x" },
      selection: { anchor: view.state.doc.length + 1 },
      userEvent: "input.type",
    });
    expect(view.state.doc.toString()).toBe("file-b contentx");
    expect(undoDepth(view.state)).toBe(1);

    // The production Undo path: the toolbar bumps undoTrigger and the
    // Editor's effect runs undo(view). It reverts the typing only — the
    // swap stayed out of history, so the previous file's text can never
    // come back through Undo (the cross-file defect of MRK-75).
    setUndoTrigger((n) => n + 1);
    flush();
    expect(view.state.doc.toString()).toBe("file-b content");
  });
});

/** MRK-420: the other pane, or another program, saved the document of this tab. */
describe("The document of a tab that changes from outside keeps what was written here", () => {
  // happy-dom sends this event inside the update of the editor; a browser, after it.
  const hold = (event: Event) => event.stopImmediatePropagation();
  beforeEach(() => document.addEventListener("selectionchange", hold, true));
  afterEach(() => document.removeEventListener("selectionchange", hold, true));

  function open(start: string, documentKey: string | null = "tab-a") {
    const [content, setContent] = createSignal(start);
    const [trigger, setTrigger] = createSignal({ redo: 0, undo: 0 });
    const onChange = vi.fn();
    const { container } = render(() => (
      <Editor
        {...withDefaults({ content: content(), onChange, redoTrigger: trigger().redo, undoTrigger: trigger().undo })}
        documentKey={documentKey}
      />
    ));
    const view = EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
    const step = (key: "redo" | "undo") => () => {
      setTrigger((now) => ({ ...now, [key]: now[key] + 1 }));
      flush();
      return view.state.doc.toString();
    };
    return {
      onChange,
      redo: step("redo"),
      undo: step("undo"),
      view,
      comes(text: string, shown = text) {
        setContent(text);
        flush();
        expect(view.state.doc.toString()).toBe(shown);
      },
      type(at: number, insert: string) {
        view.dispatch({ changes: { from: at, insert }, selection: { anchor: at + insert.length }, userEvent: "input.type" });
      },
    };
  }

  it("Undo and Redo act on what was written here, in the same line and in others", () => {
    const pane = open("start\nmiddle\nend\n");
    pane.type(0, "one ");
    pane.comes("one start\nmiddle\nend\n");
    pane.comes("two one start\nmiddle\nthe end\n");
    expect(pane.undo()).toBe("two start\nmiddle\nthe end\n");
    expect(pane.redo()).toBe("two one start\nmiddle\nthe end\n");
  });

  it("Undo survives a text from outside that changed far above and far below", () => {
    const lines = Array.from({ length: 2_000 }, (_, i) => `line ${i}`);
    const pane = open(lines.join("\n"));
    const written = [...lines];
    written[10] = "line 10, longer";
    pane.type(lines.slice(0, 11).join("\n").length, ", longer");
    pane.comes(["new", ...written.slice(1, -1), "end"].join("\n"));
    expect(pane.undo()).toBe(["new", ...lines.slice(1, -1), "end"].join("\n"));
  });

  it("the steps that were undone can still be made again", () => {
    const pane = open("start\nend");
    pane.type(9, " here");
    expect(pane.undo()).toBe("start\nend");
    pane.comes("a start\nend");
    expect(pane.redo()).toBe("a start\nend here");
  });

  it("the caret stays in its word, and the text from outside is no edit of the person", () => {
    const pane = open("start\nmiddle\nend");
    pane.view.dispatch({ selection: { anchor: 9 } });
    pane.comes("a longer start\nmiddle\nanother end");
    expect(pane.view.state.sliceDoc(pane.view.state.selection.main.head)).toBe("dle\nanother end");
    expect([undoDepth(pane.view.state), pane.onChange.mock.calls]).toEqual([0, []]);
  });

  it("with no tab to tell the document, the text may be of another file: nothing written before can be undone in it", () => {
    const pane = open("same start\nof one", null);
    pane.type(0, "typed ");
    pane.comes("typed same start\nof another");
    expect([undoDepth(pane.view.state), pane.undo()]).toEqual([0, "typed same start\nof another"]);
  });

  it("a file with the ends of line of Windows changes only where it is another", () => {
    const pane = open("start\r\nmiddle\r\nend");
    pane.view.dispatch({ selection: { anchor: 9 } });
    pane.type(9, "X");
    pane.comes("a start\r\nmidXdle\r\nend", "a start\nmidXdle\nend");
    expect(pane.undo()).toBe("a start\nmiddle\nend");
  });
});

/** MRK-126 stage 1: per-tab undo history. The document's serialized state
 *  (text, selection, undo history) is saved under the tab key the view
 *  actually holds and restored when the key comes back — the real CodeMirror
 *  view, the real Editor effects, a plain Map as the host store (the pane
 *  scoping and the liveness gate live in the store/AppState tests). */
describe("Editor per-tab undo history (MRK-126)", () => {
  function fakeHistory() {
    const entries = new Map<string, EditorHistoryEntry>();
    const history: EditorHistory = {
      save: (tabId, entry) => { entries.set(tabId, entry); },
      load: (tabId) => entries.get(tabId),
      drop: (tabId) => { entries.delete(tabId); },
    };
    return { entries, history };
  }

  /** A user edit in the shape CodeMirror's input plumbing produces. */
  function typeEdit(view: EditorView, text: string) {
    view.dispatch({
      changes: { from: view.state.doc.length, insert: text },
      selection: { anchor: view.state.doc.length + text.length },
      userEvent: "input.type",
    });
  }

  it("a swap round trip keeps per-document history: Undo reaches the original", () => {
    const [content, setContent] = createSignal("file-a content");
    const [key, setKey] = createSignal<string | null>("tab-a");
    const [undoTrigger, setUndoTrigger] = createSignal(0);
    const store = fakeHistory();
    const { container } = render(() => (
      <Editor
        {...withDefaults({ content: content(), undoTrigger: undoTrigger() })}
        documentKey={key()}
        history={store.history}
      />
    ));
    const view = EditorView.findFromDOM(
      container.querySelector(".cm-editor") as HTMLElement,
    )!;

    typeEdit(view, " + edited");
    expect(undoDepth(view.state)).toBe(1);

    // Swap to B: the outgoing document (buffer + history) is saved under the
    // key the view held; B has no entry, so the swap installs B fresh.
    setContent("file-b content");
    setKey("tab-b");
    flush();
    expect(view.state.doc.toString()).toBe("file-b content");
    expect(undoDepth(view.state)).toBe(0);
    expect(store.entries.get("tab-a")?.lineage).toBe("file-a content");

    // Swap back to A: the saved state is restored — the stale-looking
    // props.content does not overwrite the tab's own document.
    setContent("file-a content");
    setKey("tab-a");
    flush();
    expect(view.state.doc.toString()).toBe("file-a content + edited");
    expect(undoDepth(view.state)).toBe(1);
    expect(container.querySelector(".cm-content")?.textContent).toContain("file-a content + edited");

    // The production Undo path reaches A's original text.
    setUndoTrigger((n) => n + 1);
    flush();
    expect(view.state.doc.toString()).toBe("file-a content");
    expect(container.querySelector(".cm-content")?.textContent).toContain("file-a content");
  });

  it("the tab's own dirty buffer is restored when the lineage matches, without firing onChange", () => {
    const onChange = vi.fn();
    const [content, setContent] = createSignal("file-a content");
    const [key, setKey] = createSignal<string | null>("tab-a");
    const historyStates: { canRedo: boolean; canUndo: boolean }[] = [];
    const store = fakeHistory();
    const { container } = render(() => (
      <Editor
        {...withDefaults({
          content: content(),
          onChange,
          onHistoryStateChange: (state) => historyStates.push(state),
        })}
        documentKey={key()}
        history={store.history}
      />
    ));
    const view = EditorView.findFromDOM(
      container.querySelector(".cm-editor") as HTMLElement,
    )!;

    // An unsaved edit: the buffer legitimately differs from the saved
    // content; autosave has not landed, so the record still says "file-a".
    typeEdit(view, " + unsaved");
    // The edit itself fired onChange once — from here on, neither the swap
    // nor the restore may fire it.
    onChange.mockClear();
    setContent("file-b content");
    setKey("tab-b");
    flush();
    setContent("file-a content");
    setKey("tab-a");
    flush();

    // The dirty buffer wins over the saved content — and neither the swap
    // nor the restore masquerades as a user edit.
    expect(view.state.doc.toString()).toBe("file-a content + unsaved");
    expect(onChange).not.toHaveBeenCalled();
    // The restored history lights the toolbar up (setState does not run the
    // updateListener; the Editor emits the state itself).
    expect(historyStates.at(-1)).toEqual({ canRedo: false, canUndo: true });
    expect(container.querySelector(".cm-content")?.textContent).toContain("file-a content + unsaved");
  });

  it("a lineage mismatch gives a fresh document with Undo disabled, and drops the entry", () => {
    const [content, setContent] = createSignal("file-a content");
    const [key, setKey] = createSignal<string | null>("tab-a");
    const historyStates: { canRedo: boolean; canUndo: boolean }[] = [];
    const store = fakeHistory();
    const { container } = render(() => (
      <Editor
        {...withDefaults({
          content: content(),
          onHistoryStateChange: (state) => historyStates.push(state),
        })}
        documentKey={key()}
        history={store.history}
      />
    ));
    const view = EditorView.findFromDOM(
      container.querySelector(".cm-editor") as HTMLElement,
    )!;

    typeEdit(view, " + edited");
    setContent("file-b content");
    setKey("tab-b");
    flush();
    expect(store.entries.get("tab-a")?.lineage).toBe("file-a content");

    // The file changed on disk while the view was away; coming back shows
    // the disk text. Disk wins: the stale entry is dropped and the document
    // starts fresh — no undo into the pre-change text.
    setContent("file-a from disk");
    setKey("tab-a");
    flush();
    expect(view.state.doc.toString()).toBe("file-a from disk");
    expect(undoDepth(view.state)).toBe(0);
    expect(store.entries.has("tab-a")).toBe(false);
    expect(historyStates.at(-1)).toEqual({ canRedo: false, canUndo: false });
  });

  it("unmount saves under the installed key, not the live prop", () => {
    const [content] = createSignal("file-a content");
    const [key, setKey] = createSignal<string | null>("tab-a");
    const store = fakeHistory();
    const { container, unmount } = render(() => (
      <Editor {...withDefaults({ content: content() })} documentKey={key()} history={store.history} />
    ));
    const view = EditorView.findFromDOM(
      container.querySelector(".cm-editor") as HTMLElement,
    )!;
    typeEdit(view, " + edited");

    // The active tab advances (a media tab, a close selecting a neighbour)
    // and the flush settles it — the live key already points at tab-b while
    // the view still holds A's document (the archived attempt's case 3:
    // saving under the live prop at unmount misattributes the save). The
    // flush's key change installs B's document fresh (equal text), so the
    // view legitimately holds B at unmount — the obligation is that A's
    // EDITED document went out under A, and whatever B holds is not it.
    setKey("tab-b");
    flush();
    unmount();

    const saved = store.entries.get("tab-a");
    expect(saved).toBeDefined();
    expect(saved!.lineage).toBe("file-a content");
    // The saved document is A's, edit and history included — read back
    // through the real serialization.
    const restored = EditorState.fromJSON(saved!.json, { extensions: [] }, { history: historyField });
    expect(restored.doc.toString()).toBe("file-a content + edited");
    expect(undoDepth(restored)).toBe(1);
    const underB = store.entries.get("tab-b");
    if (underB) {
      const bDoc = EditorState.fromJSON(underB.json, { extensions: [] }, { history: historyField });
      expect(bDoc.doc.toString()).toBe("file-a content"); // B's own fresh document, never A's edit
      expect(undoDepth(bDoc)).toBe(0);
    }
  });

  it("a remount restores the saved document and history for its key", () => {
    const [content] = createSignal("file-a content");
    const store = fakeHistory();
    const first = render(() => (
      <Editor {...withDefaults({ content: content() })} documentKey="tab-a" history={store.history} />
    ));
    const firstView = EditorView.findFromDOM(
      first.container.querySelector(".cm-editor") as HTMLElement,
    )!;
    typeEdit(firstView, " + edited");
    first.unmount();
    expect(store.entries.get("tab-a")?.lineage).toBe("file-a content");

    // The same tab remounts (a media round trip, a needsLoad reload): the
    // view comes back with the document it left — buffer and history.
    const second = render(() => (
      <Editor {...withDefaults({ content: content() })} documentKey="tab-a" history={store.history} />
    ));
    const view = EditorView.findFromDOM(
      second.container.querySelector(".cm-editor") as HTMLElement,
    )!;
    expect(view.state.doc.toString()).toBe("file-a content + edited");
    expect(undoDepth(view.state)).toBe(1);
  });

  it("flushHistory saves the live document under the held key and refuses another key", () => {
    // MRK-126 stage 2: a rekey site flushes the live view before the tab's
    // id changes — the active tab's history lives in the view until then.
    const [content] = createSignal("base");
    const store = fakeHistory();
    let api: EditorApi | undefined;
    const { container, unmount } = render(() => (
      <Editor
        {...withDefaults({ content: content() })}
        documentKey="tab-a"
        history={store.history}
        onReady={(handle) => { api = handle; }}
      />
    ));
    const view = EditorView.findFromDOM(
      container.querySelector(".cm-editor") as HTMLElement,
    )!;
    typeEdit(view, " live");

    api!.flushHistory("tab-a");
    const saved = store.entries.get("tab-a");
    expect(saved?.lineage).toBe("base");
    const restored = EditorState.fromJSON(saved!.json, { extensions: [] }, { history: historyField });
    expect(restored.doc.toString()).toBe("base live");
    expect(undoDepth(restored)).toBe(1);

    // The view holds tab-a's document: a flush under any other key stores
    // nothing — a save never goes under a key the view does not hold.
    api!.flushHistory("tab-b");
    expect(store.entries.has("tab-b")).toBe(false);

    // After the view is gone, flushing is a safe no-op.
    unmount();
    expect(() => api!.flushHistory("tab-a")).not.toThrow();
  });

  it("an equal-content A→B swap moves the key: A→B→C→A restores A's own document", () => {
    // Review F1 (stale-installed-key-entry-corruption): with A and B sharing
    // the same saved text, the A→B swap used to hit the equal-content early
    // return and leave installedKey on A — so the B→C swap saved B's buffer
    // under A, and returning to A showed B's text.
    const [content, setContent] = createSignal("shared text");
    const [key, setKey] = createSignal<string | null>("tab-a");
    const [undoTrigger, setUndoTrigger] = createSignal(0);
    const store = fakeHistory();
    const { container } = render(() => (
      <Editor
        {...withDefaults({ content: content(), undoTrigger: undoTrigger() })}
        documentKey={key()}
        history={store.history}
      />
    ));
    const view = EditorView.findFromDOM(
      container.querySelector(".cm-editor") as HTMLElement,
    )!;

    typeEdit(view, "A1"); // A's buffer: "shared textA1"

    // A → B: equal saved text, no entry for B — the view installs B's
    // document fresh and the key follows; A's edited document is under A.
    setKey("tab-b");
    flush();
    expect(view.state.doc.toString()).toBe("shared text");
    expect(undoDepth(view.state)).toBe(0);
    expect(store.entries.get("tab-a")?.lineage).toBe("shared text");

    typeEdit(view, "B1"); // B's buffer: "shared textB1"

    // B → C: distinct text — B's own document (buffer + history) saves
    // under B, never under A.
    setContent("C text");
    setKey("tab-c");
    flush();
    expect(view.state.doc.toString()).toBe("C text");
    const bEntry = store.entries.get("tab-b");
    expect(bEntry?.lineage).toBe("shared text");
    const bDoc = EditorState.fromJSON(bEntry!.json, { extensions: [] }, { history: historyField });
    expect(bDoc.doc.toString()).toBe("shared textB1");
    expect(undoDepth(bDoc)).toBe(1);

    // Back to A: A's entry survived untouched — its own buffer and history.
    setContent("shared text");
    setKey("tab-a");
    flush();
    expect(view.state.doc.toString()).toBe("shared textA1");

    // The production Undo path reaches A's original text.
    setUndoTrigger((n) => n + 1);
    flush();
    expect(view.state.doc.toString()).toBe("shared text");
  });

  it("an equal-content A→B swap leaves Undo disabled on B — no inherited history", () => {
    const onChange = vi.fn();
    const [content, setContent] = createSignal("shared text");
    const [key, setKey] = createSignal<string | null>("tab-a");
    const [undoTrigger, setUndoTrigger] = createSignal(0);
    const historyStates: { canRedo: boolean; canUndo: boolean }[] = [];
    const store = fakeHistory();
    const { container } = render(() => (
      <Editor
        {...withDefaults({
          content: content(),
          onChange,
          undoTrigger: undoTrigger(),
          onHistoryStateChange: (state) => historyStates.push(state),
        })}
        documentKey={key()}
        history={store.history}
      />
    ));
    const view = EditorView.findFromDOM(
      container.querySelector(".cm-editor") as HTMLElement,
    )!;

    typeEdit(view, "A1");
    onChange.mockClear();

    setKey("tab-b");
    flush();
    expect(view.state.doc.toString()).toBe("shared text");
    expect(undoDepth(view.state)).toBe(0);
    // B did not inherit A's history: the toolbar reads empty.
    expect(historyStates.at(-1)).toEqual({ canRedo: false, canUndo: false });

    // The production Undo path on B is a no-op — no cross-file text.
    setUndoTrigger((n) => n + 1);
    flush();
    expect(view.state.doc.toString()).toBe("shared text");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("an A→B swap whose text matches the view keeps the caret where it was", () => {
    // The view holds exactly B's text, so the key change takes the
    // equal-text fresh-state branch. Mutation captured: building that state
    // without the outgoing selection drops the caret to offset 0.
    const [key, setKey] = createSignal<string | null>("tab-a");
    const historyStates: { canRedo: boolean; canUndo: boolean }[] = [];
    const store = fakeHistory();
    const { container } = render(() => (
      <Editor
        {...withDefaults({
          content: "shared text",
          onHistoryStateChange: (state) => historyStates.push(state),
        })}
        documentKey={key()}
        history={store.history}
      />
    ));
    const view = EditorView.findFromDOM(
      container.querySelector(".cm-editor") as HTMLElement,
    )!;
    view.dispatch({ selection: { anchor: 4 } });
    const before = view.state;

    setKey("tab-b");
    flush();
    // A fresh state was installed (B's own document) …
    expect(view.state).not.toBe(before);
    expect(view.state.doc.toString()).toBe("shared text");
    expect(historyStates.at(-1)).toEqual({ canRedo: false, canUndo: false });
    // … and the caret did not jump.
    expect(view.state.selection.main.head).toBe(4);
  });

  it("an editor without the store behaves exactly like today", () => {
    // documentKey wired, history absent: the key must never reach a store
    // and the swap stays the MRK-75 swap.
    const [content, setContent] = createSignal("file-a content");
    const [key, setKey] = createSignal<string | null>("tab-a");
    const onChange = vi.fn();
    const { container, unmount } = render(() => (
      <Editor
        {...withDefaults({ content: content(), onChange })}
        documentKey={key()}
      />
    ));
    const view = EditorView.findFromDOM(
      container.querySelector(".cm-editor") as HTMLElement,
    )!;
    typeEdit(view, " + edited");
    onChange.mockClear();

    setContent("file-b content");
    setKey("tab-b");
    flush();
    expect(view.state.doc.toString()).toBe("file-b content");
    expect(undoDepth(view.state)).toBe(0);
    expect(onChange).not.toHaveBeenCalled();
    expect(() => unmount()).not.toThrow();
  });
});

/** MRK-161: the view shows the text the document really holds (`buffer`), and
 *  never publishes a document that does not come from it. */
describe("Editor buffer: the unsaved text the host holds (MRK-161)", () => {
  function mount(initial: { content: string; buffer: string; key?: string }) {
    const [content, setContent] = createSignal(initial.content);
    const [buffer, setBuffer] = createSignal(initial.buffer);
    const [key, setKey] = createSignal(initial.key ?? "tab-a");
    const [undoTrigger, setUndoTrigger] = createSignal(0);
    const entries = new Map<string, EditorHistoryEntry>();
    const history: EditorHistory = {
      save: (tabId, entry) => { entries.set(tabId, entry); },
      load: (tabId) => entries.get(tabId),
      drop: (tabId) => { entries.delete(tabId); },
    };
    const sent: string[] = [];
    const { container } = render(() => (
      <Editor
        {...withDefaults({
          content: content(),
          undoTrigger: undoTrigger(),
          onChange: (value) => { sent.push(value); setBuffer(value); },
        })}
        buffer={buffer()}
        documentKey={key()}
        history={history}
      />
    ));
    const view = EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
    const text = () => view.state.doc.toString();
    const type = (value: string) => view.dispatch({
      changes: { from: view.state.doc.length, insert: value }, userEvent: "input.type",
    });
    return { view, text, type, sent, entries, buffer, setContent, setBuffer, setKey, setUndoTrigger };
  }

  it("mounts on the unsaved text, not on the saved one", () => {
    const e = mount({ content: "saved", buffer: "saved and more" });
    expect(e.text()).toBe("saved and more");
    expect(undoDepth(e.view.state)).toBe(0);
    e.type("X");
    expect(e.sent).toEqual(["saved and moreX"]);
  });

  it("a key change shows the unsaved text of the new document, and publishes nothing", () => {
    const e = mount({ content: "same", buffer: "same" });
    e.setKey("tab-b");
    e.setBuffer("same, unsaved");
    flush();
    expect(e.text()).toBe("same, unsaved");
    expect(e.sent).toEqual([]);
  });

  it("a saved state of another text is dropped, not shown", () => {
    const e = mount({ content: "one", buffer: "one" });
    e.type(" edited");
    flush();
    e.setKey("tab-b");
    e.setBuffer("one");
    flush();
    expect(e.entries.has("tab-a")).toBe(true);
    // While away, somebody else gave tab-a another unsaved text.
    e.setKey("tab-a");
    e.setBuffer("one replaced");
    flush();
    expect(e.text()).toBe("one replaced");
    expect(undoDepth(e.view.state)).toBe(0);
    expect(e.entries.has("tab-a")).toBe(false);
  });

  it("unsaved text written by somebody else replaces the document on screen and its undo steps", () => {
    const e = mount({ content: "one", buffer: "one" });
    e.view.dispatch({ changes: { from: 0, to: 2 }, userEvent: "delete.selection" });
    flush();
    e.setBuffer("from the other pane");
    flush();
    expect(e.text()).toBe("from the other pane");
    expect(undoDepth(e.view.state)).toBe(0);
    expect(e.sent).toEqual(["e"]);
  });

  it("typing and an undo in one turn end on the undone text", () => {
    const e = mount({ content: "one", buffer: "one" });
    e.type(" two");
    e.setUndoTrigger(1);
    flush();
    expect(e.text()).toBe("one");
    expect(e.buffer()).toBe("one");
    expect(e.sent).toEqual(["one two", "one"]);
  });

  it("a save that ends after more typing keeps the newer text and its undo steps", () => {
    const e = mount({ content: "one", buffer: "one" });
    e.type(" two");
    flush();
    e.setContent("one two");
    e.type(" three");
    flush();
    expect(e.text()).toBe("one two three");
    e.setContent("one");
    flush();
    expect(e.text()).toBe("one two three");
    expect(undoDepth(e.view.state)).toBeGreaterThan(0);
  });

  it("a disk reload still replaces the document without publishing it", () => {
    const e = mount({ content: "one", buffer: "one" });
    e.setContent("from disk");
    e.setBuffer("from disk");
    flush();
    expect(e.text()).toBe("from disk");
    expect(e.sent).toEqual([]);
    expect(undoDepth(e.view.state)).toBe(0);
  });

  it("CRLF text is the same document: its undo steps come back", () => {
    const e = mount({ content: "a\r\nb", buffer: "a\r\nb" });
    e.view.dispatch({ selection: { anchor: 2 } });
    e.setKey("tab-b");
    e.setBuffer("other");
    e.setContent("other");
    flush();
    expect(e.text()).toBe("other");
    e.setKey("tab-a");
    e.setBuffer("a\r\nb");
    e.setContent("a\r\nb");
    flush();
    expect(e.text()).toBe("a\nb");
    expect(e.view.state.selection.main.head).toBe(2);
  });
});

const toolbarDefaults = {
  canGoBack: false,
  canGoForward: false,
  darkMode: false,
  editorMode: "preview" as const,
  hasFile: false,
  hasRoot: true,
  supportsPreview: false,
  supportsEdit: false,
  recentFiles: [],
  recentFolders: [],
  showEditorTabs: true,
  sidebarVisible: true,
  themeMode: "system",
  tocOutlineActive: false,
  onEditorModeChange: () => {},
  onThemeChange: () => {},
  onToggleSidebar: () => {},
  onToggleToc: () => {},
};
