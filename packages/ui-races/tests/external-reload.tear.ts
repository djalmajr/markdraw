// Model test for the external-reload rule under watcher-event delay, written
// with Tear (`@anomaly/tear/mbt`, run with `tear test`). It drives the REAL
// OwnWrites and decideExternalReload (apps/desktop/src/lib/external-reload.ts) and
// the real LastWrites (apps/desktop/src/lib/last-writes.ts), which says "ours",
// through a simulated file: an autosave that reads the disk before it writes, a
// watcher that delivers events after a delay (the flush action ends the delay),
// external writers, and the two choices of the notice. The property-test sibling
// (the branch table for every triple) lives beside the code at
// apps/desktop/src/lib/external-reload.property.test.ts.
//
// Test id: external-reload: echo never reconverts, a conflict is held, early refresh waits
//
// The host mirrors who calls the rule (it is not the real folder.ts, which
// packages/ui/src/components/pane-notice.vtest.tsx mounts): `look` is folder.ts
// `holdBack`, `save` is folder.ts `saveTab`, `refresh` is file-loader.ts
// `handleWatcherChange` + `load`.
//
// Invariants (each named below). `known` is the last text the app wrote, or took
// from the disk; the test follows it by itself, never through the rule.
// 1. save-echo-stays-echo / echo-no-reconvert / echo-no-buffer-change: the echo
//    of the app's own save never reloads and never reconverts.
// 2. dirty-event-keeps-buffer / dirty-event-no-reconvert: an event that names the
//    document while it has unsaved text changes neither the text nor the preview.
// 3. no-silent-overwrite (MRK-198): a save only replaces the text the app knows.
//    A text the app wrote before, put back by somebody else, is not known.
//    The exception is a write of somebody else between the read and the write of
//    one save, which the model reaches with saveRead / saveWrite.
// 4. notice-when-changed / no-notice-without-a-change: once the events are
//    delivered, the notice is there exactly when the disk has a text that is
//    neither the known one nor the one of the tab.
// 5. unsaved-text-stays: only typing, a choice and Undo change unsaved text.
// 6. keep-writes-my-text / use-disk-shows-disk / undo-brings-it-back: what each
//    button promises, also when the disk changed again; both end the notice.
// 7. saves-again: after the notice ends, the next save writes.
// 8. racing-refresh-waits-for-digest: a refresh event that arrives before the
//    mark's digest settles waits for it and still confirms the echo.
// 9. external-clean-adopts-disk: an external change over a clean buffer reloads.

import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import {
  createOwnWrites,
  decideExternalReload,
  eventIsOnly,
  hashContent,
  type OwnWrites,
} from "../../../apps/desktop/src/lib/external-reload.ts";

import { createLastWrites, type LastWrites } from "../../../apps/desktop/src/lib/last-writes.ts";

const FILE = "/ws/doc.adoc";
/** Another open document, which the app saves. */
const OTHER = "/ws/other.adoc";
/** An include file of the document: an event that names only it renders the
 *  buffer again, also with unsaved text. */
const INCLUDE = "/ws/inc.adoc";

type Source = "save" | "save-race" | "external" | "include";

interface RefreshOutcome {
  source: Source;
  /** "echo": the own-write check confirmed. "look": the document had unsaved
   *  text, or was held, and only the comparison with the disk ran. */
  kind: "echo" | "rerender" | "reload" | "look";
  /** The refresh started in the same tick as the mark, before its digest settled. */
  racing: boolean;
  disk: string;
  saved: string;
  bufferBefore: string;
  bufferAfter: string;
  conversionsBefore: number;
  conversionsAfter: number;
}

interface Editor {
  disk: string;
  saved: string;
  current: string;
  /** The document is held, with the last text saved before that: the notice. */
  held: { before: string } | null;
  /** The text a save read the disk for, and will write. */
  pendingWrite: string | null;
  /** The last text the app wrote, whatever happened since. */
  lastWritten: string;
  /** The text "Use the one on disk" replaced: what Undo brings back. */
  undo: string | null;
  conversions: number;
  ownWrites: OwnWrites;
  lastWrites: LastWrites;
  watcherQueue: { source: Source; paths: string[] }[];
  counts: { echoes: number; holds: number; releases: number; reloads: number; early: number; looks: number };
}

interface Snapshot {
  disk: string;
  saved: string;
  current: string;
  notice: boolean;
  pendingWrite: string | null;
  undo: string | null;
  queued: number;
  counts: Editor["counts"];
}

type Act =
  | { op: "type"; text: string }
  /** The whole autosave with no interleaving; its event waits for a flush. */
  | { op: "save" }
  /** The same save, and its event arrives in the same tick, while the digest of
   *  the mark is pending. */
  | { op: "saveAndRefreshNow" }
  /** A save in its two steps: the read of the disk, with the decision, and the
   *  write with its commit. Anything can happen between them. */
  | { op: "saveRead" }
  | { op: "saveWrite" }
  | { op: "keepMine" }
  | { op: "useDisk" }
  | { op: "undo" }
  | { op: "includeChange" }
  | { op: "external"; text: string }
  /** Somebody else writes the last text the app wrote. */
  | { op: "externalOurLast" }
  /** Somebody else writes the very text of the tab. */
  | { op: "externalMine" }
  | { op: "flush" }
  /** The events arrive, and a save of another file ends while this one is read. */
  | { op: "flushBesideOther" };

interface Reply {
  op: Act["op"];
  before: Snapshot;
  after: Snapshot;
  /** What this action wrote on the disk, and what was there. */
  wrote: { text: string; over: string } | null;
  marked: string | null;
  outcomes: RefreshOutcome[];
}

const snapshot = (app: Editor): Snapshot => ({
  disk: app.disk, saved: app.saved, current: app.current, notice: app.held !== null,
  pendingWrite: app.pendingWrite, undo: app.undo, queued: app.watcherQueue.length, counts: { ...app.counts },
});

/** folder.ts `holdBack`: what the disk has, for a tab with text of its own.
 *  Returns whether a save may write. */
function look(app: Editor): boolean {
  app.lastWrites.reading(FILE)(app.disk);
  const verdict = decideExternalReload({ disk: app.disk, saved: app.saved, current: app.current, held: app.held ?? undefined });
  app.counts.looks += 1;
  if (verdict === "rerender") return true;
  if (verdict === "hold") {
    if (!app.held && app.lastWrites.isOurs(FILE, app.disk)) return true;
    app.held ??= { before: app.saved };
    app.counts.holds += 1;
  } else {
    if (verdict === "release") app.counts.releases += 1;
    app.held = null;
  }
  app.saved = app.disk;
  return verdict === "release";
}

function write(app: Editor, text: string): Reply["wrote"] {
  const over = app.disk;
  app.disk = text;
  app.saved = text;
  app.lastWritten = text;
  app.lastWrites.wrote(FILE, text);
  // Whoever found a change meanwhile: the disk has our text now.
  app.held = null;
  app.watcherQueue.push({ source: "save", paths: [FILE] });
  return { text, over };
}

async function refresh(app: Editor, event: { source: Source; paths: string[] }, racing: boolean, beside = false): Promise<RefreshOutcome> {
  const start = { disk: app.disk, saved: app.saved, bufferBefore: app.current, conversionsBefore: app.conversions };
  const end = (kind: RefreshOutcome["kind"]): RefreshOutcome => ({
    source: event.source, kind, racing, ...start, bufferAfter: app.current, conversionsAfter: app.conversions,
  });
  if (racing) app.counts.early += 1;
  const own = app.current !== app.saved || app.held !== null;
  if (own && event.paths.includes(FILE)) {
    look(app);
    return end("look");
  }
  const read = app.lastWrites.reading(FILE);
  if (beside) app.lastWrites.wrote(OTHER, app.disk);
  read(app.disk);
  const decision = decideExternalReload({ disk: app.disk, saved: app.saved, current: app.current });
  if (decision === "hold") {
    look(app);
    return end("look");
  }
  if (decision === "rerender") {
    if (eventIsOnly(FILE, event.paths) && (await app.ownWrites.matches(FILE, await hashContent(app.disk)))) {
      app.counts.echoes += 1;
      return end("echo");
    }
    app.conversions += 1;
    return end("rerender");
  }
  app.current = app.disk;
  app.saved = app.disk;
  app.conversions += 1;
  app.counts.reloads += 1;
  return end("reload");
}

const editorHost = host<Editor, Act, Reply, Snapshot>({
  open: () => ({
    disk: "", saved: "", current: "", held: null, pendingWrite: null, lastWritten: "", undo: null, conversions: 0,
    ownWrites: createOwnWrites(), lastWrites: createLastWrites(() => false), watcherQueue: [],
    counts: { echoes: 0, holds: 0, releases: 0, reloads: 0, early: 0, looks: 0 },
  }),
  async act(app, action) {
    const before = snapshot(app);
    let wrote: Reply["wrote"] = null;
    let marked: string | null = null;
    const outcomes: RefreshOutcome[] = [];
    const mark = () => {
      marked = app.current;
      app.ownWrites.mark(FILE, app.current);
    };
    switch (action.op) {
      case "type":
        app.current += action.text;
        break;
      case "save":
      case "saveAndRefreshNow":
        mark();
        if (look(app) && app.current !== app.saved) wrote = write(app, app.current);
        if (action.op === "saveAndRefreshNow" && wrote) {
          app.watcherQueue.pop();
          outcomes.push(await refresh(app, { source: "save-race", paths: [FILE] }, true));
        }
        break;
      case "saveRead":
        mark();
        if (look(app) && app.current !== app.saved) app.pendingWrite = app.current;
        break;
      case "saveWrite":
        if (app.pendingWrite !== null) wrote = write(app, app.pendingWrite);
        app.pendingWrite = null;
        break;
      case "keepMine":
        wrote = write(app, app.current);
        break;
      case "useDisk":
        app.undo = app.current;
        app.current = app.disk;
        app.saved = app.disk;
        app.held = null;
        break;
      case "undo":
        if (app.undo !== null) app.current = app.undo;
        app.undo = null;
        break;
      case "includeChange":
        app.watcherQueue.push({ source: "include", paths: [INCLUDE] });
        break;
      case "external":
      case "externalOurLast":
      case "externalMine":
        app.disk = action.op === "external" ? action.text : action.op === "externalMine" ? app.current : app.lastWritten;
        app.watcherQueue.push({ source: "external", paths: [FILE] });
        break;
      case "flush":
      case "flushBesideOther":
        for (const event of app.watcherQueue.splice(0)) outcomes.push(await refresh(app, event, false, action.op === "flushBesideOther"));
        break;
    }
    return { op: action.op, before, after: snapshot(app), wrote, marked, outcomes };
  },
  observe: snapshot,
});

const MAX_STEPS = 57;

/** One pass through every scenario the reachability assertions need: the racing
 *  echo, a conflict found by the watcher that ends by itself both ways, one found
 *  by a save, and each choice. The search is free after it. */
const PREFIX_STEPS: Act[] = [
  { op: "type", text: "t1" },
  { op: "saveAndRefreshNow" },
  { op: "type", text: "t2" },
  { op: "external", text: "EXT1" },
  { op: "flush" }, // held
  { op: "external", text: "t1" },
  { op: "flush" }, // the last saved text again: let go
  { op: "save" },
  { op: "flush" }, // echo
  { op: "type", text: "t1" },
  { op: "external", text: "EXT2" },
  { op: "save" }, // held, nothing written
  { op: "external", text: "EXT1" },
  { op: "keepMine" },
  { op: "flush" },
  { op: "external", text: "EXT2" },
  { op: "flush" }, // a clean buffer: reload
  { op: "type", text: "t2" },
  { op: "external", text: "EXT1" },
  { op: "flush" }, // held
  { op: "useDisk" },
  { op: "undo" },
  { op: "save" }, // our text again
  { op: "flush" },
  // `git stash`, a new text, `git stash pop`: our last text comes back.
  { op: "external", text: "EXT1" },
  { op: "flush" }, // a clean buffer: reload
  { op: "type", text: "t1" },
  { op: "externalOurLast" },
  { op: "save" }, // held, nothing written
  { op: "externalMine" },
  { op: "flush" }, // the text of the tab: the notice ends, nothing is unsaved
  { op: "type", text: "t2" },
  { op: "externalMine" },
  { op: "flush" }, // the same with no notice before: none comes
  { op: "type", text: "t1" },
  { op: "save" }, // written
  { op: "flush" },
  // The same `git stash`, while the autosave of another file ends.
  { op: "external", text: "EXT2" },
  { op: "flushBesideOther" },
  { op: "type", text: "t2" },
  { op: "externalOurLast" },
  { op: "save" }, // held, nothing written
];

interface State {
  /** The last text the app wrote, or took from the disk. */
  known: string;
  /** Somebody else wrote after the read of a save that has not written yet. */
  inWindow: boolean;
  lastMarked: string | null;
}

export default test<Act, State, { editor: typeof editorHost }>({
  id: "external-reload: echo never reconverts, a conflict is held, early refresh waits",
  description:
    "The external-reload rule under watcher delay: the app's own save echoes without reload or reconversion, a save never replaces a text the app does not know, the notice is there exactly while the disk has a third text, both choices do what they say, and a refresh that arrives before the mark's digest settles waits for it.",
  maxSteps: MAX_STEPS,
  hosts: { editor: editorHost },
  state: () => ({ known: "", inWindow: false, lastMarked: null }),
  choices(w): Choice<Act>[] {
    if (w.step >= 1 && w.step <= PREFIX_STEPS.length) return [choice<Act>(PREFIX_STEPS[w.step - 1], 1)];
    const snap = w.snapshots.editor;
    const acts: Choice<Act>[] = [
      choice<Act>({ op: "type", text: "t1" }, 3),
      choice<Act>({ op: "type", text: "t2" }, 2),
      choice<Act>({ op: "flush" }, 5),
      choice<Act>({ op: "flushBesideOther" }, 2),
      choice<Act>({ op: "includeChange" }, 2),
      choice<Act>({ op: "external", text: "EXT1" }, 2),
      choice<Act>({ op: "external", text: "EXT2" }, 1),
      choice<Act>({ op: "external", text: "t1" }, 1),
      // Texts of our own, written by somebody else.
      choice<Act>({ op: "externalMine" }, 2),
      choice<Act>({ op: "external", text: w.state.known }, 2),
      choice<Act>({ op: "externalOurLast" }, 3),
    ];
    if (snap.pendingWrite !== null) {
      acts.push(choice<Act>({ op: "saveWrite" }, 5));
    } else if (snap.current !== snap.saved || snap.notice) {
      acts.push(choice<Act>({ op: "save" }, 3), choice<Act>({ op: "saveAndRefreshNow" }, 2), choice<Act>({ op: "saveRead" }, 4));
    }
    // The choices wait for a write that did not end (folder.ts `keepText`).
    if (snap.notice && snap.pendingWrite === null) acts.push(choice<Act>({ op: "keepMine" }, 2), choice<Act>({ op: "useDisk" }, 2));
    if (snap.undo !== null) acts.push(choice<Act>({ op: "undo" }, 2));
    return acts;
  },
  act(w, action) {
    w.hosts.editor.send(action);
  },
  reply(w, _sent, reply) {
    const { op, before, after, wrote, marked, outcomes } = reply as Reply;
    const show = (value: unknown) => JSON.stringify(value);

    if (marked !== null) w.state.lastMarked = marked;
    if ((op === "external" || op === "externalOurLast" || op === "externalMine") && before.pendingWrite !== null) w.state.inWindow = true;

    if (wrote && op !== "keepMine") {
      assert(
        wrote.over === w.state.known || wrote.over === wrote.text || (op === "saveWrite" && w.state.inWindow),
        "no-silent-overwrite",
        `${op} replaced ${show(wrote.over)}, which the app never wrote nor showed (it knows ${show(w.state.known)})`,
      );
    }
    if ((op === "save" || op === "saveAndRefreshNow") && before.disk === w.state.known && before.current !== before.disk) {
      assert(after.disk === before.current, "saves-again", `nobody changed the file, and the save left ${show(after.disk)} instead of ${show(before.current)}`);
    }
    if (op === "keepMine") {
      assert(after.disk === before.current && after.current === before.current && !after.notice, "keep-writes-my-text",
        `"Keep my text" with ${show(before.current)} ended in ${show(after)}`);
    }
    if (op === "useDisk") {
      assert(after.current === before.disk && after.saved === before.disk && after.disk === before.disk && !after.notice, "use-disk-shows-disk",
        `"Use the one on disk" with ${show(before.disk)} ended in ${show(after)}`);
      assert(after.undo === before.current, "undo-brings-it-back", `Undo has ${show(after.undo)} instead of ${show(before.current)}`);
    }
    if (op !== "type" && op !== "useDisk" && op !== "undo" && (before.current !== before.saved || before.notice)) {
      assert(after.current === before.current, "unsaved-text-stays", `${op} changed the unsaved text ${show(before.current)} to ${show(after.current)}`);
    }

    // What the app knows now: its own write, the disk it showed over a clean text,
    // or the disk that already had its text.
    if (wrote) w.state.known = wrote.text;
    if (op === "saveWrite") w.state.inWindow = false;
    const compared = op === "save" || op === "saveAndRefreshNow" || op === "saveRead" || op === "useDisk" || outcomes.some((o) => o.source !== "include" || o.kind !== "rerender");
    if (compared && after.current === after.disk) w.state.known = after.disk;

    if ((op === "flush" || op === "flushBesideOther") && before.queued > 0 && outcomes.some((o) => o.source === "external") && after.pendingWrite === null) {
      const third = after.disk !== w.state.known && after.disk !== after.current;
      assert(!third || after.notice, "notice-when-changed", `the disk has ${show(after.disk)}, the tab ${show(after.current)}, and there is no notice`);
      assert(third || !after.notice, "no-notice-without-a-change",
        `the notice is there although the disk has ${show(after.disk)}, a text the app knows (${show(w.state.known)}) or the one of the tab`);
    }

    for (const o of outcomes) {
      if (o.kind === "look") {
        assert(o.bufferAfter === o.bufferBefore, "dirty-event-keeps-buffer", `an event changed the unsaved text ${show(o.bufferBefore)} to ${show(o.bufferAfter)}`);
        assert(o.conversionsAfter === o.conversionsBefore, "dirty-event-no-reconvert", "an event over unsaved text converted the document again");
      }
      if (o.kind === "echo") {
        assert(o.bufferAfter === o.bufferBefore, "echo-no-buffer-change", `the echo of our own save changed the buffer to ${show(o.bufferAfter)}`);
        assert(o.conversionsAfter === o.conversionsBefore, "echo-no-reconvert", "the echo of our own save converted the document again");
      }
      const clean = o.bufferBefore === o.saved && !before.notice;
      if (o.source === "save" && clean && o.disk === o.saved && o.saved === w.state.lastMarked) {
        assert(o.kind === "echo", "save-echo-stays-echo", `the event of our own save became "${o.kind}" (disk ${show(o.disk)})`);
      }
      if (o.source !== "save" && o.source !== "save-race" && clean && o.disk !== o.saved) {
        assert(o.kind === "reload" && o.bufferAfter === o.disk, "external-clean-adopts-disk",
          `a change over a clean buffer became "${o.kind}" with ${show(o.bufferAfter)} instead of ${show(o.disk)}`);
      }
      if (o.racing) {
        assert(o.kind === "echo", "racing-refresh-waits-for-digest", `a refresh before the digest settled became "${o.kind}" instead of "echo"`);
      }
    }
  },
  check(w) {
    if (w.step < MAX_STEPS) return;
    // The run must not pass because nothing happened.
    const { counts } = w.snapshots.editor;
    for (const [name, count] of Object.entries(counts)) assert(count >= 1, `reach-${name}`, `the search never reached: ${name}`);
  },
});