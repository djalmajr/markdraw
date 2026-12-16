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
 * over an in-memory file API; the pane behind them is a minimal signal-only
 * harness stub (the guards under test are the production ones — the module
 * loads without a Tauri runtime, verified with `bun -e "import(...)"`).
 * Competing actions per step: type an edit, swap the document, press Undo
 * (only while the UI offers it — canUndo), advance the clock past the
 * autosave delay.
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
 *     legitimate set, or that contains the other file's text, fires the mask.
 *
 * The test fails today on the defect — masked as a known bug so the gate
 * stays green until the fix lands:
 *   - knownBug("mrk-75-cross-write") fires where the cross-write is caught;
 *   - knownBug("mrk-75-swap-in-history") is deferred to the final settle so
 *     the trial first exercises the consequence chain (undo -> autosave).
 * Flip proof (README, "Known-bug flip"): with the fix planted
 * (Transaction.addToHistory.of(false) on the swap dispatch) `--masks run`
 * stops failing and the masked counts drop to zero.
 *
 * Reachability: swapCount/saveCount are counted in the page snapshot; the
 * final settle asserts both >= 1, and choices stops offering no-progress
 * actions near maxSteps, so no run can pass vacuously. The live buffer text
 * is tracked by the harness (onChange + the two content-change paths that
 * dispatch outside onChange), not re-read from CodeMirror, so observe stays
 * a pure read.
 */
import { assert, choice, knownBug, test, type Choice, type World } from "@anomaly/tear/mbt";
import { browser, type MountContext } from "@anomaly/tear-browser";
import { createSignal, flush } from "solid-js";
import { render } from "@solidjs/web";
import { Editor } from "@markdraw/ui/components/editor.tsx";
import { createFileAutosave } from "../../../apps/desktop/src/lib/file-autosave.ts";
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

type UiAction = { kind: "type"; text: string } | { kind: "swap" } | { kind: "undo" };
type Act = { ui: UiAction } | { env: { kind: "advance"; by: { ms: number } } };

interface Snap {
  canUndo: boolean;
  canRedo: boolean;
  /** The harness's mirror of the CodeMirror document text. */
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
}

interface Ref {
  activeFile: FileKey;
  edits: number;
  lastAction: "type" | "swap" | "undo" | "advance" | null;
  lastSwap: { to: FileKey; expected: string; clean: boolean } | null;
  /** A clean swap left Undo available (the defect, on screen). */
  swapDefectObserved: boolean;
  undoAfterSwap: boolean;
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
    lastAction: null,
    lastSwap: null,
    swapDefectObserved: false,
    undoAfterSwap: false,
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
    if (st.swapDefectObserved && !st.undoAfterSwap && s.canUndo && w.step >= 4 && w.step <= 10) {
      // The defect is on screen: drive its consequence chain — undo the
      // phantom history, then let the autosave timer run.
      return [
        choice<Act>({ ui: { kind: "undo" } }, 3),
        choice<Act>({ env: { kind: "advance", by: { ms: AUTOSAVE_DELAY_MS + 100 } } }, 2),
      ];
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
      w.state.undoAfterSwap = true;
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
    if (a.kind === "swap") {
      const rr = r as { from: FileKey; to: FileKey; buffer: string; canUndo: boolean };
      const clean = w.state.edits === 0;
      w.state.lastSwap = { to: rr.to, expected: rr.buffer, clean };
      // swap-not-undoable, recorded not thrown: the trial must continue so
      // the consequence chain (undo -> autosave -> cross-write) can run;
      // the mask fires at the final settle instead.
      if (clean && rr.canUndo) w.state.swapDefectObserved = true;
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
    // The harness's document mirror must equal what CodeMirror really holds,
    // or every buffer-based invariant below would prove the wrong thing.
    assert(s.domText === s.liveDoc, "doc-tracking-sound",
      `harness liveDoc ${JSON.stringify(s.liveDoc.slice(0, 48))} != rendered DOM ${JSON.stringify(s.domText.slice(0, 48))}`);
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
        if (!own.includes(wr.content) || foreign.some((t) => wr.content.includes(t))) {
          knownBug("mrk-75-cross-write", { issue: "MRK-75" });
        }
      }
    }
    // Final settle: reachability + the deferred swap-not-undoable mask.
    if (w.step >= MAX_STEPS) {
      assert(s.swapCount >= 1, "swap-reached", "no swap really happened in this run");
      assert(s.saveCount >= 1, "save-reached", "no autosave write ran in this run");
      if (st.swapDefectObserved) {
        knownBug("mrk-75-swap-in-history", { issue: "MRK-75" });
      }
    }
  },
});

/** The page-side harness interface (window.__TEAR_EDITOR_HARNESS__). */
interface EditorHarness {
  swap(): { applied: boolean; from: FileKey; to: FileKey; buffer: string; canUndo: boolean };
  undo(): { buffer: string; canUndo: boolean };
  afterEdit(): { buffer: string; canUndo: boolean };
  snapshot(): Snap;
}
declare global {
  interface Window {
    __TEAR_EDITOR_HARNESS__?: EditorHarness;
  }
}

/** Runs in the page: the real Editor + the real createFileAutosave over an
 *  in-memory file API. The pane is a signal-only stub of the slice the
 *  production autosave reads (PaneViewSlice + tab identity); every guard
 *  under test is the production one in file-autosave.ts. */
function HarnessApp() {
  const disk = new Map<string, string>([
    [FILES.a.path, A0],
    [FILES.b.path, B0],
  ]);
  const writeLog: { file: string; content: string }[] = [];
  const tabBuffer: Record<FileKey, string> = { a: A0, b: B0 };
  let liveDoc = A0;
  let swapCount = 0;
  let saveCount = 0;
  const historyState = { canUndo: false, canRedo: false };

  const [activeFile, setActiveFile] = createSignal<FileKey>("a");
  const [editorContent, setEditorContent] = createSignal(A0);
  const [savedContent, setSavedContent] = createSignal(A0);
  const [selectedFile, setSelectedFile] = createSignal<FileRec>(FILES.a);
  const [selectedRootId, setSelectedRootId] = createSignal<string | null>(ROOT_ID);
  const [undoTrigger, setUndoTrigger] = createSignal(0);

  const tabA = { id: "tab-a", needsLoad: false, filePath: FILES.a.path, rootId: ROOT_ID, isPinned: true };
  const tabB = { id: "tab-b", needsLoad: false, filePath: FILES.b.path, rootId: ROOT_ID, isPinned: true };

  const pane = {
    editorContent,
    setEditorContent,
    savedContent,
    setSavedContent,
    selectedFile,
    setSelectedFile,
    selectedRootId,
    setSelectedRootId,
    html: () => "",
    setHtml: () => {},
    editorMode: () => "edit" as const,
    setEditorMode: () => {},
    loading: () => false,
    setLoading: () => {},
    frontmatter: () => null,
    setFrontmatter: () => {},
    paneId: "pane-tear",
    tabs: {
      getActiveTab: () => (activeFile() === "a" ? tabA : tabB),
      activeTabId: () => (activeFile() === "a" ? "tab-a" : "tab-b"),
    },
  };

  // The save target over the in-memory file API. Mirrors
  // apps/desktop/src/lib/folder.ts handleEditorSave: read the buffer
  // synchronously, write, then update savedContent under the identity guards
  // the production save re-checks after its await.
  const save = async () => {
    const entry = pane.selectedFile();
    const tab = pane.tabs.getActiveTab();
    if (!entry || tab?.needsLoad) return;
    if (entry.path !== tab!.filePath) return;
    const text = pane.editorContent();
    await Promise.resolve(); // the await boundary a disk write has
    disk.set(entry.path, text);
    writeLog.push({ file: entry.path, content: text });
    saveCount += 1;
    if (pane.tabs.activeTabId() === (tab?.id ?? null) && pane.selectedFile()?.path === entry.path) {
      setSavedContent(text);
      flush();
      // The Editor's content effect mirrors: doc !== content -> replace-all
      // dispatch (externalContentSwap-tagged, so no onChange fires).
      if (liveDoc !== text) liveDoc = text;
    }
  };

  // The REAL production autosave: 1 s timer, guards checked at fire time.
  createFileAutosave(
    { paneManager: { activePane: () => pane } } as unknown as Parameters<typeof createFileAutosave>[0],
    save,
    () => {},
  );

  const onChange = (value: string) => {
    // pane-view.tsx onChange -> debouncedConvert -> setEditorContent: the
    // buffer write is synchronous there; the debounce only gates the preview
    // conversion, which this harness does not mount.
    liveDoc = value;
    tabBuffer[activeFile()] = value;
    setEditorContent(value);
  };

  const swap = () => {
    const from = activeFile();
    const to: FileKey = from === "a" ? "b" : "a";
    // create-tab-store.ts snapshotActiveTab mirror: the source tab keeps the
    // pane's current buffer.
    tabBuffer[from] = pane.editorContent();
    // activateTab/restoreTab mirror: the pane takes the target tab's state —
    // its working buffer and its saved (on-disk) content.
    setActiveFile(to);
    setEditorContent(tabBuffer[to]);
    setSavedContent(disk.get(FILES[to].path)!);
    setSelectedFile(FILES[to]);
    setSelectedRootId(ROOT_ID);
    flush(); // the Editor content effect (swap dispatch) + autosave re-arm
    flush();
    // The Editor content effect mirror: doc !== new content -> replace-all
    // dispatch (externalContentSwap-tagged: no onChange, history records it
    // today — that is the defect).
    const newContent = disk.get(FILES[to].path)!;
    const pre = liveDoc;
    if (pre !== newContent) liveDoc = newContent;
    if (liveDoc !== pre) swapCount += 1;
    return { applied: liveDoc !== pre, from, to, buffer: liveDoc, canUndo: historyState.canUndo };
  };

  const undo = () => {
    // The app's Undo path: the toolbar bumps undoTrigger; the Editor's
    // effect runs undo(view). The undo dispatch carries no
    // externalContentSwap tag, so onChange fires and this handler updates
    // the buffer bookkeeping synchronously.
    setUndoTrigger((n) => n + 1);
    flush();
    flush();
    return { buffer: liveDoc, canUndo: historyState.canUndo };
  };

  const afterEdit = () => ({ buffer: liveDoc, canUndo: historyState.canUndo });

  window.__TEAR_EDITOR_HARNESS__ = {
    swap,
    undo,
    afterEdit,
    snapshot: () => ({
      canUndo: historyState.canUndo,
      canRedo: historyState.canRedo,
      liveDoc,
      // Cross-check of the liveDoc mirror: CodeMirror renders one .cm-line
      // div per document line; the join reproduces doc.toString().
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
    }),
  };

  return (
    <div style={{ height: "100%", display: "flex", "flex-direction": "column" }}>
      <Editor
        content={savedContent()}
        darkMode={false}
        fileName={FILES[activeFile()].name}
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
        onChange={onChange}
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