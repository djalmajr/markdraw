// MRK-102: an edit goes to the pane that produced it, not to the pane that
// was active when the change fired.
//
// The defect: the editor onChange (pane-view.tsx) activates its pane and
// calls `s.debouncedConvert(...)` in the SAME event dispatch; in Solid's
// browser build (the one the app ships, and the one
// packages/ui/vitest.config.ts resolves with ["development", "browser"])
// the activation write is STAGED, so debouncedConvert's
// `paneManager.activePane()` read saw the PREVIOUS active pane. The
// Ctrl/Cmd+1/2 "Focus first/second pane" command activates a pane WITHOUT
// moving DOM focus (apps/desktop/src/app.tsx `view.focusFirstPane`), so
// after it the DOM-focused editor and the active pane differ, and typing
// routed the text into the other pane's buffer (the conversion job for the
// focused pane was dropped — its preview never converted).
//
// The fix: `debouncedConvert(newContent, filePath, readFile, editingPane?)`
// with `const pane = editingPane ?? paneManager.activePane()`
// (create-app-state.ts), and the editor passes its own pane (pane-view.tsx
// onChange). These tests drive the REAL graph (createAppState + real pane
// stores) and the REAL PaneView onChange handler (Editor/Preview mocked —
// same set as pane-view.vtest.tsx), with no flush between the activation
// write and the conversion call, exactly as the app delivers the dispatch.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, flush, runWithOwner } from "solid-js";
import { cleanup, render } from "@solidjs/testing-library";
import type { FSEntry } from "@markdraw/core/types.ts";
import { createAppState, type AppState } from "./create-app-state.ts";
import { createPaneManager } from "./create-pane-manager.ts";
import type { PaneManager } from "./create-pane-manager.ts";
import type { PaneStore } from "./create-pane-store.ts";
import { PaneView } from "../components/pane-view.tsx";

// The heavy children bring CodeMirror/markdown-it/dnd; the routing under
// test is PaneView's onChange + AppState, so stub the leaves (the same mock
// set pane-view.vtest.tsx uses). The Editor stub captures each pane's
// onChange — the real handler under test.
const editorCtl = vi.hoisted(() => ({
  change: new Map<string, (content: string) => void>(),
}));
vi.mock("../components/editor.tsx", () => ({
  Editor: (props: { fileName?: string; onChange?: (content: string) => void }) => {
    if (props.fileName && props.onChange) editorCtl.change.set(props.fileName, props.onChange);
    return <div data-testid="editor-stub" />;
  },
}));
vi.mock("../components/preview.tsx", () => ({ Preview: () => <div data-testid="preview-stub" /> }));
vi.mock("../components/editor-toolbar.tsx", () => ({ EditorToolbar: () => null }));
vi.mock("../components/content-toolbar.tsx", () => ({ ContentToolbar: () => null }));
vi.mock("../components/tab-bar.tsx", () => ({ TabBar: () => null, fromTabDndId: () => null }));
vi.mock("../components/empty-state.tsx", () => ({ EmptyState: () => null }));
vi.mock("../lib/dnd/index.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/dnd/index.ts")>(),
  useDroppable: () => ({ ref: () => {}, isDropTarget: () => false }),
}));

const NOTES: FSEntry = { kind: "file", path: "notes.md", name: "notes.md" };
const GUIDE: FSEntry = { kind: "file", path: "guide.md", name: "guide.md" };
const TEXT_NOTES = "alpha base\n";
const TEXT_GUIDE = "beta base\n";

function openLoadedDoc(pane: PaneStore, entry: FSEntry, text: string) {
  // The loader's seeding of a loaded document (mirrors the tear host's
  // openLoadedPaneDoc): buffer, preview and the tab cache all agree.
  const tabId = pane.tabs.openTab(entry, "root");
  pane.setEditorContent(text);
  pane.setSavedContent(text);
  pane.setHtml(`<p>${text}</p>`);
  pane.setFrontmatter(null);
  pane.setSelectedFile(entry);
  pane.setSelectedRootId("root");
  pane.setEditorMode("split");
  pane.tabs.updateTabContent(tabId, {
    editorContent: text,
    savedContent: text,
    html: `<p>${text}</p>`,
    frontmatter: null,
    includePaths: [],
    needsLoad: false,
  });
}

interface Fixture {
  state: AppState;
  paneManager: PaneManager;
  pane0: PaneStore;
  pane1: PaneStore;
  dispose: () => void;
}

function setup(): Fixture {
  const paneManager = createPaneManager();
  let dispose = (): void => {};
  const state = createRoot((d) => {
    dispose = d;
    return createAppState({
      applyTheme: () => {},
      convertAdoc: async () => ({ html: "", frontmatter: null }),
      convertMarkdown: async () => ({ html: "", frontmatter: null }),
      getStoredTheme: () => "system",
      paneManager,
    });
  });
  flush();
  state.addRoot({ collapsed: false, entries: [NOTES, GUIDE], id: "root", name: "ws" });
  flush();
  const pane0 = paneManager.panes()[0]!;
  openLoadedDoc(pane0, NOTES, TEXT_NOTES);
  paneManager.splitFromActive();
  // Split is its own dispatch: publish the staged pane list before seeding
  // the second pane, or `activePane()` still reads the one-pane list.
  flush();
  const pane1 = paneManager.activePane();
  openLoadedDoc(pane1, GUIDE, TEXT_GUIDE);
  flush();
  return { state, paneManager, pane0, pane1, dispose };
}

// Let the 300 ms edit debounce and the (mocked, instant) conversion finish
// against the live root, so no stray timer fires after dispose.
async function settleEdits(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 400));
  flush();
}

const disposers: Array<() => void> = [];
beforeEach(() => {
  localStorage.clear();
});
afterEach(async () => {
  cleanup();
  editorCtl.change.clear();
  for (const dispose of disposers.splice(0)) dispose();
  await settleEdits();
});

describe("MRK-102 — debouncedConvert routes an edit to its editing pane", () => {
  it("an edit routed with pane 2 while pane 1 is active (same tick) lands in pane 2, pane 1 untouched", async () => {
    const { state, paneManager, pane0, pane1, dispose } = setup();
    disposers.push(dispose);
    // Ctrl/Cmd+1 "Focus First Pane": pane 1 becomes active; DOM focus stays
    // in pane 2's editor (the command never moves it).
    runWithOwner(null, () => paneManager.setActivePane(0));
    flush();
    expect(paneManager.activePaneIndex()).toBe(0);

    const token = "mrk102-token";
    const typed = `beta typed ${token}`;
    // ONE task, no flush — exactly the editor onChange dispatch
    // (pane-view.tsx:584-604): the onActivate write is staged, so an
    // activePane() read inside debouncedConvert would still see pane 0.
    // The fixed call carries the editing pane.
    runWithOwner(null, () => {
      paneManager.setActivePane(1); // props.onActivate?.()
      const active = pane1.tabs.getActiveTab();
      if (active && !active.isPinned) pane1.tabs.pinTab(active.id);
      state.debouncedConvert(typed, GUIDE.path, async () => null, pane1);
    });
    flush();

    expect(pane1.editorContent()).toBe(typed);
    expect(pane0.editorContent()).toBe(TEXT_NOTES);
    await settleEdits();
  });

  it("the active-pane fallback still serves callers without an editing pane", async () => {
    // The 3-argument form keeps working for callers that have no pane of
    // their own (the desktop vtests and any host-level caller): the edit
    // routes to the ACTIVE pane, as before the fix.
    const { state, paneManager, pane0, pane1, dispose } = setup();
    disposers.push(dispose);
    runWithOwner(null, () => paneManager.setActivePane(0));
    flush();

    const typed = "alpha typed fallback";
    runWithOwner(null, () => {
      state.debouncedConvert(typed, NOTES.path, async () => null);
    });
    flush();

    expect(pane0.editorContent()).toBe(typed);
    expect(pane1.editorContent()).toBe(TEXT_GUIDE);
    await settleEdits();
  });
});

describe("MRK-102 — PaneView onChange passes its own pane", () => {
  it("typing in pane 2's editor while pane 1 is active lands in pane 2, never pane 1", async () => {
    const { state, paneManager, pane0, pane1, dispose } = setup();
    disposers.push(dispose);
    render(() => (
      <>
        <PaneView
          pane={pane0} state={state} paneIndex={0} isActive={false}
          onActivate={() => runWithOwner(null, () => paneManager.setActivePane(0))}
        />
        <PaneView
          pane={pane1} state={state} paneIndex={1} isActive={true}
          onActivate={() => runWithOwner(null, () => paneManager.setActivePane(1))}
        />
      </>
    ));
    // One editor mounted per pane, keyed by the file it shows.
    expect(editorCtl.change.get("notes.md")).toBeInstanceOf(Function);
    expect(editorCtl.change.get("guide.md")).toBeInstanceOf(Function);

    // Ctrl/Cmd+1 "Focus First Pane": pane 1 active, DOM focus still in
    // pane 2's editor (the shortcut never moves it).
    runWithOwner(null, () => paneManager.setActivePane(0));
    flush();
    expect(paneManager.activePaneIndex()).toBe(0);

    // pane 2's editor onChange — ONE dispatch, no inner flush: activate,
    // pin, convert (the real handler; the suppression mutant drops the pane
    // argument here and this test fails).
    const token = "mrk102-pane2-token";
    runWithOwner(null, () => editorCtl.change.get("guide.md")!(`beta typed ${token}`));
    flush();

    expect(pane1.editorContent()).toBe(`beta typed ${token}`);
    expect(pane0.editorContent()).toBe(TEXT_NOTES);
    await settleEdits();
  });
});