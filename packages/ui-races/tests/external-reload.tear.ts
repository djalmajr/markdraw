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
// 2. external-dirty-keeps-local / keep-local-holds-buffer /
//    keep-local-no-reconvert: an external change while the buffer holds
//    unsaved edits resolves keep-local — the buffer is untouched.
// 3. next-autosave-writes-local: after such a keep-local, the next autosave
//    writes the local text over the external change.
// 4. racing-refresh-waits-for-digest: a refresh event that arrives before the
//    mark's digest settles waits for it (OwnWrites.mark stores the hash as a
//    promise; matches awaits it) and still confirms the echo.
// 5. Reachability (reach-echo / reach-overlap / reach-early-refresh): the
//    search must have produced each scenario at least once by the last step,
//    so a run cannot pass vacuously.
//
// Scope note: this models the external-reload decision and the own-write mark,
// not the loader's whole refresh pipeline (the re-read loop of file-loader.ts
// that revalidates a read against saves that landed during it).
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import {
  createOwnWrites,
  decideExternalReload,
  eventIsOnly,
  hashContent,
  type OwnWrites,
} from "../../../apps/desktop/src/lib/external-reload.ts";

const FILE = "/ws/doc.adoc";

type OutcomeKind = "echo" | "rerender" | "reload" | "keep-local";

interface RefreshOutcome {
  /** What queued the watcher event: the app's own save (delivered later by
   *  flush), the same save with no delivery delay (saveAndRefreshNow), or an
   *  external writer. */
  source: "save" | "save-race" | "external";
  /** The decision the real code made for the event. "echo" = the own-write
   *  check confirmed (eventIsOnly + OwnWrites.matches), which skips both the
   *  conversion and the adoption. */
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
  /** Conversions of the document: every non-echo refresh renders again — the
   *  cost the own-write check exists to avoid. */
  conversions: number;
  /** The real OwnWrites instance (apps/desktop/src/lib/external-reload.ts). */
  ownWrites: OwnWrites;
  watcherQueue: { source: "save" | "external"; paths: string[] }[];
  outcomes: RefreshOutcome[];
  /** Reachability counters, in the snapshot. */
  echoes: number;
  overlaps: number;
  earlyRefreshes: number;
}

interface EditorSnapshot {
  disk: string;
  saved: string;
  current: string;
  conversions: number;
  echoes: number;
  overlaps: number;
  earlyRefreshes: number;
  outcomes: RefreshOutcome[];
}

type Act =
  | { op: "type"; text: string }
  | { op: "save" }
  | { op: "saveAndRefreshNow" }
  | { op: "external"; text: string }
  | { op: "flush" };

interface Reply {
  disk: string;
  saved: string;
  /** The text this action marked as an own write (null when it did not save:
   *  a clean buffer skips the mark). */
  markedText: string | null;
  /** The outcomes this action produced (flush: the delivered events;
   *  saveAndRefreshNow: the immediate refresh). */
  outcomes: RefreshOutcome[];
}

/** One watcher event, processed the way the app processes it: read the disk,
 *  confirm the own-write mark, else decide. Mirrors file-loader.ts's
 *  markDiskChanges + the external branch of load(), over the real functions. */
async function refresh(
  app: Editor,
  event: { source: "save" | "save-race" | "external"; paths: string[] },
  racing: boolean,
): Promise<void> {
  const content = app.disk;
  const savedBefore = app.saved;
  const bufferBefore = app.current;
  const conversionsBefore = app.conversions;

  // The own-write check: an event that names nothing but the file and whose
  // disk text is what the app itself wrote skips the conversion entirely.
  // OwnWrites.mark stored the hash as a promise, so a refresh that starts
  // before the digest settles waits for it instead of missing the mark.
  let kind: OutcomeKind;
  if (
    eventIsOnly(FILE, event.paths) &&
    (await app.ownWrites.matches(FILE, await hashContent(content)))
  ) {
    kind = "echo";
  } else {
    const decision = decideExternalReload({
      disk: content,
      saved: savedBefore,
      current: bufferBefore,
    });
    kind = decision;
    if (decision === "rerender") {
      // The buffer is kept; the preview converts again from it.
      app.conversions += 1;
    } else if (decision === "reload") {
      // The disk text is adopted over the buffer (clears the dirty mark).
      app.current = content;
      app.saved = content;
      app.conversions += 1;
    }
    // keep-local: the buffer wins; nothing happens.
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
  if (racing) app.earlyRefreshes += 1;
}

const editorHost = host<Editor, Act, Reply, EditorSnapshot>({
  open: () => ({
    disk: "",
    saved: "",
    current: "",
    conversions: 0,
    ownWrites: createOwnWrites(),
    watcherQueue: [],
    outcomes: [],
    echoes: 0,
    overlaps: 0,
    earlyRefreshes: 0,
  }),
  async act(app, action) {
    switch (action.op) {
      case "type":
        // The user types: the buffer gains text; the file on disk does not.
        app.current += action.text;
        break;
      case "save": {
        // The autosave skips a clean buffer (file-autosave.ts) and marks what
        // it is about to write BEFORE the write — the mark's digest promise is
        // pending right now.
        if (app.current !== app.saved) {
          app.ownWrites.mark(FILE, app.current);
          app.disk = app.current;
          app.saved = app.current;
          // The watcher fires for the write; the event is delivered later
          // (the flush action ends the delay), like the real fs event.
          app.watcherQueue.push({ source: "save", paths: [FILE] });
          return { disk: app.disk, saved: app.saved, markedText: app.current, outcomes: [] };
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
      case "external":
        // Another program writes the file; the watcher fires for it. The
        // texts are from an alphabet disjoint from the typed ones, so an
        // external write is never the app's own text.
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
    conversions: app.conversions,
    echoes: app.echoes,
    overlaps: app.overlaps,
    earlyRefreshes: app.earlyRefreshes,
    outcomes: [...app.outcomes],
  }),
});

const MAX_STEPS = 14;

/** The scripted chain for steps 1-6: one canonical pass through every
 *  scenario the reachability assertions require — type, the racing save's
 *  echo (echo + early refresh), type again, an external write over the dirty
 *  buffer, the flush that resolves it keep-local, and the save that must
 *  write the local text over the change. One choice per step: tear must take
 *  it, so every run exercises each scenario under test and the reachability
 *  assert cannot fire on an unlucky search. */
const PREFIX_STEPS: Act[] = [
  { op: "type", text: "t1" },
  { op: "saveAndRefreshNow" },
  { op: "type", text: "t2" },
  { op: "external", text: "EXT1" },
  { op: "flush" },
  { op: "save" },
];

interface State {
  /** The local text the next autosave must write over the external change:
   *  set when a keep-local outcome is seen, consumed by the next save,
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
    "The external-reload rule under watcher delay: the app's own save echoes without reload or reconversion, an external change over unsaved edits keeps the local text (which the next autosave writes), and a refresh that arrives before the mark's digest settles waits for it.",
  maxSteps: MAX_STEPS,
  hosts: { editor: editorHost },
  state: () => ({ expectLocalOverwrite: null, lastMarkedText: null }),
  choices(w): Choice<Act>[] {
    // Steps 1-6 are scripted (see PREFIX_STEPS); from there the search is
    // free: every action, moderate weights, so the interleavings after the
    // chain are what the search explores. The choices for the action of step
    // N see w.step === N.
    if (w.step >= 1 && w.step <= PREFIX_STEPS.length) {
      return [choice<Act>(PREFIX_STEPS[w.step - 1], 1)];
    }
    return [
      choice<Act>({ op: "type", text: "t1" }, 3),
      choice<Act>({ op: "type", text: "t2" }, 2),
      choice<Act>({ op: "save" }, 2),
      choice<Act>({ op: "saveAndRefreshNow" }, 2),
      choice<Act>({ op: "external", text: "EXT1" }, 2),
      choice<Act>({ op: "external", text: "EXT2" }, 1),
      choice<Act>({ op: "flush" }, 3),
    ];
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
    if (r.markedText !== null) w.state.lastMarkedText = r.markedText;
    if (sent.action.op === "save" || sent.action.op === "saveAndRefreshNow") {
      // "The next autosave writes the local text": after a keep-local held the
      // buffer against an external change, the next save must put that local
      // text on disk — not the external change, not the older saved text.
      if (w.state.expectLocalOverwrite !== null) {
        assert(
          r.disk === w.state.expectLocalOverwrite,
          "next-autosave-writes-local",
          `after a keep-local held the buffer, the next autosave left ${JSON.stringify(
            r.disk,
          )} on disk instead of the local text ${JSON.stringify(w.state.expectLocalOverwrite)}`,
        );
        w.state.expectLocalOverwrite = null;
      }
    }
    for (const o of r.outcomes) {
      if (
        o.source === "save" &&
        o.disk === o.saved &&
        o.saved === w.state.lastMarkedText
      ) {
        // The event is the echo of our own save, the disk still holds that
        // text and it is text the app marked: it must be confirmed as the
        // echo — no reload, no reconversion. (If an external write landed
        // between the save and the flush, the disk no longer holds the
        // save's text; if a reload adoption changed `saved` without marking,
        // the disk text was never the app's write: either way the app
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
      if (o.source === "external" && o.current !== o.saved && o.disk !== o.saved) {
        // An external change while the buffer holds unsaved edits: the local
        // text wins over the disk.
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
    }
  },
});