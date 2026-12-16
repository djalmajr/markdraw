// Model test for the external-reload rule under watcher-event delay, written
// with Tear (`@anomaly/tear/mbt`, run with `tear test`). It drives the REAL
// OwnWrites and decideExternalReload (apps/desktop/src/lib/external-reload.ts)
// through a simulated file: an autosave that marks its own writes before the
// write (file-autosave.ts's echo wiring), a watcher that delivers events after
// a delay (the flush action ends the delay), and external writers. The
// property-test sibling (the branch table for every triple) lives beside the
// code at apps/desktop/src/lib/external-reload.property.test.ts.
//
// Test id: external-reload: echo never reconverts, overlap keeps local, early refresh waits
//
// Invariants (each named below, asserted in reply/check):
// 1. save-echo-stays-echo / echo-no-reconvert / echo-no-buffer-change: the
//    echo of the app's own save never reloads and never reconverts.
// 2. dirty-guard-discards-event / guard-keeps-buffer / guard-no-reconvert: an
//    event that names the document itself (a file hit) is discarded before
//    the decision while the buffer differs from saved (file-loader.ts:261) —
//    local edits are left alone.
// 3. external-dirty-keeps-local / keep-local-holds-buffer /
//    keep-local-no-reconvert: an external change while the buffer holds
//    unsaved edits resolves keep-local — the buffer is untouched. The
//    document's own event would be discarded by the dirty guard, so the
//    scenario runs through an event that names only an include path: such an
//    event skips the guard (file-loader.ts:259-261) and the rule still
//    decides the document.
// 4. next-autosave-writes-local: after such a keep-local, the next autosave
//    writes the local text over the external change.
// 5. racing-refresh-waits-for-digest: a refresh event that arrives before the
//    mark's digest settles waits for it (OwnWrites.mark stores the hash as a
//    promise; matches awaits it) and still confirms the echo.
// 6. external-clean-adopts-disk / external-matches-buffer-adopts (and the
//    …-equals-disk buffer assertions): an external change on a clean buffer
//    adopts the disk, and so does a disk that already equals the dirty
//    buffer (disk === current) — the reload branch of the rule.
// 7. Reachability (reach-echo / reach-overlap / reach-early-refresh /
//    reach-reload / reach-guard-discard): the search must have produced each
//    scenario at least once by the last step, so a run cannot pass vacuously.
//
// Why the save has no write/commit split: production's handleEditorSave
// awaits writeFile and then calls setSavedContent in the same synchronous
// continuation (folder.ts:499-503), and the watcher emits only after a
// 500 ms debounce (lib.rs:963) — no watcher event can be delivered between
// the write and the commit, so the model makes them one atomic step
// (saveWriteCommit). The mark stays a separate step: the autosave marks what
// it is about to write before awaiting the save (file-autosave.ts:43).
//
// Scope note: this models the external-reload decision, the own-write mark
// and the loader's dirty guard, not the loader's whole refresh pipeline (the
// re-read loop of file-loader.ts that revalidates a read against saves that
// landed during it).
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import {
  createOwnWrites,
  decideExternalReload,
  eventIsOnly,
  hashContent,
  type OwnWrites,
} from "../../../apps/desktop/src/lib/external-reload.ts";

const FILE = "/ws/doc.adoc";
/** An include file of the document. A watcher event that names only it is
 *  not a file hit (file-loader.ts:218-220), so the dirty guard skips it
 *  (:261) and the rule still decides the document. */
const INCLUDE = "/ws/inc.adoc";

type OutcomeKind = "echo" | "rerender" | "reload" | "keep-local" | "guard-discard";

interface RefreshOutcome {
  /** What queued the watcher event: the app's own save (delivered later by
   *  flush), the same save with no delivery delay (saveAndRefreshNow), an
   *  external writer, or a changed include file. */
  source: "save" | "save-race" | "external" | "include";
  /** The decision the real code made for the event. "echo" = the own-write
   *  check confirmed (eventIsOnly + OwnWrites.matches), which skips both the
   *  conversion and the adoption. "guard-discard" = the dirty guard dropped
   *  the event before any decision (file-loader.ts:261). */
  kind: OutcomeKind;
  /** The refresh started in the same tick as the mark, before the mark's
   *  digest could settle. */
  racing: boolean;
  /** Disk/saved/buffer at refresh time, before any adoption. */
  disk: string;
  saved: string;
  current: string;
  bufferBefore: string;
  bufferAfter: string;
  conversionsBefore: number;
  conversionsAfter: number;
}

interface Editor {
  disk: string;
  saved: string;
  current: string;
  /** The text the pending save captured at its mark, written AND committed
   *  by saveWriteCommit (null when no save is in flight). The write and the
   *  commit are one step: production commits saved in the writeFile
   *  continuation (folder.ts:499-503), so there is no state between them. */
  pendingWrite: string | null;
  /** Conversions of the document: every non-echo refresh renders again — the
   *  cost the own-write check exists to avoid. */
  conversions: number;
  /** The real OwnWrites instance (apps/desktop/src/lib/external-reload.ts). */
  ownWrites: OwnWrites;
  watcherQueue: { source: "save" | "external" | "include"; paths: string[] }[];
  outcomes: RefreshOutcome[];
  /** Reachability counters, in the snapshot. */
  echoes: number;
  overlaps: number;
  earlyRefreshes: number;
  reloads: number;
  guardDiscards: number;
}

interface EditorSnapshot {
  disk: string;
  saved: string;
  current: string;
  pendingWrite: string | null;
  conversions: number;
  echoes: number;
  overlaps: number;
  earlyRefreshes: number;
  reloads: number;
  guardDiscards: number;
  outcomes: RefreshOutcome[];
}

type Act =
  | { op: "type"; text: string }
  /** The full autosave with no interleaving: mark, write, commit, then the
   *  watcher event is queued for a later flush. */
  | { op: "save" }
  /** The same save, but the watcher event arrives with no delay: the refresh
   *  starts in the same tick, while the mark's digest is still pending. */
  | { op: "saveAndRefreshNow" }
  /** Save step 1 (file-autosave.ts:43): mark what the save will write. The
   *  mark's digest promise is pending; the write uses this captured text
   *  even if the buffer changes before the write lands. */
  | { op: "saveMark" }
  /** Save step 2 (folder.ts:499-503): the write and the commit are ONE atomic
   *  step — production awaits writeFile and calls setSavedContent in the same
   *  synchronous continuation, so no watcher delivery can land between them.
   *  The watcher event is queued for a later flush. */
  | { op: "saveWriteCommit" }
  /** An include file of the document changed: the watcher event names only
   *  the include path, so it is not a file hit and the dirty guard skips it
   *  (file-loader.ts:259-261) — the rule still decides the document. */
  | { op: "includeChange" }
  | { op: "external"; text: string }
  | { op: "flush" };

interface Reply {
  disk: string;
  saved: string;
  /** The text this action marked as an own write (null when the action did
   *  not mark: a clean buffer skips the mark, and the write-commit step does
   *  not mark). */
  markedText: string | null;
  /** The outcomes this action produced (flush: the delivered events;
   *  saveAndRefreshNow: the immediate refresh). */
  outcomes: RefreshOutcome[];
}

/** One watcher event, processed the way the app processes it. Mirrors
 *  file-loader.ts's handleWatcherChange exactly: the dirty guard first
 *  (:261 — a file-hit event returns while the buffer differs from saved,
 *  before refreshFromDisk at :263), then the decision
 *  (decideExternalReload, :480-485), keep-local returns immediately, and the
 *  own-write check runs only inside the rerender branch (eventIsOnly +
 *  OwnWrites.matches, over the real functions). */
async function refresh(
  app: Editor,
  event: { source: "save" | "save-race" | "external" | "include"; paths: string[] },
  racing: boolean,
): Promise<void> {
  const content = app.disk;
  const savedBefore = app.saved;
  const bufferBefore = app.current;
  const conversionsBefore = app.conversions;

  // The dirty guard (file-loader.ts:261): an event that names the document
  // itself (a file hit, :218) is discarded while the buffer differs from
  // saved — the invalidation mark stays and local edits are left alone. An
  // include-only event skips the guard (:259-260) and reaches the decision.
  const fileHit = event.paths.includes(FILE);
  if (fileHit && app.current !== app.saved) {
    app.outcomes.push({
      source: event.source,
      kind: "guard-discard",
      racing,
      disk: content,
      saved: savedBefore,
      current: bufferBefore,
      bufferBefore,
      bufferAfter: bufferBefore,
      conversionsBefore,
      conversionsAfter: conversionsBefore,
    });
    app.guardDiscards += 1;
    return;
  }

  // The decision (file-loader.ts:480-485); keep-local returns here without
  // any own-write check.
  const decision = decideExternalReload({
    disk: content,
    saved: savedBefore,
    current: bufferBefore,
  });

  let kind: OutcomeKind;
  if (decision === "keep-local") {
    // The buffer wins; nothing happens (the next autosave writes it over the
    // external change).
    kind = "keep-local";
  } else if (decision === "rerender") {
    // The own-write check (file-loader.ts:486-509): an event that names
    // nothing but the file and whose disk text is what the app itself wrote
    // skips the conversion entirely. OwnWrites.mark stored the hash as a
    // promise, so a refresh that starts before the digest settles waits for
    // it instead of missing the mark.
    if (
      eventIsOnly(FILE, event.paths) &&
      (await app.ownWrites.matches(FILE, await hashContent(content)))
    ) {
      kind = "echo";
    } else {
      kind = "rerender";
      // Unconfirmed: the buffer is kept; the preview converts again from it.
      app.conversions += 1;
    }
  } else {
    kind = "reload";
    // The disk text is adopted over the buffer (clears the dirty mark).
    app.current = content;
    app.saved = content;
    app.conversions += 1;
  }

  app.outcomes.push({
    source: event.source,
    kind,
    racing,
    disk: content,
    saved: savedBefore,
    current: bufferBefore,
    bufferBefore,
    bufferAfter: app.current,
    conversionsBefore,
    conversionsAfter: app.conversions,
  });
  if (kind === "echo") app.echoes += 1;
  if (kind === "keep-local") app.overlaps += 1;
  if (kind === "reload") app.reloads += 1;
  if (racing) app.earlyRefreshes += 1;
}

const editorHost = host<Editor, Act, Reply, EditorSnapshot>({
  open: () => ({
    disk: "",
    saved: "",
    current: "",
    pendingWrite: null,
    conversions: 0,
    ownWrites: createOwnWrites(),
    watcherQueue: [],
    outcomes: [],
    echoes: 0,
    overlaps: 0,
    earlyRefreshes: 0,
    reloads: 0,
    guardDiscards: 0,
  }),
  async act(app, action) {
    switch (action.op) {
      case "type":
        // The user types: the buffer gains text; the file on disk does not.
        app.current += action.text;
        break;
      case "save": {
        // The autosave skips a clean buffer (file-autosave.ts) and runs mark,
        // write and commit with no interleaving: the mark's digest promise is
        // pending, the write lands, saved catches up, and the watcher event
        // is delivered later (the flush action ends the delay).
        if (app.current !== app.saved) {
          app.ownWrites.mark(FILE, app.current);
          app.disk = app.current;
          app.saved = app.current;
          app.watcherQueue.push({ source: "save", paths: [FILE] });
          return {
            disk: app.disk,
            saved: app.saved,
            markedText: app.current,
            outcomes: [],
          };
        }
        break;
      }
      case "saveAndRefreshNow": {
        // The same save, but the watcher event arrives with no delay: the
        // refresh starts in this same tick, while the mark's digest is still
        // pending. This is the race OwnWrites.mark's promise exists for.
        if (app.current !== app.saved) {
          app.ownWrites.mark(FILE, app.current);
          app.disk = app.current;
          app.saved = app.current;
          const from = app.outcomes.length;
          await refresh(app, { source: "save-race", paths: [FILE] }, true);
          return {
            disk: app.disk,
            saved: app.saved,
            markedText: app.current,
            outcomes: app.outcomes.slice(from),
          };
        }
        break;
      }
      case "saveMark": {
        // Save step 1: the autosave marks what it is about to write BEFORE
        // the write (file-autosave.ts:43) — the mark's digest promise is
        // pending right now. A clean buffer is skipped. The write uses this
        // captured text even if the buffer changes before the write lands.
        if (app.current !== app.saved) {
          app.pendingWrite = app.current;
          app.ownWrites.mark(FILE, app.current);
          return {
            disk: app.disk,
            saved: app.saved,
            markedText: app.current,
            outcomes: [],
          };
        }
        break;
      }
      case "saveWriteCommit": {
        // Save step 2 (folder.ts:499-503): the write lands on disk AND saved
        // catches up with it in the same step — production's setSavedContent
        // runs in the writeFile continuation, so no watcher event can be
        // delivered between the two. The watcher fires for the write and the
        // event is delivered later (the flush action ends the delay).
        if (app.pendingWrite !== null) {
          app.disk = app.pendingWrite;
          app.saved = app.pendingWrite;
          app.pendingWrite = null;
          app.watcherQueue.push({ source: "save", paths: [FILE] });
          return {
            disk: app.disk,
            saved: app.saved,
            markedText: null,
            outcomes: [],
          };
        }
        break;
      }
      case "includeChange":
        // An include file of the document changed. The watcher event names
        // only the include path: markDiskChanges refreshes the tab for it
        // (includeHit, file-loader.ts:219-220), but it is not a file hit
        // (:218), so the dirty guard skips it (:261) and the rule still
        // decides the document.
        app.watcherQueue.push({ source: "include", paths: [INCLUDE] });
        break;
      case "external":
        // Another program writes the file; the watcher fires for it. The
        // alphabet includes texts equal to the typed ones and to the current
        // buffer, so an external write can restore exactly what the buffer
        // (or a prior mark) holds.
        app.disk = action.text;
        app.watcherQueue.push({ source: "external", paths: [FILE] });
        break;
      case "flush": {
        // The watcher's delay ends: deliver every queued event now, in order.
        const from = app.outcomes.length;
        for (const event of app.watcherQueue.splice(0)) {
          await refresh(app, event, false);
        }
        return {
          disk: app.disk,
          saved: app.saved,
          markedText: null,
          outcomes: app.outcomes.slice(from),
        };
      }
    }
    return { disk: app.disk, saved: app.saved, markedText: null, outcomes: [] };
  },
  observe: (app): EditorSnapshot => ({
    disk: app.disk,
    saved: app.saved,
    current: app.current,
    pendingWrite: app.pendingWrite,
    conversions: app.conversions,
    echoes: app.echoes,
    overlaps: app.overlaps,
    earlyRefreshes: app.earlyRefreshes,
    reloads: app.reloads,
    guardDiscards: app.guardDiscards,
    outcomes: [...app.outcomes],
  }),
});

const MAX_STEPS = 24;

/** The scripted chain for steps 1-18: one canonical pass through every
 *  scenario the reachability and reload assertions require — type, the racing
 *  save's echo (echo + early refresh), type again, an external write over the
 *  dirty buffer (the document's own event is discarded by the dirty guard;
 *  the include event that follows resolves it keep-local), the save that must
 *  write the local text over the change, an external write over the clean
 *  buffer (the queued save event meets the changed disk and adopts it; the
 *  external event reconverts), then a type, an external write of exactly the
 *  dirty buffer text (the document's event is discarded; the include event
 *  adopts disk === current — the reload branch for disk === current), an
 *  external write over the clean buffer (the reload branch for a clean
 *  buffer), and a final type that leaves the buffer dirty, so the free phase
 *  can start straight into a save. One choice per step: tear must take it, so
 *  every run exercises each scenario under test and the reachability asserts
 *  cannot fire on an unlucky search. */
const PREFIX_STEPS: Act[] = [
  { op: "type", text: "t1" },
  { op: "saveAndRefreshNow" },
  { op: "type", text: "t2" },
  { op: "external", text: "EXT1" },
  { op: "flush" },
  { op: "includeChange" },
  { op: "flush" },
  { op: "save" },
  { op: "external", text: "EXT2" },
  { op: "flush" },
  { op: "type", text: "t1" },
  { op: "external", text: "EXT2t1" },
  { op: "flush" },
  { op: "includeChange" },
  { op: "flush" },
  { op: "external", text: "EXT1" },
  { op: "flush" },
  { op: "type", text: "t2" },
];

interface State {
  /** The local text the next autosave must write over the external change:
   *  set when a keep-local outcome is seen, consumed when the next save
   *  captures (marks) it — the write lands exactly what the mark captured —
   *  invalidated when the buffer changes under it (type) or adopts the disk
   *  (reload). */
  expectLocalOverwrite: string | null;
  /** The last text the app itself marked as an own write. A reload adoption
   *  changes `saved` without marking, so a stale save event after one is not
   *  the echo of a marked write — the app verifies the disk, never the
   *  event's origin. */
  lastMarkedText: string | null;
}

export default test<Act, State, { editor: typeof editorHost }>({
  id: "external-reload: echo never reconverts, overlap keeps local, early refresh waits",
  description:
    "The external-reload rule under watcher delay: the app's own save echoes without reload or reconversion, an event on a dirty buffer is discarded by the loader's dirty guard while the rule's keep-local and disk-equals-buffer reload branches still resolve through events that skip the guard, an external change over a clean buffer adopts the disk, and a refresh that arrives before the mark's digest settles waits for it.",
  maxSteps: MAX_STEPS,
  hosts: { editor: editorHost },
  state: () => ({ expectLocalOverwrite: null, lastMarkedText: null }),
  choices(w): Choice<Act>[] {
    // Steps 1-18 are scripted (see PREFIX_STEPS); from there the search is
    // free: every applicable action, moderate weights, so the interleavings
    // after the chain are what the search explores — a type landing between
    // mark and write, an external event discarded by the dirty guard, an
    // include event deciding a dirty document. The choices for the action of
    // step N see w.step === N. Actions the production code could not run (a
    // save on a clean buffer, a write-commit with no save in flight) are not
    // offered, so no step is wasted on them.
    if (w.step >= 1 && w.step <= PREFIX_STEPS.length) {
      return [choice<Act>(PREFIX_STEPS[w.step - 1], 1)];
    }
    const snap = w.snapshots.editor;
    const acts: Choice<Act>[] = [
      choice<Act>({ op: "type", text: "t1" }, 3),
      choice<Act>({ op: "type", text: "t2" }, 2),
      choice<Act>({ op: "flush" }, 5),
      choice<Act>({ op: "includeChange" }, 2),
    ];
    if (snap.current !== snap.saved) {
      // The autosave fires only on a dirty buffer (file-autosave.ts skips a
      // clean one); the split steps expose the mark/write-commit interleavings.
      acts.push(choice<Act>({ op: "save" }, 2));
      acts.push(choice<Act>({ op: "saveAndRefreshNow" }, 2));
      acts.push(choice<Act>({ op: "saveMark" }, 4));
    }
    if (snap.pendingWrite !== null) {
      acts.push(choice<Act>({ op: "saveWriteCommit" }, 4));
    }
    acts.push(choice<Act>({ op: "external", text: "EXT1" }, 2));
    acts.push(choice<Act>({ op: "external", text: "EXT2" }, 1));
    // Texts equal to a prior mark (the chain marked "t1" and "t1t2") and to
    // the current buffer, so disk === current and a mark-restoring external
    // write are reachable.
    acts.push(choice<Act>({ op: "external", text: "t1" }, 1));
    acts.push(choice<Act>({ op: "external", text: "t2" }, 1));
    if (snap.current !== "") {
      acts.push(choice<Act>({ op: "external", text: snap.current }, 2));
    }
    return acts;
  },
  act(w, action) {
    // Typing changes the local text: whatever the next autosave will write is
    // no longer the text a keep-local held.
    if (action.op === "type") w.state.expectLocalOverwrite = null;
    // Carry the action out on the host; the reply arrives at reply().
    w.hosts.editor.send(action);
  },
  reply(w, sent, reply) {
    const r = reply as Reply;
    if (r.markedText !== null) {
      w.state.lastMarkedText = r.markedText;
      // "The next autosave writes the local text": after a keep-local held the
      // buffer against an external change, the next save must CAPTURE that
      // local text — and the write lands exactly what the mark captured, so
      // the local text is what reaches disk over the external change. The
      // capture is the right place to assert it: a save already in flight
      // (marked before the keep-local) legitimately writes its older captured
      // text — production's write uses the text captured at mark time
      // (folder.ts reads editorContent synchronously before the write).
      if (w.state.expectLocalOverwrite !== null) {
        assert(
          r.markedText === w.state.expectLocalOverwrite,
          "next-autosave-writes-local",
          `after a keep-local held the buffer, the next autosave captured ${JSON.stringify(
            r.markedText,
          )} instead of the local text ${JSON.stringify(
            w.state.expectLocalOverwrite,
          )} — the local text would never reach disk`,
        );
        w.state.expectLocalOverwrite = null;
      }
    }
    for (const o of r.outcomes) {
      if (
        (o.source === "save" || o.source === "external") &&
        o.bufferBefore !== o.saved
      ) {
        // The dirty guard (file-loader.ts:261): the event names the document
        // and the buffer differs from saved, so handleWatcherChange returns
        // before refreshFromDisk (:263) — no decision, no adoption, no
        // reconversion. (The own-save echo race an earlier model pinned here
        // cannot happen: the write and the commit are one step, and an event
        // in the old window would meet a dirty buffer and be discarded.)
        assert(
          o.kind === "guard-discard",
          "dirty-guard-discards-event",
          `an event on a dirty buffer (disk=${JSON.stringify(
            o.disk,
          )}, saved=${JSON.stringify(o.saved)}, current=${JSON.stringify(
            o.bufferBefore,
          )}) resolved "${o.kind}" instead of "guard-discard" — the loader must return before refreshFromDisk (file-loader.ts:261)`,
        );
      }
      if (
        o.source === "save" &&
        o.disk === o.saved &&
        o.saved === w.state.lastMarkedText &&
        o.bufferBefore === o.saved
      ) {
        // The event is the echo of our own save, the disk still holds that
        // text, it is text the app marked, and the buffer is still clean at
        // processing: it must be confirmed as the echo — no reload, no
        // reconversion. (If an external write landed between the save and
        // the flush, the disk no longer holds the save's text; if a reload
        // adoption changed `saved` without marking, the disk text was never
        // the app's write; if the buffer went dirty in between, the dirty
        // guard discarded the event — asserted above: either way the app
        // verifies the disk, never the event's origin, and this rule does
        // not apply.)
        assert(
          o.kind === "echo",
          "save-echo-stays-echo",
          `the save's own watcher event became "${o.kind}" instead of "echo" (disk=${JSON.stringify(
            o.disk,
          )}, saved=${JSON.stringify(o.saved)})`,
        );
      }
      if (
        o.source === "include" &&
        o.current !== o.saved &&
        o.disk !== o.saved &&
        o.disk !== o.current
      ) {
        // An external change while the buffer holds unsaved edits, and the
        // disk holds neither the saved nor the buffer text: the local text
        // wins over the disk. The event names only an include path, so the
        // dirty guard skips it and the rule decides the document.
        // (disk === current is the reload branch below, not a keep-local.)
        assert(
          o.kind === "keep-local",
          "external-dirty-keeps-local",
          `an external change with unsaved edits (disk=${JSON.stringify(
            o.disk,
          )}, saved=${JSON.stringify(o.saved)}, current=${JSON.stringify(
            o.current,
          )}) resolved "${o.kind}" instead of "keep-local"`,
        );
      }
      if (
        (o.source === "external" || o.source === "include") &&
        o.current === o.saved &&
        o.disk !== o.saved
      ) {
        // An external change on a clean buffer: the disk is adopted, whatever
        // it holds — the reload branch for a buffer without unsaved edits.
        assert(
          o.kind === "reload",
          "external-clean-adopts-disk",
          `an external change on a clean buffer (disk=${JSON.stringify(
            o.disk,
          )}, saved=${JSON.stringify(o.saved)}, current=${JSON.stringify(
            o.current,
          )}) resolved "${o.kind}" instead of "reload"`,
        );
        assert(
          o.bufferAfter === o.disk,
          "external-clean-buffer-equals-disk",
          `a clean buffer adopted ${JSON.stringify(o.bufferAfter)} instead of the disk text ${JSON.stringify(
            o.disk,
          )}`,
        );
      }
      if (o.source === "include" && o.disk === o.current && o.current !== o.saved) {
        // The disk already holds exactly the dirty buffer (an external write
        // of the buffer's own text): the rule adopts it, clearing the dirty
        // mark — the reload branch for disk === current. Only an event that
        // skips the dirty guard can reach this decision: the document's own
        // event on a dirty buffer is discarded (dirty-guard-discards-event).
        assert(
          o.kind === "reload",
          "external-matches-buffer-adopts",
          `an external write of the buffer's own text (disk=${JSON.stringify(
            o.disk,
          )}, saved=${JSON.stringify(o.saved)}, current=${JSON.stringify(
            o.current,
          )}) resolved "${o.kind}" instead of "reload"`,
        );
        assert(
          o.bufferAfter === o.disk,
          "external-matches-buffer-equals-disk",
          `a buffer equal to the disk adopted ${JSON.stringify(o.bufferAfter)} instead of the disk text ${JSON.stringify(
            o.disk,
          )}`,
        );
      }
      if (o.kind === "keep-local") {
        assert(
          o.bufferAfter === o.bufferBefore,
          "keep-local-holds-buffer",
          `keep-local changed the buffer from ${JSON.stringify(o.bufferBefore)} to ${JSON.stringify(o.bufferAfter)}`,
        );
        assert(
          o.conversionsAfter === o.conversionsBefore,
          "keep-local-no-reconvert",
          `keep-local reconverted the document (${o.conversionsBefore} -> ${o.conversionsAfter})`,
        );
        w.state.expectLocalOverwrite = o.bufferAfter;
      }
      if (o.kind === "reload") {
        // The buffer adopted the disk: the local-text story ends here.
        w.state.expectLocalOverwrite = null;
      }
    }
  },
  check(w) {
    for (const o of w.snapshots.editor.outcomes) {
      if (o.kind === "echo") {
        // An echo never reloads (the buffer is untouched) and never
        // reconverts: that skip is the whole point of the own-write mark.
        assert(
          o.bufferAfter === o.bufferBefore,
          "echo-no-buffer-change",
          `the echo of our own save changed the buffer from ${JSON.stringify(
            o.bufferBefore,
          )} to ${JSON.stringify(o.bufferAfter)}`,
        );
        assert(
          o.conversionsAfter === o.conversionsBefore,
          "echo-no-reconvert",
          `the echo of our own save reconverted the document (${o.conversionsBefore} -> ${o.conversionsAfter})`,
        );
      }
      if (o.kind === "guard-discard") {
        // A discarded event leaves local edits alone: no adoption, no
        // reconversion (file-loader.ts:261 returns before refreshFromDisk).
        assert(
          o.bufferAfter === o.bufferBefore,
          "guard-keeps-buffer",
          `the dirty guard changed the buffer from ${JSON.stringify(
            o.bufferBefore,
          )} to ${JSON.stringify(o.bufferAfter)}`,
        );
        assert(
          o.conversionsAfter === o.conversionsBefore,
          "guard-no-reconvert",
          `the dirty guard reconverted the document (${o.conversionsBefore} -> ${o.conversionsAfter})`,
        );
      }
      if (o.racing) {
        // A refresh that arrived before the mark's digest settled waited for
        // it: the own-write check still confirmed (kind "echo"), so nothing
        // was reconverted and nothing was adopted.
        assert(
          o.kind === "echo",
          "racing-refresh-waits-for-digest",
          `a refresh that started before the mark's digest settled became "${o.kind}" instead of "echo" — OwnWrites did not wait for the digest`,
        );
      }
    }
    if (w.step >= MAX_STEPS) {
      // Reachability: the run must not pass vacuously — the search had to
      // produce each scenario at least once.
      const s = w.snapshots.editor;
      assert(s.echoes >= 1, "reach-echo", `the search never delivered a save's echo event (echoes=${s.echoes})`);
      assert(
        s.overlaps >= 1,
        "reach-overlap",
        `the search never produced an external change over unsaved edits (overlaps=${s.overlaps})`,
      );
      assert(
        s.earlyRefreshes >= 1,
        "reach-early-refresh",
        `the search never refreshed before the mark's digest settled (earlyRefreshes=${s.earlyRefreshes})`,
      );
      assert(
        s.reloads >= 1,
        "reach-reload",
        `the search never produced a reload adoption (reloads=${s.reloads})`,
      );
      assert(
        s.guardDiscards >= 1,
        "reach-guard-discard",
        `the search never delivered an event on a dirty buffer (guardDiscards=${s.guardDiscards})`,
      );
    }
  },
});