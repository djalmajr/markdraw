/**
 * editor-swap-undo — MRK-75: a document swap (tab switch) must stay out of
 * CodeMirror's undo history, and autosave must never write one file's text
 * into another file.
 *
 * The defect (Cinzel MRK-75; e2e pins bugbash PV-15
 * undo-enabled-after-switch.e2e.ts): the swap dispatch in
 * packages/ui/src/components/editor.tsx (the props.content effect,
 * ~line 588) replaces the whole document tagged only with the custom
 * `externalContentSwap` annotation — no `Transaction.addToHistory.of(false)`
 * — so every file/tab swap is recorded as an undoable edit. Undo then lights
 * up on a pristine tab (canUndo = undoDepth > 0, emitHistoryState ~line 405),
 * and pressing it puts the previous file's text into the live buffer; the 1 s
 * autosave (apps/desktop/src/lib/file-autosave.ts) writes that cross-file
 * text to disk.
 *
 * This test mounts the REAL Editor and reuses the REAL createFileAutosave
 * over an in-memory file API (the module loads without a Tauri runtime,
 * verified with `bun -e "import(...)"`).
 * Competing actions per step: type an edit, swap the document, press Undo
 * (only while the UI offers it — canUndo), advance the clock past the
 * autosave delay, collapse a split whose closing pane holds an unsaved
 * version of one of the files (MRK-161).
 *
 * The pane, the tab store, the split and its merge, and the undo-history
 * store are the production ones (createPaneManager + createAppState). The
 * collapse is offered for a file whose copy here is clean, the branch that
 * writes into a tab this Editor already knows; the branches that add a tab
 * are covered by packages/ui/src/composables/collapse-editor.vtest.tsx.
 *
 * Invariants (checked after every settled step):
 *   - swap-not-undoable: right after a swap with no edits since, Undo is not
 *     available and the buffer equals the swapped-in file. Scoped to a clean
 *     session (no user edit before the swap): that is the pristine-tab defect
 *     class (PV-15), and the only scope the MRK-75 fix
 *     (addToHistory.of(false) on the swap dispatch) can satisfy — an edit
 *     made before the swap leaves real history behind it even once fixed.
 *   - no-cross-write: the in-memory disk content of a file never holds text
 *     that did not legitimately belong to it. Counted only on runs where the
 *     save really ran (writeLog non-empty). Provenance is tracked: an undo
 *     that leaves a buffer outside the active file's own legitimate texts
 *     (the defect: it restored the other file's text) contaminates the file,
 *     and typing on a contaminated buffer never adds its content to the
 *     legitimate set — a post-undo type cannot launder the cross-write into
 *     it. Any write whose content is not in the written file's own
 *     legitimate set, or that contains the other file's text, fails the
 *     check.
 *
 * MRK-75 is fixed (a tab change installs a whole editor state), so both
 * invariants are hard asserts — no knownBug masks. Bite proof (README,
 * "Proving the test against the defect"): plant the defect back (a tab
 * change that the undo history records) in a throwaway copy and these
 * assertions must fire.
 *
 *   - collapse-keeps-text (MRK-161): after a collapse, and after every swap
 *     to the file it wrote, the document is the text the file's tab holds.
 *
 * Reachability: swapCount/saveCount are counted in the page snapshot; the
 * final settle asserts both >= 1, and choices stops offering no-progress
 * actions near maxSteps, so no run can pass vacuously.
 */
import { assert, choice, test, type Choice, type World } from "@anomaly/tear/mbt";
import { browser, type MountContext } from "@anomaly/tear-browser";
import { createSignal, flush, runWithOwner } from "solid-js";
import { render } from "@solidjs/web";
import { Editor } from "@markdraw/ui/components/editor.tsx";
import { createAppState, type AppState } from "@markdraw/ui/composables/create-app-state.ts";
import { createPaneManager } from "@markdraw/ui/composables/create-pane-manager.ts";
import { createFileAutosave, type AutosaveTarget } from "../../../apps/desktop/src/lib/file-autosave.ts";
import "@markdraw/ui/styles/index.css";

type FileKey = "a" | "b";
interface FileRec {
  path: string;
  name: string;
}
const FILES: Record<FileKey, FileRec> = {
  a: { path: "notes-a.md", name: "notes-a.md" },
  b: { path: "notes-b.md", name: "notes-b.md" },
};
// Distinct lengths and vocabularies: a disk value can only cross between the
// files through the defect (undo of a swap restores the other file's text),
// never by coincidence.
const A0 = "alpha alpha alpha zero one two three four five";
const B0 = "beta beta beta six seven eight";
const ROOT_ID = "root-tear";
const MAX_STEPS = 14;
const AUTOSAVE_DELAY_MS = 1000; // file-autosave.ts setTimeout

type UiAction =
  | { kind: "type"; text: string }
  | { kind: "swap" }
  | { kind: "undo" }
  | { kind: "collapse"; file: FileKey; text: string };
type Act = { ui: UiAction } | { env: { kind: "advance"; by: { ms: number } } };

interface Snap {
  canUndo: boolean;
  canRedo: boolean;
  /** The pane's live buffer: the text the active tab holds. */
  liveDoc: string;
  /** The same text read back from the rendered DOM (cross-check). */
  domText: string;
  activeFile: FileKey;
  diskA: string;
  diskB: string;
  /** Every write the autosave really performed: { file, content }. */
  writeLog: { file: string; content: string }[];
  /** Swaps that really changed the document. */
  swapCount: number;
  /** Autosave writes that really happened. */
  saveCount: number;
  /** editorContent !== savedContent — a pending timer would write. */
  dirty: boolean;
  /** Files whose tab here has no unsaved edit (a collapse writes into it). */
  clean: { a: boolean; b: boolean };
  /** Tabs in the pane: a collapse into a clean copy never adds one. */
  tabCount: number;
}

interface Ref {
  activeFile: FileKey;
  edits: number;
  collapses: number;
  /** The document expected right after the last collapse. */
  afterCollapse: string;
  lastAction: "type" | "swap" | "undo" | "advance" | "collapse" | null;
  lastSwap: { to: FileKey; expected: string; clean: boolean } | null;
  /** Texts that legitimately belonged to each file (original + user edits
   *  made while that file was active and uncontaminated). Undo results are
   *  deliberately NOT added — they are classified by the no-cross-write
   *  check instead. */
  textsOfA: string[];
  textsOfB: string[];
  /** The file's current buffer holds text that did not legitimately belong
   *  to it (an undo restored the other file's text into it). Typing on such
   *  a buffer never adds its content to the legitimate set. Set-only by
   *  design: nothing in this model brings a contaminated buffer back to a
   *  legitimate text (swaps carry the contaminated tab buffer, typing only
   *  appends), so every write from it is a true cross-write. */
  contaminated: { a: boolean; b: boolean };
}

const snapOf = (w: World<Ref>): Snap => w.snapshots["ui"] as Snap;
const editFor = (st: Ref): string =>
  st.activeFile === "a" ? `alpha edit ${st.edits}` : `beta edit ${st.edits}`;

export default test<Act, Ref>({
  id: "editor-swap-undo: swaps stay out of undo history, autosave never writes another file's text",
  description:
    "type vs swap vs undo vs autosave clock: a pristine document swap never enables Undo and a save never writes the other file's text",
  maxSteps: MAX_STEPS,
  hosts: {
    ui: browser<void, UiAction, Snap>({
      build: { vite: { config: "./vite.config.ts" } },
      viewport: { width: 900, height: 600 },
      start: async (page) => {
        // The Editor creates its view in onSettled; wait for it so the first
        // act never races view creation.
        await page.waitForSelector(".cm-content", { timeout: 20000 });
      },
      act: async (page, a) => {
        if (a.kind === "type") {
          // A real user edit: focus, move the cursor to the document end
          // (defaultKeymap Mod-End), then type.
          await page.click(".cm-content");
          await page.keyboard.press("Control+End");
          await page.keyboard.type(a.text);
          return page.evaluate(() => window.__TEAR_EDITOR_HARNESS__!.afterEdit());
        }
        if (a.kind === "swap") {
          return page.evaluate(() => window.__TEAR_EDITOR_HARNESS__!.swap());
        }
        if (a.kind === "collapse") {
          return page.evaluate(
            ({ file, text }) => window.__TEAR_EDITOR_HARNESS__!.collapse(file, text),
            { file: a.file, text: a.text },
          );
        }
        return page.evaluate(() => window.__TEAR_EDITOR_HARNESS__!.undo());
      },
      observe: (page) =>
        page.evaluate(() => {
          const h = window.__TEAR_EDITOR_HARNESS__;
          if (!h) throw new Error("harness not mounted");
          return h.snapshot();
        }),
    }),
  },
  state: (): Ref => ({
    activeFile: "a",
    edits: 0,
    collapses: 0,
    afterCollapse: "",
    lastAction: null,
    lastSwap: null,
    textsOfA: [A0],
    textsOfB: [B0],
    contaminated: { a: false, b: false },
  }),
  choices(w: World<Ref>): Choice<Act>[] {
    const s = snapOf(w);
    const st = w.state;
    // Reachability guidance (ux-flows: "stop offering choices that make no
    // progress" while a needed reply is pending): near the end, force the
    // actions the invariants need, so no run can finish vacuously.
    if (s.swapCount === 0 && w.step >= MAX_STEPS - 3) {
      return [choice<Act>({ ui: { kind: "swap" } }, 1)];
    }
    if (s.saveCount === 0 && w.step === MAX_STEPS - 2) {
      return [choice<Act>({ ui: { kind: "type", text: editFor(st) } }, 1)];
    }
    if (s.saveCount === 0 && w.step === MAX_STEPS - 1) {
      return [choice<Act>({ env: { kind: "advance", by: { ms: AUTOSAVE_DELAY_MS + 100 } } }, 1)];
    }
    const out: Choice<Act>[] = [];
    // Cap sends so content stays bounded (the guidance above may exceed it —
    // a bounded buffer is not a requirement, reachability is).
    if (st.edits < 6) out.push(choice<Act>({ ui: { kind: "type", text: editFor(st) } }, 3));
    out.push(choice<Act>({ ui: { kind: "swap" } }, 3));
    // Undo only while the UI offers it (the toolbar button is disabled when
    // canUndo is false) — an unreachable action would pass vacuously.
    if (s.canUndo) out.push(choice<Act>({ ui: { kind: "undo" } }, 2));
    // Collapse a split whose closing pane edited one of these files.
    if (st.collapses < 3) {
      for (const file of ["a", "b"] as const) {
        if (s.clean[file]) out.push(choice<Act>({ ui: { kind: "collapse", file, text: ` ${file === "a" ? "alpha" : "beta"} pane two ${st.collapses}` } }, 1));
      }
    }
    // The clock: the autosave timer is 1 s; a partial advance races it, the
    // full one crosses the delay.
    out.push(choice<Act>({ env: { kind: "advance", by: { ms: 50 } } }, 1));
    out.push(choice<Act>({ env: { kind: "advance", by: { ms: AUTOSAVE_DELAY_MS + 100 } } }, s.dirty ? 3 : 1));
    return out;
  },
  act(w: World<Ref>, a: Act) {
    if ("env" in a) {
      w.state.lastAction = "advance";
      w.env.advance(a.env.by.ms);
      return;
    }
    if (a.ui.kind === "type") {
      w.state.edits += 1;
      w.state.lastAction = "type";
    } else if (a.ui.kind === "undo") {
      w.state.lastAction = "undo";
    } else if (a.ui.kind === "collapse") {
      w.state.collapses += 1;
      w.state.lastAction = "collapse";
    } else {
      w.state.lastAction = "swap";
    }
    w.hosts.ui.send(a.ui);
  },
  reply(w: World<Ref>, sent, r) {
    const a = sent.action as UiAction;
    if (a.kind === "type") {
      // The real post-edit buffer text (CodeMirror applied the keystrokes).
      // It legitimately belongs to the active file — unless the buffer is
      // contaminated (an undo restored the other file's text into it): the
      // foreign text is still in the buffer, so typing must not launder it
      // into the legitimate set.
      const text = (r as { buffer: string }).buffer;
      if (!w.state.contaminated[w.state.activeFile]) {
        if (w.state.activeFile === "a") w.state.textsOfA.push(text);
        else w.state.textsOfB.push(text);
      }
      return;
    }
    if (a.kind === "collapse") {
      // The closing pane's version of the file belongs to that file.
      const { merged, expected } = r as { merged: string; expected: string };
      (a.file === "a" ? w.state.textsOfA : w.state.textsOfB).push(merged);
      w.state.afterCollapse = expected;
      return;
    }
    if (a.kind === "swap") {
      const rr = r as { from: FileKey; to: FileKey; buffer: string; canUndo: boolean };
      const clean = w.state.edits === 0;
      w.state.lastSwap = { to: rr.to, expected: rr.buffer, clean };
      w.state.activeFile = rr.to;
      return;
    }
    // undo: the buffer value is deliberately NOT added to either file's text
    // set — an undo result is not a new text "belonging" to the file; the
    // cross-write classification reads the write log against those sets.
    // Provenance: an undo that leaves the buffer outside the active file's
    // own legitimate texts contaminated it — on the defect, undoing the swap
    // restored the other file's text. The file stays contaminated (see Ref);
    // a later type never legitimises the buffer.
    if (a.kind === "undo") {
      const buffer = (r as { buffer: string }).buffer;
      const own = w.state.activeFile === "a" ? w.state.textsOfA : w.state.textsOfB;
      if (!own.includes(buffer)) w.state.contaminated[w.state.activeFile] = true;
    }
  },
  check(w) {
    const s = snapOf(w as World<Ref>);
    const st = w.state;
    // The editor on screen shows the text the pane holds (MRK-161).
    assert(s.domText === s.liveDoc, "doc-tracking-sound",
      `pane buffer ${JSON.stringify(s.liveDoc.slice(0, 48))} != rendered DOM ${JSON.stringify(s.domText.slice(0, 48))}`);
    // swap-not-undoable (buffer half): right after a swap the buffer equals
    // the swapped-in file. Hard assert: it holds today and after the fix —
    // if it breaks, the swap itself did not land.
    if (st.lastAction === "swap" && st.lastSwap) {
      assert(
        s.liveDoc === st.lastSwap.expected,
        "swap-buffer-matches",
        `buffer after swap to ${st.lastSwap.to}: ${JSON.stringify(s.liveDoc.slice(0, 48))} != swapped-in content`,
      );
    }
    if (st.lastAction === "collapse") {
      assert(s.liveDoc === st.afterCollapse, "collapse-keeps-text",
        `document after the collapse: ${JSON.stringify(s.liveDoc)} != ${JSON.stringify(st.afterCollapse)}`);
      assert(s.tabCount === 2, "collapse-tab-count", `${s.tabCount} tabs after a merge into a clean copy`);
    }
    // swap-not-undoable: right after a clean swap (no user edit in the
    // session) Undo is not available — the swap dispatch keeps the history
    // empty, so canUndo stays false on the pristine tab. A swap after an
    // edit leaves real history behind it and is not a violation.
    if (st.lastAction === "swap" && st.lastSwap?.clean) {
      assert(
        !s.canUndo,
        "swap-not-undoable",
        `clean swap to ${st.lastSwap.to} left Undo available — the swap entered CodeMirror history`,
      );
    }
    // no-cross-write: counted only where the save really ran.
    if (s.saveCount > 0) {
      for (const wr of s.writeLog) {
        const own = wr.file === FILES.a.path ? st.textsOfA : st.textsOfB;
        const foreign = wr.file === FILES.a.path ? st.textsOfB : st.textsOfA;
        // A write is legitimate only when its content belongs to the written
        // file: its own texts (original + edits typed while it was active
        // and uncontaminated). Content outside that set — the defect's
        // undo-restored other-file text, typed over or not — is a
        // cross-write; the post-undo type cannot launder it into the set
        // (see the type reply).
        const legit = own.includes(wr.content) && !foreign.some((t) => wr.content.includes(t));
        assert(
          legit,
          "no-cross-write",
          `autosave wrote text that does not belong to ${wr.file}: ${JSON.stringify(wr.content.slice(0, 48))}`,
        );
      }
    }
    // Final settle: reachability.
    if (w.step >= MAX_STEPS) {
      assert(s.swapCount >= 1, "swap-reached", "no swap really happened in this run");
      assert(s.saveCount >= 1, "save-reached", "no autosave write ran in this run");
    }
  },
});

/** The page-side harness interface (window.__TEAR_EDITOR_HARNESS__). */
interface EditorHarness {
  swap(): { applied: boolean; from: FileKey; to: FileKey; buffer: string; canUndo: boolean };
  undo(): { buffer: string; canUndo: boolean };
  afterEdit(): { buffer: string; canUndo: boolean };
  /** Split, give the new pane an unsaved version of `file` (its saved text
   *  plus `text`), and collapse. */
  collapse(file: FileKey, text: string): { merged: string; expected: string };
  snapshot(): Snap;
}
declare global {
  interface Window {
    __TEAR_EDITOR_HARNESS__?: EditorHarness;
  }
}

/** Runs in the page: the real Editor over a real pane (createPaneManager +
 *  createAppState: tab store, collapse merge, undo-history store) and the real
 *  createFileAutosave, over an in-memory file API. */
function HarnessApp() {
  const disk = new Map<string, string>([
    [FILES.a.path, A0],
    [FILES.b.path, B0],
  ]);
  const writeLog: { file: string; content: string }[] = [];
  let swapCount = 0;
  let saveCount = 0;
  const historyState = { canUndo: false, canRedo: false };

  localStorage.clear();
  const manager = createPaneManager();
  const state: AppState = createAppState({
    paneManager: manager,
    applyTheme: () => {},
    getStoredTheme: () => "system",
    convertAdoc: async () => ({ html: "", frontmatter: null }),
    convertMarkdown: async () => ({ html: "", frontmatter: null }),
  });
  const pane = manager.panes()[0]!;
  const [undoTrigger, setUndoTrigger] = createSignal(0);
  const fsEntry = (key: FileKey) => ({ kind: "file" as const, name: FILES[key].name, path: FILES[key].path });
  const tabId = {} as Record<FileKey, string>;

  // What the loader leaves for two open files, with a.md on screen.
  runWithOwner(null, () => {
    for (const key of ["a", "b"] as const) {
      const text = disk.get(FILES[key].path)!;
      tabId[key] = pane.tabs.openTab(fsEntry(key), ROOT_ID, { background: true });
      pane.tabs.updateTabContent(tabId[key], { editorContent: text, savedContent: text, editorMode: "edit" });
    }
    flush();
    pane.tabs.activateTab(tabId.a);
    pane.setSelectedFile(fsEntry("a"));
    pane.setSelectedRootId(ROOT_ID);
    flush();
  });

  const activeFile = (): FileKey => (pane.tabs.activeTabId() === tabId.b ? "b" : "a");
  /** The text a file's tab holds: the pane's buffer while it is active. */
  const bufferOf = (key: FileKey) =>
    activeFile() === key ? pane.editorContent() : pane.tabs.getTab(tabId[key])!.editorContent;
  const savedOf = (key: FileKey) =>
    activeFile() === key ? pane.savedContent() : pane.tabs.getTab(tabId[key])!.savedContent;

  // The save target over the in-memory file API. Mirrors
  // apps/desktop/src/lib/folder.ts handleEditorSave: read the text of the tab
  // the autosave names, shown or not, synchronously, write, then update the
  // saved text of the tab it wrote.
  const save = async (target: AutosaveTarget) => {
    const tab = target.pane.tabs.getTab(target.tabId);
    if (!tab || tab.needsLoad) return;
    const shown = pane.tabs.activeTabId() === tab.id;
    if (shown && pane.selectedFile()?.path !== tab.filePath) return;
    const entry = { path: tab.filePath };
    const text = shown ? pane.editorContent() : tab.editorContent;
    await Promise.resolve(); // the await boundary a disk write has
    disk.set(entry.path, text);
    writeLog.push({ file: entry.path, content: text });
    saveCount += 1;
    if (pane.tabs.activeTabId() === tab.id && pane.selectedFile()?.path === entry.path) {
      pane.setSavedContent(text);
    } else {
      pane.tabs.updateTabContent(tab.id, { savedContent: text });
    }
    flush();
  };

  // The REAL production autosave: 1 s timer, guards checked at fire time.
  createFileAutosave(state, save, () => {});

  const swap = () => {
    const from = activeFile();
    const to: FileKey = from === "a" ? "b" : "a";
    const buffer = bufferOf(to);
    pane.tabs.activateTab(tabId[to]);
    pane.setSelectedFile(fsEntry(to));
    pane.setSelectedRootId(ROOT_ID);
    flush(); // the Editor document effect + autosave re-arm
    flush();
    swapCount += 1;
    return { applied: true, from, to, buffer, canUndo: historyState.canUndo };
  };

  const undo = () => {
    // The app's Undo path: the toolbar bumps undoTrigger; the Editor's
    // effect runs undo(view), and its onChange updates the buffer.
    setUndoTrigger((n) => n + 1);
    flush();
    flush();
    return { buffer: pane.editorContent(), canUndo: historyState.canUndo };
  };

  const afterEdit = () => {
    flush();
    return { buffer: pane.editorContent(), canUndo: historyState.canUndo };
  };

  const collapse = (key: FileKey, text: string) => {
    const saved = savedOf(key);
    const merged = saved + text;
    const expected = activeFile() === key ? merged : pane.editorContent();
    const closing = manager.splitFromActive()!;
    flush();
    const id = closing.tabs.openTab(fsEntry(key), ROOT_ID, { background: true });
    closing.tabs.updateTabContent(id, { editorContent: merged, savedContent: saved, editorMode: "edit" });
    flush();
    manager.setActivePane(0);
    flush();
    manager.collapseRightPane();
    flush();
    flush();
    return { merged, expected };
  };

  window.__TEAR_EDITOR_HARNESS__ = {
    swap,
    undo,
    afterEdit,
    collapse,
    snapshot: () => ({
      canUndo: historyState.canUndo,
      canRedo: historyState.canRedo,
      liveDoc: pane.editorContent(),
      // The document on screen: CodeMirror renders one .cm-line div per
      // document line; the join reproduces doc.toString().
      domText: [...document.querySelectorAll<HTMLElement>(".cm-content .cm-line")]
        .map((el) => el.textContent ?? "")
        .join("\n"),
      activeFile: activeFile(),
      diskA: disk.get(FILES.a.path)!,
      diskB: disk.get(FILES.b.path)!,
      writeLog: writeLog.map((w) => ({ ...w })),
      swapCount,
      saveCount,
      dirty: pane.editorContent() !== pane.savedContent(),
      clean: { a: bufferOf("a") === savedOf("a"), b: bufferOf("b") === savedOf("b") },
      tabCount: pane.tabs.tabs().length,
    }),
  };

  return (
    <div style={{ height: "100%", display: "flex", "flex-direction": "column" }}>
      <Editor
        content={pane.savedContent()}
        buffer={pane.editorContent()}
        documentKey={pane.tabs.activeTabId()}
        history={state.editorHistoryFor(pane)}
        darkMode={false}
        fileName={pane.selectedFile()?.name}
        findTrigger={0}
        indentMode="spaces"
        indentSize={2}
        redoTrigger={0}
        searchOpen={false}
        showInvisibles={false}
        showLineNumbers={false}
        syncScrollActive={false}
        syncScrollTargetRatio={null}
        syncScrollTargetVersion={0}
        undoTrigger={undoTrigger()}
        wrapText={false}
        onReady={(api) => { (pane as typeof pane & { editorApi?: typeof api }).editorApi = api; }}
        onChange={(value) => {
          const file = pane.selectedFile();
          if (file) state.debouncedConvert(value, file.path, async () => null, pane);
        }}
        onHistoryStateChange={(h) => {
          historyState.canUndo = h.canUndo;
          historyState.canRedo = h.canRedo;
        }}
        onScrollRatioChange={() => {}}
        onSearchOpenChange={() => {}}
      />
    </div>
  );
}

export function mount(root: HTMLElement, _ctx: MountContext) {
  root.style.cssText = "height:100vh;display:flex;flex-direction:column";
  render(() => <HarnessApp />, root);
}
