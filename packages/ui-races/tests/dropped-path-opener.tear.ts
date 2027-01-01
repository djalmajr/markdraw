// Model test for the dropped-path opener queue of the REAL
// createDroppedPathOpener (apps/desktop/src/lib/dnd.ts): drops are
// serialized — a second drop landing while the first is still probing/opening
// waits behind it, so two opens cannot interleave root state; every drop ends
// in exactly one outcome (root added, file loaded, or one failure toast); a
// rejection or throw in one drop toasts and never breaks the queue. It drives
// the real function through the optional readTree/toastOpenFailed deps (the
// injection seam in dnd.ts; the production defaults are the module's own
// functions) whose promises stay pending until the search settles them — so
// probe/addRoot/openFile outcomes land in any order the search picks.
//
// Test id: dropped-path-opener: opens run in drop order one at a time, every
// drop ends in exactly one outcome, a failure never stalls the queue
//
// Invariants (named asserts, asserted in check after every settled step):
// 1. one-open-at-a-time / starts-in-drop-order — opens start in drop order
//    and never overlap: at most one open in flight (started and not settled),
//    and the starts are ordered by drop id.
// 2. exactly-one-outcome / outcome-matches-kind / outcome-call-evidence /
//    unsupported-never-opens / toast-count-matches — every drop whose open
//    has settled ended in exactly one outcome (root added, file loaded, or
//    one failure toast — never zero, never two), of the kind its path allows,
//    with the calls that outcome implies; an unsupported drop never reaches
//    addRoot/openFile; the toast log holds exactly the failed drops.
// 3. queue-never-stalls — a drop that has not started implies an earlier open
//    is still in flight: after the microtask drain a queued drop always
//    starts once its predecessors finish, and a failed drop (toast) never
//    leaves the queue stalled (the catch in open + the error-swallowing queue
//    tail of createDroppedPathOpener).
// 4. reach-rooted / reach-file-loaded / reach-toasted / reach-queued-behind /
//    reach-opened-after-failure — the run must have exercised each scenario
//    at least once by the last step, so a run cannot pass vacuously. Steps
//    1-19 are a scripted chain (one canonical pass through every scenario,
//    including both throw paths); from there the search is free: any drop
//    kind, any pending step settled in any order (dir/file probe, addRoot
//    true/false/throw, load ok/throw).
//
// Host model: one fake per seam. readTree/addRoot/openFile return a
// deferred whose promise stays pending until a settle action resolves or
// rejects it (FIFO — with the queue intact at most one step is pending; with
// the queue removed several are, which is what one-open-at-a-time catches).
// Attribution is by path: every drop's path is unique per drop
// (at-/docs-/pics-<id>/), so a readTree call names its drop, an
// addRoot call names it (the path itself for a folder, the unique parent dir
// for the others) and an openFile entry names it (file-<id>.md). Outcome
// recording happens where production observes it: "root"/"file" when the
// search settles the addRoot/load step successfully (the real code's only
// success signal is that promise resolving), "toast" only through the real
// code's toastOpenFailed call. The host's settle() drains microtasks after
// every act (same as chat-steering-queue.tear.ts): the queue's promise
// continuations advance only through microtasks, so by check time every act's
// chain has run as far as the next pending step.
//
// Module-load note: dnd.ts statically imports the Tauri-bound toast module
// (@markdraw/ui toast.tsx — a .tsx whose JSX plain Bun cannot compile
// without a Solid JSX setup) and the webviewWindow module; the toast module
// is stubbed before the import, the pattern apps/desktop/src/lib/dnd.test.ts
// already uses. The stub never fires: this test injects its own
// toastOpenFailed through the deps seam, so the real toast path is unreachable
// from the test — everything under test (the queue, the branch logic, the
// catch) is the real createDroppedPathOpener.
import { mock } from "bun:test";
import { assert, choice, host, test, type Choice, type World } from "@anomaly/tear/mbt";
import type { AppState } from "@markdraw/ui/composables/create-app-state.ts";

mock.module("@markdraw/ui/components/ui/toast.tsx", () => ({
  showToast: () => {},
}));
const { createDroppedPathOpener } = await import("../../../apps/desktop/src/lib/dnd.ts");

type DropKind = "folder" | "file" | "unsupported";

type Act =
  | { op: "drop"; kind: DropKind }
  /** The pending readTree probe resolves: the path is a directory. */
  | { op: "settleDir" }
  /** The pending readTree probe rejects: not a directory, the file branch. */
  | { op: "settleAsFile" }
  /** The pending addRoot resolves true / the pending openFile done. */
  | { op: "settleOk" }
  /** The pending addRoot resolves false (the folder was refused). */
  | { op: "settleDenied" }
  /** The pending addRoot/openFile rejects (an unexpected throw). */
  | { op: "settleThrow" };

/** Unique per drop, so every fake call attributes to exactly one drop. */
function pathOf(kind: DropKind, id: number): string {
  if (kind === "folder") return `/ws/at-${id}/folder-${id}`;
  if (kind === "file") return `/ws/docs-${id}/file-${id}.md`;
  return `/ws/pics-${id}/pic-${id}.png`;
}

/** The parent dir of a drop — unique per drop of every kind, so an open of the
 *  parent of a path that must not open is seen, and names its drop. */
function parentOf(path: string): string {
  return path.slice(0, path.lastIndexOf("/"));
}

interface DropRec {
  id: number;
  kind: DropKind;
  path: string;
  parent: string;
  /** The open started: readTree was called for this drop. */
  started: boolean;
  /** Order of the starts (the readTree call counter). */
  startSeq: number;
  /** The opener's promise for this drop settled. */
  openSettled: boolean;
  /** How the readTree probe settled — production decides the branch by the
   *  probe, not by the path's name: a "file" drop whose probe resolves is a
   *  root open, a "folder" drop whose probe rejects is the file branch (and
   *  its name is unsupported, so it toasts). Null while the probe is pending
   *  or never ran. */
  probe: "dir" | "file" | null;
  outcomes: string[];
  addRootCalls: number;
  loadCalls: number;
  recentFiles: number;
}

interface PendingStep {
  kind: "readTree" | "addRoot" | "openFile";
  rec: DropRec;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}

interface Counters {
  rooted: number;
  fileLoaded: number;
  toasted: number;
  /** A drop landed while another open was still in flight (queued behind). */
  droppedWhileInFlight: number;
  /** An open started while an earlier drop already ended in a toast. */
  openedAfterToast: number;
}

interface DndApp {
  opener: (path: string) => Promise<void>;
  recs: DropRec[];
  pending: PendingStep[];
  startCounter: number;
  toasts: string[];
  counters: Counters;
}

interface DropSnap {
  id: number;
  kind: DropKind;
  path: string;
  started: boolean;
  startSeq: number;
  openSettled: boolean;
  probe: "dir" | "file" | null;
  outcomes: string[];
  addRootCalls: number;
  loadCalls: number;
  recentFiles: number;
}

interface Snap {
  drops: DropSnap[];
  pending: { kind: PendingStep["kind"]; dropId: number }[];
  inFlight: number;
  toasts: string[];
  counters: Counters;
}

function recByPath(app: DndApp, path: string): DropRec {
  const rec = app.recs.find((r) => r.path === path);
  if (rec === undefined) throw new Error(`no drop for path ${path}`);
  return rec;
}

function recByAddRootTarget(app: DndApp, target: string): DropRec {
  const rec = app.recs.find((r) => r.path === target || r.parent === target);
  if (rec === undefined) throw new Error(`no drop for addRoot target ${target}`);
  return rec;
}

function recByEntryName(app: DndApp, name: string): DropRec {
  const rec = app.recs.find((r) => r.kind === "file" && r.path.endsWith(`/${name}`));
  if (rec === undefined) throw new Error(`no drop for entry ${name}`);
  return rec;
}

function deferred(app: DndApp, kind: PendingStep["kind"], rec: DropRec): Promise<any> {
  return new Promise((resolve, reject) => {
    app.pending.push({ kind, rec, resolve, reject });
  });
}

/** Apply one settle to the oldest pending step (FIFO). With the queue intact
 *  at most one step is pending; the choices never offer a settle with nothing
 *  pending, so the no-op branch is defensive only. */
function settleStep(app: DndApp, apply: (step: PendingStep) => void): void {
  const step = app.pending.shift();
  if (step === undefined) return;
  apply(step);
}

const dndHost = host<DndApp, Act, null, Snap>({
  open: (): DndApp => {
    const app: DndApp = {
      opener: () => Promise.resolve(),
      recs: [],
      pending: [],
      startCounter: 0,
      toasts: [],
      counters: { rooted: 0, fileLoaded: 0, toasted: 0, droppedWhileInFlight: 0, openedAfterToast: 0 },
    };
    // The state fake mirrors what open() reads: showHiddenEntries for the
    // probe, showAllFiles (off, so the picture is refused) and
    // rootName/pushRecentFile on the file branch.
    const state = {
      showAllFiles: () => false,
      showHiddenEntries: () => false,
      rootName: () => "root",
      pushRecentFile: (args: { entry: { name: string }; rootPath: string }) => {
        recByEntryName(app, args.entry.name).recentFiles += 1;
      },
    };
    const tellNotOpened = (droppedPath: string): void => {
      app.toasts.push(droppedPath);
      recByPath(app, droppedPath).outcomes.push("toast");
      app.counters.toasted += 1;
    };
    app.opener = createDroppedPathOpener({
      // The workspace code tells a folder that does not open, unless it is asked
      // not to (`tell: false`, for the folder of a dropped file): see `dnd.ts`.
      addRoot: async (target, opts) => {
        const rec = recByAddRootTarget(app, target);
        rec.addRootCalls += 1;
        const opened = await deferred(app, "addRoot", rec);
        if (!opened && opts?.tell !== false) tellNotOpened(rec.path);
        return opened;
      },
      openFile: (entry) => {
        const rec = recByEntryName(app, entry.name);
        rec.loadCalls += 1;
        return deferred(app, "openFile", rec);
      },
      state: state as unknown as AppState,
      readTree: (path) => {
        const rec = recByPath(app, path);
        rec.started = true;
        rec.startSeq = app.startCounter++;
        if (app.recs.some((r) => r.id < rec.id && r.outcomes.includes("toast"))) {
          app.counters.openedAfterToast += 1;
        }
        return deferred(app, "readTree", rec);
      },
      toastOpenFailed: tellNotOpened,
    });
    return app;
  },
  act: (app: DndApp, a: Act): null => {
    switch (a.op) {
      case "drop": {
        const id = app.recs.length;
        const rec: DropRec = {
          id,
          kind: a.kind,
          path: pathOf(a.kind, id),
          parent: parentOf(pathOf(a.kind, id)),
          started: false,
          startSeq: -1,
          openSettled: false,
          probe: null,
          outcomes: [],
          addRootCalls: 0,
          loadCalls: 0,
          recentFiles: 0,
        };
        app.recs.push(rec);
        if (app.recs.some((r) => r.started && !r.openSettled)) {
          app.counters.droppedWhileInFlight += 1;
        }
        // The opener's promise settles when the drop's open finishes (or
        // fails); track it fire-and-forget, like chat-steering's senders.
        const promise = app.opener(rec.path);
        void promise.then(
          () => {
            rec.openSettled = true;
          },
          () => {
            rec.openSettled = true;
          },
        );
        return null;
      }
      case "settleDir":
        settleStep(app, (step) => {
          if (step.kind === "readTree") step.rec.probe = "dir";
          step.resolve([]);
        });
        return null;
      case "settleAsFile":
        settleStep(app, (step) => {
          if (step.kind === "readTree") step.rec.probe = "file";
          step.reject(new Error("not a directory"));
        });
        return null;
      case "settleOk":
        settleStep(app, (step) => {
          step.resolve(step.kind === "addRoot" ? true : undefined);
          // The real code's success signals: a probe that resolved (the
          // directory branch returns right after addRoot), a file whose
          // openFile resolved. (A file-branch addRoot true only opens
          // the path to the pending openFile.)
          if (step.kind === "addRoot" && step.rec.probe === "dir") {
            step.rec.outcomes.push("root");
            app.counters.rooted += 1;
          }
          if (step.kind === "openFile") {
            step.rec.outcomes.push("file");
            app.counters.fileLoaded += 1;
          }
        });
        return null;
      case "settleDenied":
        // resolve(false): the real code toasts through the seam — the outcome
        // is recorded there, not here.
        settleStep(app, (step) => step.resolve(false));
        return null;
      case "settleThrow":
        settleStep(app, (step) => step.reject(new Error("injected failure")));
        return null;
    }
  },
  observe: (app: DndApp): Snap => ({
    drops: app.recs.map((r) => ({
      id: r.id,
      kind: r.kind,
      path: r.path,
      started: r.started,
      startSeq: r.startSeq,
      openSettled: r.openSettled,
      probe: r.probe,
      outcomes: [...r.outcomes],
      addRootCalls: r.addRootCalls,
      loadCalls: r.loadCalls,
      recentFiles: r.recentFiles,
    })),
    pending: app.pending.map((s) => ({ kind: s.kind, dropId: s.rec.id })),
    inFlight: app.recs.filter((r) => r.started && !r.openSettled).length,
    toasts: [...app.toasts],
    counters: { ...app.counters },
  }),
  /** Drain the microtask queue so the queue's promise continuations (and the
   *  openSettled trackers) run as far as the next pending step — same reason
   *  as chat-steering-queue.tear.ts: the browser drains microtasks between
   *  event-handler tasks, so the next act sees the settled chain. */
  settle: async (): Promise<void> => {
    for (let i = 0; i < 64; i++) await Promise.resolve();
  },
  close: async (app: DndApp): Promise<void> => {
    // A trial may end with steps pending; resolve whatever is open so nothing
    // is left waiting. No assertions here.
    for (const step of app.pending.splice(0)) step.resolve(undefined);
    for (let i = 0; i < 64; i++) await Promise.resolve();
  },
});

const MAX_STEPS = 26;

/** The scripted chain for steps 1-19: one canonical pass through every
 *  scenario the reachability assertions require — three drops land back to
 *  back (the queue serializes them), the folder opens as a root, the file
 *  loads through its parent root, the unsupported path toasts, a drop lands
 *  AFTER the failure and still opens (the queue survived it), then a
 *  an openFile throw toasts and a later drop still opens, and an addRoot
 *  throw toasts too (the catch in open covers both). One choice per step:
 *  tear must take it, so every run exercises each scenario and the
 *  reachability asserts cannot fire on an unlucky search. With the queue
 *  removed (the planted defect) step 2's drop overlaps step 1's open and
 *  one-open-at-a-time fires on every run; with the catch removed (the second
 *  plant) step 16's throw leaves the drop with zero outcomes and
 *  exactly-one-outcome fires on every run. */
const PREFIX_STEPS: Act[] = [
  { op: "drop", kind: "folder" }, // 1: open 0 probes (readTree pending)
  { op: "drop", kind: "file" }, // 2: queued behind open 0
  { op: "drop", kind: "unsupported" }, // 3: queued behind open 0
  { op: "settleDir" }, // 4: probe 0 → directory; addRoot pending
  { op: "settleOk" }, // 5: addRoot 0 → rooted; open 1 starts probing
  { op: "settleAsFile" }, // 6: probe 1 → file branch; addRoot(parent) pending
  { op: "settleOk" }, // 7: addRoot parent → pushRecentFile, load pending
  { op: "settleOk" }, // 8: loaded; open 2 starts probing
  { op: "settleAsFile" }, // 9: unsupported → toast; open 2 done
  { op: "drop", kind: "folder" }, // 10: starts after the failed drop
  { op: "settleDir" }, // 11: probe → directory
  { op: "settleOk" }, // 12: rooted
  { op: "drop", kind: "file" }, // 13: open 4 probes
  { op: "settleAsFile" }, // 14: probe 4 → file branch; addRoot(parent) pending
  { op: "settleOk" }, // 15: addRoot parent → openFile pending
  { op: "settleThrow" }, // 16: load throws → catch toasts; open 4 done
  { op: "drop", kind: "folder" }, // 17: starts after the thrown load
  { op: "settleDir" }, // 18: probe 5 → directory; addRoot pending
  { op: "settleThrow" }, // 19: addRoot throws → catch toasts; open 5 done
];

export default test<Act>({
  id: "dropped-path-opener: opens run in drop order one at a time, every drop ends in exactly one outcome, a failure never stalls the queue",
  description:
    "drops of folders, supported files and unsupported paths vs the settle order of the pending readTree/addRoot/openFile steps: opens start in drop order and never overlap, every drop ends in exactly one outcome (root, file or one failure toast), and a rejected or thrown step toasts without stalling the drops behind it",
  maxSteps: MAX_STEPS,
  hosts: { dnd: dndHost },
  choices(w: World<undefined, { dnd: typeof dndHost }>): Choice<Act>[] {
    // Steps 1-19 are scripted (see PREFIX_STEPS); from there the search is
    // free: every drop kind, and the settle actions the current pending step
    // admits — so the interleavings after the chain are what the search
    // explores (a drop landing mid-probe, a denied addRoot, a thrown load).
    if (w.step >= 1 && w.step <= PREFIX_STEPS.length) {
      return [choice<Act>(PREFIX_STEPS[w.step - 1], 1)];
    }
    const snap = w.snapshots.dnd;
    const acts: Choice<Act>[] = [
      choice<Act>({ op: "drop", kind: "folder" }, 2),
      choice<Act>({ op: "drop", kind: "file" }, 2),
      choice<Act>({ op: "drop", kind: "unsupported" }, 1),
    ];
    const pending = snap.pending[0];
    if (pending !== undefined) {
      if (pending.kind === "readTree") {
        acts.push(choice<Act>({ op: "settleDir" }, 3));
        acts.push(choice<Act>({ op: "settleAsFile" }, 2));
      } else if (pending.kind === "addRoot") {
        acts.push(choice<Act>({ op: "settleOk" }, 3));
        acts.push(choice<Act>({ op: "settleDenied" }, 2));
        acts.push(choice<Act>({ op: "settleThrow" }, 1));
      } else {
        acts.push(choice<Act>({ op: "settleOk" }, 3));
        acts.push(choice<Act>({ op: "settleThrow" }, 1));
      }
    }
    return acts;
  },
  act(w: World<undefined, { dnd: typeof dndHost }>, a: Act): void {
    w.hosts.dnd.send(a);
  },
  check(w: World<undefined, { dnd: typeof dndHost }>): void {
    const s = w.snapshots.dnd;

    // 1. At most one open in flight (started and not settled): the queue
    // serializes the drops, so two opens can never interleave root state.
    assert(
      s.inFlight <= 1,
      "one-open-at-a-time",
      `${s.inFlight} opens are in flight at once — the queue let two drops interleave`,
    );

    // 1. Opens start in drop order.
    const byStart = s.drops.filter((d) => d.started).sort((a, b) => a.startSeq - b.startSeq);
    for (let i = 1; i < byStart.length; i++) {
      assert(
        byStart[i].id > byStart[i - 1].id,
        "starts-in-drop-order",
        `drop ${byStart[i].id} (${byStart[i].path}) started before drop ${byStart[i - 1].id} (${byStart[i - 1].path})`,
      );
    }

    for (const d of s.drops) {
      if (!d.started) {
        // 3. An unstarted drop means an earlier open is still in flight: once
        // the predecessors settle, the microtask drain in settle() starts it.
        // Nothing in flight and nothing started is a stalled queue — a failed
        // drop must never break the chain behind it.
        assert(
          s.drops.some((e) => e.id < d.id && e.started && !e.openSettled),
          "queue-never-stalls",
          `drop ${d.id} (${d.path}) never started and no earlier open is in flight — the queue stalled`,
        );
        continue;
      }
      if (!d.openSettled) continue;
      // 2. Exactly one outcome per settled open: never zero, never two.
      assert(
        d.outcomes.length === 1,
        "exactly-one-outcome",
        `drop ${d.id} (${d.kind} ${d.path}) ended with ${d.outcomes.length} outcomes: ${JSON.stringify(d.outcomes)}`,
      );
      if (d.outcomes.length !== 1) continue;
      const outcome = d.outcomes[0];
      // 2. The outcome is the kind the branch that ran allows. Production
      // decides the branch by the probe, not by the path's name: a probe that
      // resolved is a root open whatever the drop was labelled; a probe that
      // rejected runs the file branch, where only a supported name loads and
      // anything else toasts without opening.
      const allowed =
        d.probe === "dir"
          ? ["root", "toast"]
          : d.probe === "file"
            ? d.kind === "file"
              ? ["file", "toast"]
              : ["toast"]
            : [];
      assert(
        allowed.includes(outcome),
        "outcome-matches-kind",
        `a ${d.kind} drop (${d.path}) ended in "${outcome}"`,
      );
      // 2. The calls back the outcome.
      if (outcome === "root") {
        assert(
          d.addRootCalls >= 1 && d.loadCalls === 0,
          "outcome-call-evidence",
          `a "root" outcome for ${d.path} has addRoot=${d.addRootCalls} load=${d.loadCalls}`,
        );
      }
      if (outcome === "file") {
        assert(
          d.addRootCalls >= 1 && d.loadCalls >= 1 && d.recentFiles >= 1,
          "outcome-call-evidence",
          `a "file" outcome for ${d.path} has addRoot=${d.addRootCalls} load=${d.loadCalls} recent=${d.recentFiles}`,
        );
      }
      if (d.probe === "file" && d.kind !== "file") {
        assert(
          d.addRootCalls === 0 && d.loadCalls === 0,
          "unsupported-never-opens",
          `an unsupported name (${d.path}, probe rejected) reached addRoot=${d.addRootCalls} load=${d.loadCalls}`,
        );
      }
    }

    // 2. The toast log holds exactly the failed drops — one per failure, none
    // for a drop that opened.
    const toastOutcomes = s.drops.reduce(
      (n, d) => n + d.outcomes.filter((o) => o === "toast").length,
      0,
    );
    assert(
      s.toasts.length === toastOutcomes,
      "toast-count-matches",
      `${s.toasts.length} toasts for ${toastOutcomes} failed drops: ${JSON.stringify(s.toasts)}`,
    );

    if (w.step >= MAX_STEPS) {
      // 4. Reachability: the run must not pass vacuously.
      assert(s.counters.rooted >= 1, "reach-rooted", `no folder ever opened as a root (rooted=${s.counters.rooted})`);
      assert(
        s.counters.fileLoaded >= 1,
        "reach-file-loaded",
        `no supported file was ever loaded (fileLoaded=${s.counters.fileLoaded})`,
      );
      assert(
        s.counters.toasted >= 1,
        "reach-toasted",
        `no drop ever ended in a failure toast (toasted=${s.counters.toasted})`,
      );
      assert(
        s.counters.droppedWhileInFlight >= 1,
        "reach-queued-behind",
        `no drop ever landed while another open was in flight (droppedWhileInFlight=${s.counters.droppedWhileInFlight})`,
      );
      assert(
        s.counters.openedAfterToast >= 1,
        "reach-opened-after-failure",
        `no open ever started after a failed drop (openedAfterToast=${s.counters.openedAfterToast})`,
      );
    }
  },
});