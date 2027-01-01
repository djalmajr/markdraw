/**
 * conversion-generation: the edit-conversion generation contract of
 * `packages/ui/src/composables/create-app-state.ts` —
 *
 *   "Every edit takes a generation; only a result of the newest generation,
 *    for the document the pane still shows, is published" (:1767-1769)
 *
 * driven through the REAL machinery: `createAppState` (real `scheduleEdit`,
 * `runEditConverts`, `carryEdit`, `debouncedConvert`), the real pane/tab
 * stores, and the real rename/move/activate flows from
 * `apps/desktop/src/lib/tab-actions.ts` (`renameOpenTab`, `moveTab`,
 * `activateTab`). The converter (`config.convertMarkdown` / `convertAdoc`)
 * is a test double whose completions are actions, so a conversion can
 * finish in any order, out of order, or after its document was
 * renamed/moved/switched away.
 *
 * The open question this settles (explore 2026-12-16 batch e, Split-5 /
 * Split-13, probe `tests/e2e/tauri/bugbash/split-guide-preview-and-count.e2e.ts`):
 * does the guide preview and word count in split pane 2 contradict its
 * editor? The hypothesis under test was a conversion result landing in the
 * wrong pane. Invariants, per the brief:
 *
 *   1. stale-dropped — a completion of an older generation, or one for a
 *      document the pane no longer shows, never reaches the preview
 *      (asserted inside the `complete` step: every pane's html and every
 *      tab snapshot are byte-identical before and after a superseded
 *      completion resolves);
 *   2. newest-published — once all jobs settle (no pending conversion and
 *      no pending debounce timer), each pane's preview is the conversion of
 *      the text its editor buffer holds for the document it shows (the
 *      preview never contradicts the editor — the Split-5 contract), and
 *      when the newest text of a document was typed in that pane since the
 *      last tab disturbance, the preview carries exactly that text under a
 *      name the document holds (carry renames republish under the new name);
 *   3. no-cross-pane — a result never lands in the other pane (the identity
 *      embedded in each pane's html must be a name one of that pane's shown
 *      documents holds; asserted in `check` every step).
 *
 * The oracle tracks buffers per TAB, not per path (review F2): production
 * keys edit conversions by pane + `editKey(tabId, rootId, filePath)`
 * (`create-app-state.ts:1830-1831`), and a move can open a second tab of
 * the same path with an independent buffer — so every scheduleEdit records
 * the job's identity + text (the `schedules` queue), every conversion is
 * tagged with the record that started it, and staleness is judged against
 * the job's OWN tab: identity gone (rename/move) or text superseded for
 * that identity. A completion that publishes to its own tab's background
 * snapshot is current, never stale. The `rename` action mirrors production
 * `handleRename` -> `repointTabs` (`folder.ts:540-556`): every tab in
 * every pane takes the new identity, active tab first (review F1: renaming
 * only the active pane's tab leaves another pane showing the old path, so
 * its next edit converts under a path the pane does not show — a false
 * failure on correct code).
 *
 * Reachability is asserted once at the final step: completions that arrived
 * while the job was running across a rename/move (`carryWhileRunning`),
 * superseded (stale) completions, out-of-order completions, both panes
 * edited, rename, move and tab switch each exercised at least once — and
 * every completion tagged with its schedule record (`reach-schedule-
 * tagging`), so the per-tab staleness check has no blind spot.
 *
 * Build: the gate runs `--conditions browser`, so `solid-js` resolves to
 * its BROWSER build (dist/solid.js) — the one the desktop app ships
 * (packages/ui-races/vite.config.ts and packages/ui/vitest.config.ts use
 * the same `["development", "browser"]` conditions). With no export
 * condition Bun resolves the SERVER build (dist/server.js), where signal
 * writes are synchronous; in the browser build writes are STAGED and a
 * read in the same task sees the pre-write value until Solid's own
 * scheduling point publishes them (`schedule()` queues
 * `queueMicrotask(flush)`, @solidjs/signals prod scheduler.js:618).
 * The model therefore mirrors the app's task delivery: one action is one
 * event dispatch — its production calls run in one staged task, with no
 * flush inside — and each action ends at Solid's post-dispatch flush
 * (the explicit `flush()` calls below ARE the app's scheduling point,
 * never an extra one). Where the app delivers two calls in separate
 * dispatches (a pane mousedown activating before a LATER typing dispatch;
 * repointTabs before the tree refresh), the model keeps the dispatch
 * boundary; where the app runs them in one dispatch (the repointTabs loop;
 * the editor onChange's activate + convert), the model runs them in one
 * staged task exactly as production does.
 *
 * Keyboard focus is its own concern (MRK-102). The app has TWO ways to make
 * a pane active, and they differ in DOM focus: a pane mousedown
 * (`pane-view.tsx:472` `onMouseDown` -> `onActivate`) activates AND focuses
 * that pane's editor, while the Ctrl+1/Ctrl+2 "Focus first/second pane"
 * command (`apps/desktop/src/app.tsx:3493-3501`, menu `:3043-3060`) calls
 * only `setActivePane` — it never moves DOM focus, and `setActivePane`
 * (`create-pane-manager.ts:89-94`) only writes the signal. So after a
 * shortcut the ACTIVE pane and the DOM-FOCUSED editor can be different
 * panes. The model tracks that split: `pointerFocus(pane)` is the mousedown
 * dispatch (sets the active pane AND the DOM focus), `shortcutFocus(pane)` is
 * the Ctrl+1/2 command (sets the active pane, leaves DOM focus where it was).
 * `edit` types into the editor that HOLDS DOM focus and runs, in ONE staged
 * task with no inner flush, exactly what the editor onChange runs
 * (`pane-view.tsx:584-604`): `props.onActivate?.()` -> `setActivePane` of the
 * focused pane, the preview-tab pin, then `s.debouncedConvert(content, path,
 * readFile, pane)` — the editor passes its OWN pane. Before the MRK-102 fix
 * the call carried no pane and `debouncedConvert` read `activePane()` in the
 * same dispatch; because the activate write is staged, that read saw the
 * PREVIOUS active pane, so when the DOM-focused pane was not the active pane
 * the edit landed in the wrong pane's buffer and its conversion was dropped.
 * The old model pre-activated every edit with a flush, inventing a dispatch
 * boundary the keyboard path does not have and hiding the defect (review F1);
 * the model now passes the focused pane exactly as the fixed production call
 * does, and the landing check (`no-cross-pane-edit`) fails hard on ANY
 * cross-pane landing — no `knownBug` mask (MRK-102 fixed).
 *
 * Run: `bunx tear test tests/conversion-generation.tear.ts --runs 25
 * --conditions browser` (from packages/ui-races) or
 * `bash tests/gate-conversion-generation.sh`.
 * DOM globals come from `conversion-generation-dom.ts` (happy-dom via
 * @markdraw/ui's devDependency, resolved by relative path — this package
 * adds no dependency). Timers stay with tear's virtual clock
 * (`clock: "virtual"`): the 300 ms edit debounce fires through
 * `ctx.clock.advanceMs`.
 */
import { assert, choice, expect, fail, host, test } from "@anomaly/tear/mbt";
import type { Choice, World } from "@anomaly/tear/mbt";
import type { VirtualHostClock } from "@anomaly/tear/host";
// DOM globals must exist before the app-state graph loads (it reads
// document/localStorage/matchMedia at module scope and at creation).
import "./conversion-generation-dom.ts";
import { createRoot, flush, runWithOwner } from "solid-js";
import { createAppState } from "@markdraw/ui/composables/create-app-state.ts";
import { createPaneManager } from "@markdraw/ui/composables/create-pane-manager.ts";
import type { PaneManager } from "@markdraw/ui/composables/create-pane-manager.ts";
import type { PaneStore } from "../../ui/src/composables/create-pane-store.ts";
import { createTabActions } from "../../../apps/desktop/src/lib/tab-actions.ts";
import type { FSEntry } from "../../core/src/types.ts";

const ROOT = "root";
/** PREFIX_STEPS deterministic prefix steps + 32 free-search steps. The free
 * phase was 8 steps until the review (F1/F2 surfaced only in it); it was
 * lengthened to 32 — backed by the 500-run seed-1 reproducer and the 200-run
 * search passing on correct code (see the slice report and README). The prefix
 * grew with the focus actions (MRK-102): each pane-switching edit is preceded
 * by the `pointerFocus` mousedown dispatch that puts DOM focus on it. */
const MAX_STEPS = 70;
/** The deterministic prefix (steps 1..PREFIX_STEPS): one fixed chain that exercises
 * every mechanism this test exists for — out-of-order completions, a
 * superseded (stale) completion, a carry rename while a job runs, a carry
 * move while a job runs, a completion routed while another pane is active,
 * and a switch-away-and-back across a running job — so the reachability
 * counters at the final step hold in EVERY run, and each planted defect in
 * the negative controls has a discriminating step. The MAX_STEPS -
 * PREFIX_STEPS steps after the prefix are the free search: any
 * interleaving of the same actions, with the invariants asserted at every
 * step. The prefix only ever uses `pointerFocus` (active pane === DOM-focused
 * pane), so it never opens the focus-desynchronisation window; the free
 * search adds `shortcutFocus` to open it and keep the fixed edit routing
 * exercised. */
const PREFIX_STEPS = 38;
const PREFIX: Act[] = [
  // pane 1 edits B; its job starts.
  { kind: "edit" },
  { kind: "advance", ms: 300 },
  // pane 0 edits A; its job starts — two jobs pending at once.
  { kind: "pointerFocus", pane: 0 },
  { kind: "edit" },
  { kind: "advance", ms: 300 },
  // Complete the NEWER job first: out of order (the older B job still runs).
  { kind: "complete", which: "newest" },
  // A second edit supersedes the still-running B job.
  { kind: "pointerFocus", pane: 1 },
  { kind: "edit" },
  // Complete the older (now superseded) B job: stale — it must drop.
  // The queued B job starts from the same completion.
  { kind: "complete", which: "oldest" },
  { kind: "complete", which: "oldest" },
  // Rename carry: edit B, start its job, rename mid-flight.
  { kind: "edit" },
  { kind: "advance", ms: 300 },
  { kind: "rename" },
  // The carried job (new identity) starts; the old one is still pending.
  { kind: "advance", ms: 300 },
  // Complete the old-identity job: stale — it must drop.
  { kind: "complete", which: "oldest" },
  // The carried job publishes under the new name.
  { kind: "complete", which: "oldest" },
  // Move carry: edit A, start its job, move the tab mid-flight.
  { kind: "pointerFocus", pane: 0 },
  { kind: "edit" },
  { kind: "advance", ms: 300 },
  { kind: "move" },
  // The carried job in the target pane starts; the old-pane job is pending.
  { kind: "advance", ms: 300 },
  // Complete the old-pane job: the tab is gone there — it must drop.
  { kind: "complete", which: "oldest" },
  // The carried job publishes in the target pane.
  { kind: "complete", which: "oldest" },
  // Switch the active tab (background-tab publication path).
  { kind: "switchTab" },
  // A completion routed while the OTHER pane is active: the B job of pane 1
  // completes while pane 0 is active (it was activated by the C edit). The
  // result belongs to pane 1 only — a cross-pane landing shows here.
  { kind: "pointerFocus", pane: 1 },
  { kind: "edit" },
  { kind: "advance", ms: 300 },
  { kind: "pointerFocus", pane: 0 },
  { kind: "edit" },
  { kind: "advance", ms: 300 },
  { kind: "complete", which: "oldest" },
  { kind: "complete", which: "oldest" },
  // Switch-away-and-back across a running job: the job publishes to the
  // background tab's snapshot while the pane shows another document; coming
  // back must restore a preview that matches the restored buffer.
  { kind: "pointerFocus", pane: 1 },
  { kind: "edit" },
  { kind: "advance", ms: 300 },
  { kind: "switchTab" },
  { kind: "complete", which: "oldest" },
  { kind: "switchTab" },
];

/** The render double: embeds the content AND the file path it converted
 * under, so a stale identity (an old name) or stale content is observable
 * in the pane's html. */
const render = (filePath: string, content: string) => `<p>${content}</p><!--${filePath}-->`;
const identityOf = (html: string): string | null => {
  const m = html.match(/<!--(.*)-->$/);
  return m ? m[1]! : null;
};
/** Splits a render-double html into its content and identity parts. */
const parseRendered = (html: string): { content: string; identity: string } | null => {
  const m = html.match(/^<p>([\s\S]*)<\/p><!--(.*)-->$/);
  return m ? { content: m[1]!, identity: m[2]! } : null;
};

/** Would production drop this job's completion? True when the job's tab
 * identity is gone (a rename re-keyed the tab through `updateTabFile`, a
 * move closed the source tab) or a newer scheduleEdit superseded its text
 * for the SAME identity. Both correspond to production dropping the
 * result: an identity change re-keys `carryEdit`
 * (`create-app-state.ts:2001-2028`), a new schedule bumps `doc.gen` — the
 * running job's `current.gen === doc.gen` gate (`create-app-state.ts:1899`)
 * then rejects it. The check is per tab (F2): two tabs of one path hold
 * independent generations, so a completion that publishes to its own tab's
 * background snapshot is current, never stale. */
const isStale = (app: App, job: PendingJob): boolean => {
  const tag = job.tag;
  if (!tag) {
    // Untagged: the schedule tracking has a hole — fall back to the
    // document-level path check and count it (asserted absent at the end).
    app.untaggedCompletions += 1;
    const jobKey = app.pathIndex.get(job.filePath);
    const jobDoc = jobKey ? app.docs.get(jobKey) : undefined;
    return !jobDoc || jobDoc.path !== job.filePath;
  }
  const pane = app.paneManager.panes()[tag.pane];
  const tab = tag.tabId !== null && pane ? pane.tabs.getTab(tag.tabId) : undefined;
  const identityGone = !tab || tab.filePath !== tag.filePath || tab.rootId !== tag.rootId;
  const newest = app.lastScheduled.get(identityKeyOf(tag));
  return identityGone || newest?.content !== job.content;
};

const ENTRY_A: FSEntry = { kind: "file", path: "notes.md", name: "notes.md" };
const ENTRY_B: FSEntry = { kind: "file", path: "guide.adoc", name: "guide.adoc" };
const ENTRY_C: FSEntry = { kind: "file", path: "other.md", name: "other.md" };
const TEXT_A = "alpha base\n";
const TEXT_B = "beta base\n";
const TEXT_C = "gamma base\n";

type Act =
  | { kind: "edit" }
  | { kind: "pointerFocus"; pane: 0 | 1 }
  | { kind: "shortcutFocus"; pane: 0 | 1 }
  | { kind: "advance"; ms: 300 | 700 }
  | { kind: "complete"; which: "oldest" | "newest" }
  | { kind: "rename" }
  | { kind: "move" }
  | { kind: "switchTab" };

interface Counters {
  edits0: number;
  edits1: number;
  completedOldest: number;
  completedNewest: number;
  renames: number;
  moves: number;
  switches: number;
  /** A rename or move arrived while the document's conversion job was still
   * running — the carryEdit path with something to carry. */
  carryWhileRunning: number;
  /** A completion whose job was superseded: newer text, or a new identity
   * (rename/move) since the job started. Its result must never publish. */
  staleCompletions: number;
  /** A completion that skipped an older still-pending job (out of order). */
  outOfOrder: number;
  /** A completion that landed in a background tab's snapshot instead of the
   * pane (the document became a background tab while its job ran). */
  backgroundPublishes: number;
}

/** A conversion job's production identity: the pane it was scheduled in,
 * plus the tab, root and path at schedule time — production keys edit
 * converts by pane + `editKey(tabId, rootId, filePath)`
 * (`create-app-state.ts:1830-1831`). */
interface JobIdentity {
  pane: number;
  tabId: string | null;
  rootId: string | null;
  filePath: string;
}
type EditSite = Parameters<ReturnType<typeof createAppState>["carryEdit"]>[0];
/** One scheduleEdit: the job's identity + its text, recorded before the
 * conversion starts so the completion can be judged per tab (F2). */
interface ScheduleRec extends JobIdentity {
  content: string;
}

/** The oracle's identity key: pane + tab + root + path — the shape
 * production's `editKey` uses, plus the pane. */
const identityKeyOf = (r: JobIdentity) =>
  `${r.pane}\u0000${r.tabId ?? ""}\u0000${r.rootId ?? ""}\u0000${r.filePath}`;

interface PendingJob {
  seq: number;
  filePath: string;
  content: string;
  resolve: (result: { html: string; frontmatter: null }) => void;
  /** The schedule record that started this conversion. Null means the
   * oracle's schedule tracking has a hole: counted (`untaggedCompletions`)
   * and asserted absent at the final step. */
  tag: JobIdentity | null;
}

interface DocOracle {
  path: string;
  /** Every name this document has held (newest last). A pane's html may
   * carry any of them: a clean rename (no pending job) does not republish,
   * so the on-screen preview legitimately keeps the name it converted
   * under — the real render does not embed the path at all. The text is
   * NOT here: two tabs of one document hold independent buffers (F2), so
   * text is tracked per tab identity (`schedules` / `lastScheduled`). */
  pathHistory: string[];
}

interface PaneSnap {
  html: string;
  editorContent: string;
  shownPath: string | null;
}
interface Snap {
  pendingJobs: number;
  pendingTimers: number;
  activePaneIndex: number;
  activePaneTabs: number;
  /** Which pane's editor holds DOM focus, or -1 when none does (see App). */
  domFocus: number;
  panes: PaneSnap[];
}

interface App {
  state: ReturnType<typeof createAppState>;
  paneManager: PaneManager;
  actions: ReturnType<typeof createTabActions>;
  jobs: PendingJob[];
  clock: VirtualHostClock | undefined;
  /** Stable doc key -> oracle (current name, name history). */
  docs: Map<string, DocOracle>;
  /** Every path a document ever had -> its doc key (stale jobs resolve
   * through it). Paths are unique per document: renames mint new ones. */
  pathIndex: Map<string, string>;
  /** Schedule records of jobs not converted yet (FIFO): the convert double
   * consumes the record whose (filePath, content) matches the conversion —
   * an edit's text is unique (`#N`) and a carry re-schedule keeps the
   * retired text, so exactly one live record can match. */
  schedules: ScheduleRec[];
  /** The newest schedule record per identity key: what a carry re-schedule
   * carries, and what a job's text-staleness is judged against. */
  lastScheduled: Map<string, ScheduleRec>;
  /** Completions with no schedule record: must stay zero (asserted at the
   * final step) — otherwise the per-tab staleness check has a blind spot. */
  untaggedCompletions: number;
  /** Per pane index: the doc keys that pane has shown (active tab). */
  paneDocs: Set<string>[];
  tree: FSEntry[];
  editCounter: number;
  renameCounts: Map<string, number>;
  /** Per pane: the doc key + text typed via `edit` in that pane, valid
   * until a tab switch or move disturbs the pane's buffer (the tab-cache
   * restore then owns the buffer, and this test does not model it). */
  lastTyped: ({ key: string; content: string } | null)[];
  /** Which pane's editor holds DOM focus, or -1 when NO editor holds it.
   * `pointerFocus` (a mousedown) moves it together with the active pane;
   * `shortcutFocus` (Ctrl/Cmd+1/2) moves only the active pane, so the two
   * can diverge — the MRK-102 window. `edit` types into THIS pane's editor
   * and is only offered when an editor holds focus. A tab move clears it to
   * -1: the move gestures are pointer interactions on the tab, and the tab
   * element that takes focus is removed by `moveTab`'s closeTab. */
  domFocus: number;
  /** Flags the host act sets for the last step; the test's `reply` reads
   * them into the counters (the tape records them as step facts). */
  lastCarryWhileRunning: boolean;
  lastStaleCompletion: boolean;
  lastBackgroundPublish: boolean;
  dispose: () => void;
}

function openLoadedPaneDoc(pane: PaneStore, entry: FSEntry, text: string) {
  const tabId = pane.tabs.openTab(entry, ROOT);
  pane.setEditorContent(text);
  pane.setSavedContent(text);
  pane.setHtml(render(entry.path, text));
  pane.setFrontmatter(null);
  pane.setSelectedFile(entry);
  pane.setSelectedRootId(ROOT);
  pane.setEditorMode("split");
  pane.tabs.updateTabContent(tabId, {
    editorContent: text,
    savedContent: text,
    html: render(entry.path, text),
    frontmatter: null,
    includePaths: [],
    needsLoad: false,
  });
  flush();
}

const conversionGeneration = host<App, Act, void, Snap>({
  clock: "virtual",
  open: (ctx) => {
    localStorage.clear();
    const jobs: PendingJob[] = [];
    let seq = 0;
    // The converter double: one pending completion per conversion, resolved
    // by the `complete` action — completions can land in any order. Every
    // conversion is tagged with the schedule record that started it (the
    // job's production identity), matched by (filePath, content): the
    // record is consumed by the conversion it started, and a record left
    // behind by a cleared timer holds text no later schedule can repeat
    // (edit texts are unique; a carry keeps the retired text under a new
    // identity whose record replaced the old one).
    const schedules: ScheduleRec[] = [];
    const lastScheduled = new Map<string, ScheduleRec>();
    const convert = (opts: { filePath: string; fileContent: string }) =>
      new Promise<{ html: string; frontmatter: null }>((resolve) => {
        let tag: JobIdentity | null = null;
        for (let i = 0; i < schedules.length; i++) {
          const rec = schedules[i]!;
          if (rec.filePath === opts.filePath && rec.content === opts.fileContent) {
            tag = { pane: rec.pane, tabId: rec.tabId, rootId: rec.rootId, filePath: rec.filePath };
            schedules.splice(i, 1);
            break;
          }
        }
        jobs.push({ seq: seq++, filePath: opts.filePath, content: opts.fileContent, resolve, tag });
      });
    const paneManager = createPaneManager();
    // The oracle mirrors the schedule side of the contract: every
    // scheduleEdit — the test's `edit` action (via debouncedConvert) or
    // production's carryEdit (a rename/move re-converting a pending job)
    // — records the job's identity + text. carryEdit retires the old
    // identity's records first (the pending job it re-schedules is dead),
    // so a re-schedule under a new identity replaces the old record even
    // when the move keeps the path.
    const noteCarry = (from: EditSite, to: EditSite) => {
      const panes = paneManager.panes();
      const fromKey = identityKeyOf({
        pane: panes.indexOf(from.pane),
        tabId: from.tabId,
        rootId: from.rootId,
        filePath: from.filePath,
      });
      for (let i = schedules.length - 1; i >= 0; i--) {
        if (identityKeyOf(schedules[i]!) === fromKey) schedules.splice(i, 1);
      }
      const retired = lastScheduled.get(fromKey);
      lastScheduled.delete(fromKey);
      const rec: ScheduleRec = {
        pane: panes.indexOf(to.pane),
        tabId: to.tabId,
        rootId: to.rootId,
        filePath: to.filePath,
        content: retired?.content ?? "",
      };
      schedules.push(rec);
      lastScheduled.set(identityKeyOf(rec), rec);
    };
    // A move onto a tab of the same file carries the edit through the merge handler
    // of the app state, and not through `state.carryEdit`.
    const setTabMergeHandler = paneManager.setTabMergeHandler;
    paneManager.setTabMergeHandler = (handler) => setTabMergeHandler(handler && ((merge) => {
      const { rootId, filePath } = merge.tab;
      noteCarry(
        { pane: merge.source, tabId: merge.tab.id, rootId, filePath },
        { pane: merge.target, tabId: merge.targetId, rootId, filePath },
      );
      handler(merge);
    }));
    let disposeFn = (): void => {};
    const state = createRoot((dispose) => {
      disposeFn = dispose;
      return createAppState({
        applyTheme: () => {},
        convertAdoc: convert as never,
        convertMarkdown: convert as never,
        getStoredTheme: () => "system" as never,
        paneManager,
      });
    });
    const tree: FSEntry[] = [
      { ...ENTRY_A },
      { ...ENTRY_B },
      { ...ENTRY_C },
    ];
    state.addRoot({ collapsed: false, entries: tree, id: ROOT, name: "ws" });
    flush();
    // The real rename/move/activate flows (apps/desktop/src/lib/tab-actions.ts).
    // The loader and watcher stubs are never reached: the seeded tabs are
    // loaded (needsLoad false), so neither renameOpenTab nor moveTab calls
    // them.
    const actions = createTabActions({
      state,
      rootPaths: () => new Map([[ROOT, "/virtual/ws"]]),
      syncWatcher: (() => {}) as never,
      loadTabContent: (async () => {}) as never,
      loadFileContent: (async () => {}) as never,
    });
    const realCarryEdit = state.carryEdit;
    state.carryEdit = (from, to) => {
      noteCarry(from, to);
      realCarryEdit(from, to);
    };
    const pane0 = paneManager.panes()[0]!;
    openLoadedPaneDoc(pane0, ENTRY_A, TEXT_A);
    paneManager.splitFromActive();
    // Task boundary: split is its own dispatch (app-shell's split control),
    // and the next open is a later dispatch — Solid's scheduling point
    // publishes the staged paneList/activeIndex writes in between
    // (scheduler.js:618). Without the flush the browser build's
    // `activePane()` still reads the one-pane list and seeds doc B into
    // pane 0 (the step-0 `no-cross-pane` failure this replaced).
    flush();
    openLoadedPaneDoc(paneManager.activePane(), ENTRY_B, TEXT_B);
    // A second (background) tab in each pane: the "switch the active tab"
    // action and the background-tab publication path.
    for (const pane of paneManager.panes()) {
      const cTabId = pane.tabs.openTab(ENTRY_C, ROOT, { background: true });
      pane.tabs.updateTabContent(cTabId, {
        editorContent: TEXT_C,
        savedContent: TEXT_C,
        html: render(ENTRY_C.path, TEXT_C),
        frontmatter: null,
        includePaths: [],
        needsLoad: false,
      });
    }
    flush();
    const docs = new Map<string, DocOracle>([
      ["A", { path: ENTRY_A.path, pathHistory: [ENTRY_A.path] }],
      ["B", { path: ENTRY_B.path, pathHistory: [ENTRY_B.path] }],
      ["C", { path: ENTRY_C.path, pathHistory: [ENTRY_C.path] }],
    ]);
    const pathIndex = new Map<string, string>([
      [ENTRY_A.path, "A"],
      [ENTRY_B.path, "B"],
      [ENTRY_C.path, "C"],
    ]);
    return {
      state,
      paneManager,
      actions,
      jobs,
      clock: ctx.clock,
      docs,
      pathIndex,
      schedules,
      lastScheduled,
      untaggedCompletions: 0,
      paneDocs: [new Set(["A", "C"]), new Set(["B", "C"])],
      tree,
      editCounter: 0,
      renameCounts: new Map(),
      lastTyped: [null, null],
      // Pane 1 is the active pane after the split; its editor holds DOM focus.
      domFocus: 1,
      lastCarryWhileRunning: false,
      lastStaleCompletion: false,
      lastBackgroundPublish: false,
      dispose: disposeFn,
    };
  },
  act: async (app, a) => {
    app.lastCarryWhileRunning = false;
    app.lastStaleCompletion = false;
    app.lastBackgroundPublish = false;
    const shownDocOf = (pane: PaneStore): { key: string; doc: DocOracle } | null => {
      const path = pane.selectedFile()?.path;
      if (!path) return null;
      const key = app.pathIndex.get(path);
      if (!key) return null;
      return { key, doc: app.docs.get(key)! };
    };
    if (a.kind === "edit") {
      // `edit` types into the editor that HOLDS DOM focus: the app's editor
      // onChange fires in the focused editor and runs, in ONE event dispatch
      // (pane-view.tsx:584-604):
      //   props.onActivate?.()        -> setActivePane(focused pane)
      //   pinTab(active preview tab)  -> VSCode-parity preview pin
      //   s.debouncedConvert(content, entry.path, ..., pane)
      // so the model runs those three calls in ONE staged task with no inner
      // flush. The conversion call carries the FOCUSED pane — the MRK-102
      // fix: before it, debouncedConvert read paneManager.activePane() at
      // call time (create-app-state.ts:1965-1981), and the staged
      // setActivePane write was invisible to that read in the browser build,
      // so an edit typed while another pane was active routed to the
      // PREVIOUS active pane. The old model pre-activated with a flush and
      // hid it (review F1).
      const focus = app.domFocus;
      // No editor holds DOM focus (after a tab move the focused tab element
      // was removed — tab-actions.ts closeTab — and focus fell to the page):
      // typing goes nowhere. `choices` does not offer `edit` in this state;
      // a pointerFocus is the only way to get an editor focused again.
      if (focus < 0) return;
      const pane = app.paneManager.panes()[focus]!;
      const shown = shownDocOf(pane);
      if (!shown) return;
      // The oracle's path for the document IS the path the pane shows: a
      // rename repoints every tab in every pane (folder.ts repointTabs),
      // so the two can never diverge — assert it (the F1 failure mode).
      assert(
        shown.doc.path === pane.selectedFile()?.path,
        "oracle-path-sync",
        `oracle doc ${shown.key} path ${shown.doc.path} != pane ${focus} shown path ${pane.selectedFile()?.path}`,
      );
      // ONE staged task, no inner flush (pane-view.tsx:584-604): activate,
      // pin, convert — the activate write stays staged, exactly as production
      // delivers it.
      app.paneManager.setActivePane(focus); // props.onActivate?.()
      const activeTab = pane.tabs.getActiveTab(); // the preview-tab pin
      if (activeTab && !activeTab.isPinned) pane.tabs.pinTab(activeTab.id);
      // Typing appends to the pane's LIVE buffer: two tabs of one document
      // (a moved duplicate) hold independent buffers (F2), so the base is
      // the buffer this pane shows, not a per-document oracle text.
      const content = `${pane.editorContent()}#${app.editCounter++}`;
      app.lastTyped[focus] = { key: shown.key, content };
      // Record the schedule exactly as scheduleEdit captures it
      // (create-app-state.ts:1979-1980): pane + active tab + root + path.
      const rec: ScheduleRec = {
        pane: focus,
        tabId: pane.tabs.activeTabId(),
        rootId: pane.selectedRootId(),
        filePath: shown.doc.path,
        content,
      };
      app.schedules.push(rec);
      app.lastScheduled.set(identityKeyOf(rec), rec);
      runWithOwner(null, () => {
        // The editor passes its OWN pane (pane-view.tsx:603) — the fix that
        // routes the edit to the pane that produced it (MRK-102).
        app.state.debouncedConvert(content, shown.doc.path, async () => null, pane);
      });
      // Solid's post-dispatch scheduling point: publishes the staged
      // setActivePane/pinTab/buffer writes (this flush IS the app's, never an
      // extra one).
      flush();
      // The text must land in the editor the user typed into (the DOM-focused
      // pane) — never in the previously active one. Any other landing is a
      // cross-pane defect (MRK-102 was exactly this; fixed, no mask).
      const landedIn = app.paneManager.panes().findIndex((p) => p.editorContent() === content);
      if (landedIn !== focus) {
        fail(
          "no-cross-pane-edit",
          `edit of DOM-focused pane ${focus} landed in pane ${landedIn}`,
        );
      }
      return;
    }
    if (a.kind === "pointerFocus") {
      // A pane mousedown (pane-view.tsx:472 -> app-shell.tsx:1055
      // `setActivePane`): activates the pane AND focuses its editor; the
      // dispatch ends at Solid's scheduling point (the flush).
      app.paneManager.setActivePane(a.pane);
      app.domFocus = a.pane;
      flush();
      return;
    }
    if (a.kind === "shortcutFocus") {
      // The Ctrl+1/Ctrl+2 "Focus first/second pane" command
      // (apps/desktop/src/app.tsx:3493-3501, menu commands :3043-3060):
      // setActivePane ONLY — it never moves DOM focus, so the focused editor
      // stays where it was (create-pane-manager.ts:89-94 writes the signal).
      // This is what desynchronises the active pane from DOM focus (MRK-102).
      app.paneManager.setActivePane(a.pane);
      flush();
      return;
    }
    if (a.kind === "advance") {
      await app.clock!.advanceMs(a.ms);
      flush();
      return;
    }
    if (a.kind === "complete") {
      const jobs = app.jobs;
      if (jobs.length === 0) return;
      const target = a.which === "oldest" ? jobs[0]! : jobs[jobs.length - 1]!;
      // Superseded: newer text for the same tab identity, or a new identity
      // (rename/move) since the job started. Such a completion must never
      // publish (stale-dropped) — judged per tab, not per path (F2).
      const stale = isStale(app, target);
      const beforePanes = app.paneManager.panes().map((p) => p.html());
      const beforeTabs = app.paneManager
        .panes()
        .map((p) => p.tabs.tabs().map((t) => `${t.id}:${t.html}`));
      jobs.splice(jobs.indexOf(target), 1);
      target.resolve({ html: render(target.filePath, target.content), frontmatter: null });
      // Let the runEditConverts continuation (a microtask chain) publish.
      for (let i = 0; i < 6; i++) await Promise.resolve();
      flush();
      const afterPanes = app.paneManager.panes().map((p) => p.html());
      const afterTabs = app.paneManager
        .panes()
        .map((p) => p.tabs.tabs().map((t) => `${t.id}:${t.html}`));
      const paneChanged = afterPanes.some((h, i) => h !== beforePanes[i]);
      const tabChanged = afterTabs.some((list, i) => list.some((v, j) => v !== beforeTabs[i]![j]));
      if (stale) {
        // stale-dropped: a superseded completion changes no preview and no
        // background tab snapshot.
        for (let i = 0; i < afterPanes.length; i++) {
          expect(afterPanes[i], "stale-dropped").toEqual(beforePanes[i]);
        }
        for (let i = 0; i < afterTabs.length; i++) {
          for (let j = 0; j < afterTabs[i]!.length; j++) {
            expect(afterTabs[i]![j], "stale-dropped").toEqual(beforeTabs[i]![j]);
          }
        }
        app.lastStaleCompletion = true;
      } else {
        if (paneChanged || tabChanged) {
          if (!paneChanged && tabChanged) app.lastBackgroundPublish = true;
        }
      }
      return;
    }
    if (a.kind === "rename") {
      const pane = app.paneManager.activePane();
      const shown = shownDocOf(pane);
      if (!shown) return;
      const k = (app.renameCounts.get(shown.key) ?? 0) + 1;
      app.renameCounts.set(shown.key, k);
      const oldPath = shown.doc.path;
      const ext = oldPath.endsWith(".adoc") ? ".adoc" : ".md";
      const stem = oldPath.replace(/\.(adoc|md)$/, "");
      const newPath = `${stem}-r${k}${ext}`;
      const entry: FSEntry = { kind: "file", path: newPath, name: newPath };
      // A job of this document still running (tagged with the old path): the
      // carryEdit path has something to carry. An untagged job (a tracking
      // hole) falls back to the path index.
      const running = app.jobs.some((j) =>
        j.tag ? j.tag.filePath === oldPath : app.pathIndex.get(j.filePath) === shown.key);
      app.lastCarryWhileRunning = running;
      shown.doc.pathHistory.push(newPath);
      // Mirror production handleRename -> repointTabs (folder.ts:540-556,
      // called at :591): EVERY tab in EVERY pane whose path matches takes
      // the new identity, active tab first — not only the active pane's tab
      // (the F1 failure: a tab left at the old path makes its pane's next
      // edit convert under a path the pane does not show, and production
      // drops the result). repointTabs is ONE event dispatch: the whole
      // loop runs in a single staged task with no flush inside, exactly as
      // the app runs it — a second tab's renameOpenTab reads the staged
      // (pre-loop) tab list and its functional tab-list update chains onto
      // the first at the task's flush point, as in the browser build.
      for (const pn of app.paneManager.panes()) {
        const tabs = pn.tabs.tabs();
        const activeId = pn.tabs.activeTabId();
        const active = tabs.find((t) => t.id === activeId);
        const ordered = active ? [active, ...tabs.filter((t) => t.id !== activeId)] : tabs;
        for (const tab of ordered) {
          if (tab.rootId !== ROOT) continue;
          if (tab.filePath !== oldPath && !tab.filePath.startsWith(`${oldPath}/`)) continue;
          const targetPath = `${newPath}${tab.filePath.slice(oldPath.length)}`;
          const targetEntry: FSEntry = { kind: "file", path: targetPath, name: targetPath };
          runWithOwner(null, () => {
            app.actions.renameOpenTab(pn, ROOT, tab.filePath, targetEntry, ROOT, tab.id);
          });
        }
      }
      // The task boundary publishes the staged tab-list writes.
      flush();
      // The tree follows the rename in its own dispatch, like handleRename's
      // `await refreshRoot(rootId)` AFTER repointTabs (folder.ts:592) —
      // moveTab looks the file up in it.
      app.tree = app.tree.map((e) => (e.path === oldPath ? entry : e));
      runWithOwner(null, () => {
        app.state.addRoot({ collapsed: false, entries: app.tree, id: ROOT, name: "ws" });
      });
      flush();
      shown.doc.path = newPath;
      app.pathIndex.set(newPath, shown.key);
      return;
    }
    if (a.kind === "move") {
      const paneIndex = app.paneManager.activePaneIndex();
      const pane = app.paneManager.panes()[paneIndex]!;
      const tabId = pane.tabs.activeTabId();
      if (!tabId) return;
      const tab = pane.tabs.getTab(tabId);
      if (!tab) return;
      const key = app.pathIndex.get(tab.filePath);
      // A job of THIS tab (tagged with this pane + tab id) still running: the
      // carryEdit path has something to carry. An untagged job (a tracking
      // hole) falls back to the path index.
      const running = app.jobs.some((j) =>
        j.tag
          ? j.tag.pane === paneIndex && j.tag.tabId === tabId
          : key !== undefined && app.pathIndex.get(j.filePath) === key);
      app.lastCarryWhileRunning = running;
      runWithOwner(null, () => {
        app.actions.moveTab(tabId, paneIndex);
      });
      flush();
      if (key !== undefined) {
        // The pane histories are monotonic: the moved document joins the
        // target pane's history, and the source keeps it (the source pane
        // may still show it: two tabs of one file with different texts can
        // be in one pane, and the one that stays comes to the screen).
        app.paneDocs[1 - paneIndex]!.add(key);
      }
      // Both panes' buffers came from tab caches now: the typed-text
      // expectation no longer holds for either.
      app.lastTyped[paneIndex] = null;
      app.lastTyped[1 - paneIndex] = null;
      // A move is a pointer gesture ON THE TAB, never a keyboard command:
      // the gesture's pointerdown focuses the focusable tab element
      // (tab-bar.tsx:121-126, div role="button" tabIndex={0} carrying the
      // drag handlers) and moveTab's closeTab (tab-actions.ts:379) REMOVES
      // that focused element, so DOM focus drops to the page — never into
      // an editor (the Move-to-Other-Pane menu gesture likewise returns
      // focus to the removed trigger, not to an editor). After a move NO
      // editor holds DOM focus until a pointerFocus puts it back.
      app.domFocus = -1;
      return;
    }
    if (a.kind === "switchTab") {
      const pane = app.paneManager.activePane();
      const tabs = pane.tabs.tabs();
      if (tabs.length < 2) return;
      const activeId = pane.tabs.activeTabId();
      const other = tabs.find((t) => t.id !== activeId);
      if (!other) return;
      runWithOwner(null, () => {
        app.actions.activateTab(pane, other.id);
      });
      flush();
      // The buffer now comes from the target tab's cache: the typed-text
      // expectation no longer holds for this pane.
      app.lastTyped[app.paneManager.activePaneIndex()] = null;
      return;
    }
  },
  observe: (app) => {
    flush();
    return {
      pendingJobs: app.jobs.length,
      pendingTimers: app.clock?.pendingTimers().length ?? 0,
      activePaneIndex: app.paneManager.activePaneIndex(),
      activePaneTabs: app.paneManager.activePane().tabs.tabs().length,
      domFocus: app.domFocus,
      panes: app.paneManager.panes().map((p) => ({
        html: p.html(),
        editorContent: p.editorContent(),
        shownPath: p.selectedFile()?.path ?? null,
      })),
    };
  },
  close: (app) => {
    app.dispose();
  },
});

export default test<Act, Counters>({
  id: "conversion-generation: stale results dropped, newest published per pane, no cross-pane landing",
  description:
    "edit conversions vs rename/move/tab-switch vs out-of-order completions; only the newest generation of the shown document publishes, in its own pane",
  maxSteps: MAX_STEPS,
  hosts: { app: conversionGeneration },
  state: (): Counters => ({
    edits0: 0,
    edits1: 0,
    completedOldest: 0,
    completedNewest: 0,
    renames: 0,
    moves: 0,
    switches: 0,
    carryWhileRunning: 0,
    staleCompletions: 0,
    outOfOrder: 0,
    backgroundPublishes: 0,
  }),
  choices: (w: World<Counters>): Choice<Act>[] => {
    // The deterministic prefix first: every run walks the full chain, so
    // the reachability assertions at the final step hold without luck.
    // w.step is 1-based per step (0 at boot): step k walks PREFIX[k - 1].
    if (w.step >= 1 && w.step <= PREFIX_STEPS) {
      return [choice<Act>(PREFIX[w.step - 1]!)];
    }
    const s = w.snapshots.app as Snap;
    const c = w.state;
    const out: Choice<Act>[] = [];
    // Focus. `pointerFocus` (a pane mousedown) keeps the active pane and DOM
    // focus together; `shortcutFocus` (Ctrl+1/2) moves ONLY the active pane,
    // leaving DOM focus behind — the desynchronisation MRK-102 needs. Both
    // panes are offered so the search can move DOM focus and desynchronise it.
    for (const pane of [0, 1] as const) {
      const shown = s.panes[pane]?.shownPath;
      if (shown === null || shown === undefined) continue;
      out.push(choice<Act>({ kind: "pointerFocus", pane }, 1));
      out.push(choice<Act>({ kind: "shortcutFocus", pane }, 2));
    }
    // Typing into the DOM-focused editor. Offered often so a shortcutFocus-
    // then-edit pair (MRK-102) is drawn and so conversion jobs start. NOT
    // offered while no editor holds DOM focus (after a tab move the gesture
    // removed the focused tab element): a pointerFocus must put focus back
    // first — the app has no other way to type into a pane.
    if (s.domFocus >= 0) out.push(choice<Act>({ kind: "edit" }, 3));
    // The clock: fire the 300 ms debounce (300) or flush the tab-session
    // persist timer too (700). Always offered — it is how jobs start.
    out.push(
      choice<Act>({ kind: "advance", ms: 300 }, s.pendingJobs > 0 || s.pendingTimers > 0 ? 3 : 1),
    );
    out.push(choice<Act>({ kind: "advance", ms: 700 }, s.pendingTimers > 0 ? 2 : 1));
    if (s.pendingJobs > 0) {
      out.push(choice<Act>({ kind: "complete", which: "oldest" }, 3));
      out.push(choice<Act>({ kind: "complete", which: "newest" }, s.pendingJobs >= 2 ? 3 : 1));
    }
    const active = s.panes[s.activePaneIndex];
    if (active && active.shownPath) {
      out.push(choice<Act>({ kind: "rename" }, c.renames === 0 || c.carryWhileRunning === 0 ? 3 : 1));
      out.push(choice<Act>({ kind: "move" }, c.moves === 0 || c.carryWhileRunning === 0 ? 3 : 1));
    }
    if (s.activePaneTabs >= 2) {
      out.push(choice<Act>({ kind: "switchTab" }, c.switches === 0 ? 3 : 1));
    }
    return out;
  },
  act: (w: World<Counters>, a: Act) => {
    const c = w.state;
    if (a.kind === "edit") {
      // `edit` types into the DOM-focused editor; count the pane it targets.
      // The host's edit does not move DOM focus, so this reads the target.
      // (edit is only offered when an editor holds focus — see choices.)
      if (w.apps.app.domFocus === 0) c.edits0 += 1;
      else if (w.apps.app.domFocus === 1) c.edits1 += 1;
    } else if (a.kind === "complete") {
      if (a.which === "oldest") c.completedOldest += 1;
      else {
        c.completedNewest += 1;
        if ((w.snapshots.app as Snap).pendingJobs >= 2) c.outOfOrder += 1;
      }
    } else if (a.kind === "rename") {
      c.renames += 1;
    } else if (a.kind === "move") {
      c.moves += 1;
    } else if (a.kind === "switchTab") {
      c.switches += 1;
    }
    w.hosts.app.send(a);
  },
  reply: (w: World<Counters>, sent) => {
    const app = w.apps.app;
    if (sent.action.kind === "rename" || sent.action.kind === "move") {
      if (app.lastCarryWhileRunning) w.state.carryWhileRunning += 1;
    }
    if (sent.action.kind === "complete") {
      if (app.lastStaleCompletion) w.state.staleCompletions += 1;
      if (app.lastBackgroundPublish) w.state.backgroundPublishes += 1;
    }
  },
  check: (w: World<Counters>) => {
    const app = w.apps.app;
    const s = w.snapshots.app as Snap;
    // no-cross-pane: every pane's html carries the identity of a document
    // that pane has shown — never another pane's document.
    for (let i = 0; i < s.panes.length; i++) {
      const identity = identityOf(s.panes[i]!.html);
      if (identity !== null) {
        const key = app.pathIndex.get(identity);
        assert(
          key !== undefined && app.paneDocs[i]!.has(key),
          "no-cross-pane",
          `pane ${i} shows a conversion of ${identity} (doc ${key ?? "?"}), which pane ${i} never showed`,
        );
      }
    }
    // newest-published at quiet: no pending conversion, no pending debounce.
    if (s.pendingJobs === 0 && s.pendingTimers === 0) {
      for (let i = 0; i < s.panes.length; i++) {
        const shownPath = s.panes[i]!.shownPath;
        if (!shownPath) continue;
        const key = app.pathIndex.get(shownPath);
        const doc = key ? app.docs.get(key) : undefined;
        if (!doc) continue;
        const html = s.panes[i]!.html;
        const parsed = parseRendered(html);
        // The preview never contradicts the editor: it is the conversion of
        // the text this pane's buffer holds for the shown document (the
        // Split-5 contract). Conversions only ever write html/frontmatter,
        // never the buffer, so the buffer is an independent oracle here.
        assert(
          parsed !== null && parsed.content === s.panes[i]!.editorContent,
          "preview-matches-editor",
          `pane ${i} preview ${JSON.stringify(html)} does not render its editor buffer ${JSON.stringify(s.panes[i]!.editorContent)}`,
        );
        // Its identity is one of the names this document has held (never
        // another document's — that is the no-cross-pane check above).
        assert(
          parsed !== null && doc.pathHistory.includes(parsed.identity),
          "newest-published-identity",
          `pane ${i} shows identity ${parsed?.identity ?? "(none)"}, not a name of doc ${key}`,
        );
        // The text typed in this pane (and not disturbed since) is what the
        // preview carries: the newest edit published under a name of the
        // document — a carry rename republishes under the new name
        // (carryEdit reschedules), so at quiet the typed text is on screen.
        const typed = app.lastTyped[i];
        if (typed && typed.key === key) {
          assert(
            parsed !== null && parsed.content === typed.content,
            "newest-published",
            `pane ${i} preview is not the conversion of the newest text of doc ${key}: ${JSON.stringify(html)}`,
          );
        }
      }
    }
    // Reachability: once at the final step, the search must have exercised
    // every mechanism this test exists for.
    if (w.step >= MAX_STEPS) {
      const c = w.state;
      assert(c.edits0 >= 1 && c.edits1 >= 1, "reach-edit-both-panes", `edits0=${c.edits0} edits1=${c.edits1}`);
      assert(c.completedOldest >= 1, "reach-complete-oldest", `completedOldest=${c.completedOldest}`);
      assert(c.completedNewest >= 1, "reach-complete-newest", `completedNewest=${c.completedNewest}`);
      assert(c.carryWhileRunning >= 1, "reach-carry-while-running", `carryWhileRunning=${c.carryWhileRunning}`);
      assert(c.staleCompletions >= 1, "reach-stale-completion", `staleCompletions=${c.staleCompletions}`);
      assert(c.outOfOrder >= 1, "reach-out-of-order", `outOfOrder=${c.outOfOrder}`);
      assert(c.renames >= 1, "reach-rename", `renames=${c.renames}`);
      assert(c.moves >= 1, "reach-move", `moves=${c.moves}`);
      assert(c.switches >= 1, "reach-switch-tab", `switches=${c.switches}`);
      // The oracle's schedule tracking is complete: every completion was
      // tagged with the schedule record that started it, so the per-tab
      // staleness check (F2) had no blind spot in this run.
      assert(
        app.untaggedCompletions === 0,
        "reach-schedule-tagging",
        `${app.untaggedCompletions} completion(s) had no schedule record`,
      );
    }
  },
});