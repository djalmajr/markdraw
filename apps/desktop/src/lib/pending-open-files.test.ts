// MRK-131 slice 2 F1 — the second-instance open queue behind a confirmation.
//
// The real listener (app.tsx `open-file`) routes every request through
// `requestPendingOpenFile` and replays through `replayPendingOpenFiles` on
// every `onConfirmSettled`; these tests drive the extracted functions with a
// controlled dialog predicate and a recording `open`. The REAL confirm-dialog
// state side of the contract — the predicate is true from `showFn` until the
// dialog settles, and the settle subscription fires once per settle with the
// state already false — is proven with the mounted dialog in
// packages/ui/src/components/confirm-dialog.vtest.tsx.

import { beforeEach, describe, expect, it } from "bun:test";
import {
  enqueuePendingOpenFile,
  replayPendingOpenFiles,
  requestPendingOpenFile,
} from "./pending-open-files.ts";

describe("pending open files (MRK-131 slice 2 F1)", () => {
  let opened: string[];
  let dialogOpen: boolean;
  const isDialogOpen = () => dialogOpen;
  const open = (path: string) => { opened.push(path); };

  beforeEach(() => {
    opened = [];
    dialogOpen = false;
  });

  // Review 3 F1 [replay-contract]. Mutation captured: returning the shared
  // `draining` field instead of the local promise yields null when the drain
  // finishes synchronously (empty queue / dialog open), and `.then` throws.
  it("replay always returns a real promise — empty queue and dialog open", async () => {
    const empty = replayPendingOpenFiles(open, isDialogOpen);
    expect(empty).toBeInstanceOf(Promise);
    await empty;
    dialogOpen = true;
    enqueuePendingOpenFile("/notes/blocked.md");
    const blocked = replayPendingOpenFiles(open, isDialogOpen);
    expect(blocked).toBeInstanceOf(Promise);
    await blocked;
    expect(opened).toEqual([]);
    dialogOpen = false;
    await replayPendingOpenFiles(open, isDialogOpen);
    expect(opened).toEqual(["/notes/blocked.md"]);
  });

  // Mutation captured: dropping the per-item catch makes a failing open
  // strand the files behind it and reject the drain unhandled.
  it("a file that fails to open does not strand the ones behind it", async () => {
    enqueuePendingOpenFile("/notes/bad.md");
    enqueuePendingOpenFile("/notes/good.md");
    const failing = (path: string) => {
      if (path === "/notes/bad.md") throw new Error("boom");
      opened.push(path);
    };
    const originalError = console.error;
    console.error = () => {};
    try {
      await replayPendingOpenFiles(failing, isDialogOpen);
    } finally {
      console.error = originalError;
    }
    expect(opened).toEqual(["/notes/good.md"]);
  });

  it("a request with no dialog open opens at once, as today", () => {
    requestPendingOpenFile("/notes/notes.md", open, isDialogOpen);
    expect(opened).toEqual(["/notes/notes.md"]);
  });

  it("an empty payload does nothing", () => {
    requestPendingOpenFile(null, open, isDialogOpen);
    requestPendingOpenFile("", open, isDialogOpen);
    requestPendingOpenFile(undefined, open, isDialogOpen);
    expect(opened).toEqual([]);
  });

  it("a request arriving during a confirmation is queued — not dropped — and opens after Cancel", async () => {
    dialogOpen = true;
    requestPendingOpenFile("/notes/notes.md", open, isDialogOpen);
    // Behind the dialog: nothing opens…
    expect(opened).toEqual([]);
    // …Cancel settles: the replay opens the queued request.
    dialogOpen = false;
    await replayPendingOpenFiles(open, isDialogOpen);
    expect(opened).toEqual(["/notes/notes.md"]);
  });

  it("a request arriving during a confirmation also opens after Discard", async () => {
    // Discard is another settle of the same dialog — the queue does not
    // care which choice settled it, only that the dialog is gone.
    dialogOpen = true;
    requestPendingOpenFile("/notes/first.md", open, isDialogOpen);
    dialogOpen = false; // Discard settles
    await replayPendingOpenFiles(open, isDialogOpen);
    expect(opened).toEqual(["/notes/first.md"]);

    dialogOpen = true;
    requestPendingOpenFile("/notes/second.md", open, isDialogOpen);
    dialogOpen = false; // the next dialog settles too
    await replayPendingOpenFiles(open, isDialogOpen);
    expect(opened).toEqual(["/notes/first.md", "/notes/second.md"]);
  });

  it("two queued requests replay in arrival order", async () => {
    dialogOpen = true;
    requestPendingOpenFile("/notes/first.md", open, isDialogOpen);
    requestPendingOpenFile("/notes/second.md", open, isDialogOpen);
    dialogOpen = false;
    await replayPendingOpenFiles(open, isDialogOpen);
    expect(opened).toEqual(["/notes/first.md", "/notes/second.md"]);
  });

  it("no request means no replay", async () => {
    await replayPendingOpenFiles(open, isDialogOpen);
    expect(opened).toEqual([]);
  });

  it("a replay while a dialog is open opens nothing — the items wait for the settle", async () => {
    dialogOpen = true;
    requestPendingOpenFile("/notes/notes.md", open, isDialogOpen);
    await replayPendingOpenFiles(open, isDialogOpen);
    expect(opened).toEqual([]);
    dialogOpen = false;
    await replayPendingOpenFiles(open, isDialogOpen);
    expect(opened).toEqual(["/notes/notes.md"]);
  });

  it("a dialog opening mid-replay leaves the remaining items for the next settle", async () => {
    const openThenMaybe = (path: string) => {
      opened.push(path);
      if (path === "/notes/first.md") dialogOpen = true; // the first open triggers another confirmation
    };
    dialogOpen = true;
    requestPendingOpenFile("/notes/first.md", openThenMaybe, isDialogOpen);
    requestPendingOpenFile("/notes/second.md", openThenMaybe, isDialogOpen);
    dialogOpen = false;
    await replayPendingOpenFiles(openThenMaybe, isDialogOpen);
    // first.md opened; the reopened dialog stopped the replay — second.md waits.
    expect(opened).toEqual(["/notes/first.md"]);
    dialogOpen = false;
    await replayPendingOpenFiles(openThenMaybe, isDialogOpen);
    expect(opened).toEqual(["/notes/first.md", "/notes/second.md"]);
  });

  it("a settle during a running replay does not interleave the order", async () => {
    const resolvers: Array<() => void> = [];
    const slowOpen = (path: string) =>
      new Promise<void>((resolve) => {
        opened.push(path);
        resolvers.push(resolve);
      });
    dialogOpen = true;
    requestPendingOpenFile("/notes/a.md", slowOpen, isDialogOpen);
    requestPendingOpenFile("/notes/b.md", slowOpen, isDialogOpen);
    dialogOpen = false;
    const first = replayPendingOpenFiles(slowOpen, isDialogOpen); // opens /a, parks
    const second = replayPendingOpenFiles(slowOpen, isDialogOpen); // joins the running replay
    expect(opened).toEqual(["/notes/a.md"]);
    resolvers[0]!();
    await Promise.resolve();
    await Promise.resolve();
    // The SAME loop drained /b in order — the joining call did not start a
    // second pass.
    expect(opened).toEqual(["/notes/a.md", "/notes/b.md"]);
    resolvers[1]!();
    await first;
    await second;
    expect(opened).toEqual(["/notes/a.md", "/notes/b.md"]);
  });

  it("enqueue alone queues without opening — and a later replay drains it", async () => {
    enqueuePendingOpenFile("/notes/direct.md");
    expect(opened).toEqual([]);
    dialogOpen = false;
    await replayPendingOpenFiles(open, isDialogOpen);
    expect(opened).toEqual(["/notes/direct.md"]);
  });

  // MRK-131 slice 2 fix round 1 F2 [replay-serialization] — the reviewer's
  // two probes as tests: a request arriving during a slow replay must not
  // overtake queued items (arrival order), and a concurrent replay call must
  // JOIN the running drain instead of returning "already done".
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("probe-replay-order-complete: a request during a slow replay waits its turn — exact arrival order", async () => {
    const resolvers: Array<() => void> = [];
    const slowOpen = (path: string) =>
      new Promise<void>((resolve) => {
        opened.push(path);
        resolvers.push(resolve);
      });
    // Two requests behind the dialog; the drain starts with a.md parked.
    dialogOpen = true;
    requestPendingOpenFile("/notes/a.md", slowOpen, isDialogOpen);
    requestPendingOpenFile("/notes/b.md", slowOpen, isDialogOpen);
    dialogOpen = false;
    const replay = replayPendingOpenFiles(slowOpen, isDialogOpen);
    expect(opened).toEqual(["/notes/a.md"]);
    // c.md arrives WHILE the drain runs, with NO dialog open — the pre-fix
    // code opened it immediately (overtaking b.md): [a, c, b].
    requestPendingOpenFile("/notes/c.md", slowOpen, isDialogOpen);
    expect(opened).toEqual(["/notes/a.md"]);
    resolvers[0]!();
    await tick();
    // Arrival order: b.md (queued first) goes before c.md.
    expect(opened).toEqual(["/notes/a.md", "/notes/b.md"]);
    resolvers[1]!();
    await tick();
    expect(opened).toEqual(["/notes/a.md", "/notes/b.md", "/notes/c.md"]);
    resolvers[2]!();
    await replay;
    expect(opened).toEqual(["/notes/a.md", "/notes/b.md", "/notes/c.md"]);
  });

  it("probe-replay-join: a concurrent replay call joins the drain — its promise settles only when the drain is done", async () => {
    const resolvers: Array<() => void> = [];
    const slowOpen = (path: string) =>
      new Promise<void>((resolve) => {
        opened.push(path);
        resolvers.push(resolve);
      });
    dialogOpen = true;
    requestPendingOpenFile("/notes/a.md", slowOpen, isDialogOpen);
    requestPendingOpenFile("/notes/b.md", slowOpen, isDialogOpen);
    dialogOpen = false;
    const first = replayPendingOpenFiles(slowOpen, isDialogOpen);
    let secondDone = false;
    const second = replayPendingOpenFiles(slowOpen, isDialogOpen)
      .then(() => { secondDone = true; });
    // The pre-fix code returned from the second call immediately while the
    // drain was still parked on a.md — the join must wait.
    expect(secondDone).toBe(false);
    expect(opened).toEqual(["/notes/a.md"]);
    resolvers[0]!();
    await tick();
    // The SAME drain took b.md — no second pass interleaved.
    expect(opened).toEqual(["/notes/a.md", "/notes/b.md"]);
    resolvers[1]!();
    await first;
    await second;
    expect(secondDone).toBe(true);
    expect(opened).toEqual(["/notes/a.md", "/notes/b.md"]);
  });
});
