// MRK-131 slice 2 F1 [open-file-event-dropped]: a second-instance file-open
// request (the `open-file` Tauri event, app.tsx) that arrives while a
// confirmation dialog is open must not be lost — the gate that keeps the
// dialog's tabs untouched would silently drop it. Requests are QUEUED here
// in arrival order and replayed when the dialog settles
// (confirm-dialog.tsx `onConfirmSettled`): one at a time, in order, while no
// dialog is open; if another confirmation opens mid-replay the remaining
// items wait for the next settle.

const queue: string[] = [];
/** The one running drain, shared by every concurrent replay call
 *  (MRK-131 slice 2 fix round 1 F2 [replay-serialization]). */
let draining: Promise<void> | null = null;

/** Queue an open request that arrived behind an open confirmation. */
export function enqueuePendingOpenFile(path: string): void {
  queue.push(path);
}

/** The `open-file` entry: a request with no confirmation open and no drain
 *  running opens at once (as today); one behind an open confirmation — or
 *  while a drain is running, even with no dialog open — is appended to the
 *  queue in arrival order (opening it immediately would overtake the items
 *  already queued; the running drain picks appended items up, it re-checks
 *  the queue). An empty payload does nothing (the listener's own guard). */
export function requestPendingOpenFile(
  path: string | null | undefined,
  open: (path: string) => unknown,
  isDialogOpen: () => boolean,
): void {
  if (!path) return;
  if (isDialogOpen() || draining) {
    enqueuePendingOpenFile(path);
    return;
  }
  void open(path);
}

/** Drain the queue through `open`, in order, while no dialog is open: one
 *  serialized drain, and concurrent replay calls SHARE its promise — the
 *  returned promise settles when the whole drain (including items appended
 *  after the call) has finished. A dialog opening mid-drain pauses it: the
 *  remaining items wait for the next settle. */
export function replayPendingOpenFiles(
  open: (path: string) => unknown,
  isDialogOpen: () => boolean,
): Promise<void> {
  if (draining) return draining;
  // The shared promise is assigned BEFORE the drain starts, so a reentrant
  // request (from inside `open`, say) joins instead of bypassing. It is kept
  // in a local too: a drain that finishes synchronously (empty queue, dialog
  // already open) resets `draining` before this function returns, and the
  // caller must still get a real promise (MRK-131 slice 2 review 3 F1).
  let finish!: () => void;
  const run = new Promise<void>((resolve) => { finish = resolve; });
  draining = run;
  void (async () => {
    try {
      while (queue.length > 0 && !isDialogOpen()) {
        const path = queue.shift()!;
        try {
          await open(path);
        } catch (error) {
          // One file that fails to open must not strand the ones behind it,
          // nor surface as an unhandled rejection: report it and go on.
          console.error("Failed to open a queued file:", path, error);
        }
      }
    } finally {
      draining = null;
      finish();
    }
  })();
  return run;
}
