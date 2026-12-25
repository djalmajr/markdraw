// The page of the app after its process ended too many times in a row (Linux,
// src-tauri/src/page_ends.rs): it opens without the saved tabs, since one of
// them may be what ends it, and tells which files were open.

import type { PersistedTabSession } from "@markdraw/core/tabs.ts";
import type { PaneStore, SessionRestore } from "@markdraw/ui/composables/create-pane-store.ts";
import { SCRATCH_ROOT_ID } from "./scratch.ts";

/** The name that `page_ends.rs` puts in the address. */
const SAFE_OPENING = "safe-opening";

/** Whether this page must open without the saved tabs. It is asked once: the
 *  mark leaves the address, so a reload of the page is a usual one. */
export function takeSafeOpening(): boolean {
  const url = new URL(location.href);
  if (!url.searchParams.has(SAFE_OPENING)) return false;
  url.searchParams.delete(SAFE_OPENING);
  history.replaceState(history.state, "", url);
  return true;
}

/** Takes the place of `createSessionRestore`: opens nothing, and keeps the saved
 *  tabs in every write of the session, so the next start has them. */
export function keepSessionClosed(pane: PaneStore): SessionRestore & { files: string[] } {
  const saved: PersistedTabSession | null = pane.tabs.getPersistedSession();
  pane.tabs.holdPendingSession(saved);
  const tabs = saved?.tabs ?? [];
  return {
    rootsChanged: () => null,
    settle: () => null,
    rootIds: () => [...new Set(tabs.map((tab) => tab.rootId))],
    // A draft was only in the page that ended: there is no file to open.
    files: tabs.filter((tab) => tab.filePath && tab.rootId !== SCRATCH_ROOT_ID).map((tab) => tab.filePath),
  };
}
