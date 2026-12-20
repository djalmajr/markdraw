// MRK-131 slice 2 F1 [open-file-event-dropped]: a second-instance file-open
// request (the `open-file` Tauri event, app.tsx) that arrives while a
// confirmation dialog is open must not be lost — the gate that keeps the
// dialog's tabs untouched would silently drop it. Requests are QUEUED here
// in arrival order and replayed when the dialog settles
// (confirm-dialog.tsx `onConfirmSettled`): one at a time, in order, while no
// dialog is open; if another confirmation opens mid-replay the remaining
// items wait for the next settle.

const queue: string[] = [];
let replaying = false;

/** Queue an open request that arrived behind an open confirmation. */
export function enqueuePendingOpenFile(path: string): void {
  queue.push(path);
}

/** The `open-file` entry: a request with no confirmation open opens at once
 *  (as today); one behind an open confirmation is queued in arrival order.
 *  An empty payload does nothing (the listener's own guard). */
export function requestPendingOpenFile(
  path: string | null | undefined,
  open: (path: string) => unknown,
  isDialogOpen: () => boolean,
): void {
  if (!path) return;
  if (isDialogOpen()) {
    enqueuePendingOpenFile(path);
    return;
  }
  void open(path);
}

/** Drain the queue through `open`, in order, while no dialog is open. One
 *  replay runs at a time — a settle during a running replay joins it (the
 *  loop re-checks the queue), so two settles never interleave the order —
 *  and a dialog opening mid-replay stops it: the remaining items wait for
 *  the next settle. */
export async function replayPendingOpenFiles(
  open: (path: string) => unknown,
  isDialogOpen: () => boolean,
): Promise<void> {
  if (replaying) return;
  replaying = true;
  try {
    while (queue.length > 0 && !isDialogOpen()) {
      const path = queue.shift()!;
      await open(path);
    }
  } finally {
    replaying = false;
  }
}
