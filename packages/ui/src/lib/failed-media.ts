import type { PaneStore } from "../composables/create-pane-store.ts";

/**
 * The panes whose media viewer shows an error right now. The viewer knows of
 * the error, and the file loader gets the click that asks for the open file
 * again; this is what one tells the other. It is about the screen, not about
 * the file: the mark goes when the viewer leaves the file that failed.
 */
const failed = new WeakSet<PaneStore>();

export function setMediaFailed(pane: PaneStore, value: boolean): void {
  if (value) failed.add(pane);
  else failed.delete(pane);
}

export function hasMediaFailed(pane: PaneStore): boolean {
  return failed.has(pane);
}
