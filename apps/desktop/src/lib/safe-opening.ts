// The page of the app after its process ended too many times in a row
// (src-tauri/src/page_rule.rs): it opens without the saved tabs, since one of
// them may be what ends it, and tells which files were open. On Linux the
// mark runs before the page's scripts; on Windows and macOS it is a query
// of the address (`__markdraw_safe` in `page_rule.rs`).

import { createEffect } from "solid-js";
import { makeTabId, type PersistedTabSession } from "@markdraw/core/tabs.ts";
import type { PaneStore, SessionRestore } from "@markdraw/ui/composables/create-pane-store.ts";
import { SCRATCH_ROOT_ID } from "./scratch.ts";

/** `page_ends.rs` sets it before any script of the page. */
type Marked = typeof globalThis & { __MARKDRAW_SAFE_OPENING__?: boolean };

/** Whether this page must open without the saved tabs. It is asked once. */
export function takeSafeOpening(): boolean {
  const marked = globalThis as Marked;
  const safe = marked.__MARKDRAW_SAFE_OPENING__ === true;
  delete marked.__MARKDRAW_SAFE_OPENING__;
  if (safe) return true;
  // Windows and macOS: the address carries the mark. Drop it at once, so a
  // load of this address is a usual one again.
  const params = new URLSearchParams(globalThis.location.search);
  if (params.get("__markdraw_safe") !== "1") return false;
  params.delete("__markdraw_safe");
  const query = params.toString();
  globalThis.history.replaceState(
    null, "", globalThis.location.pathname + (query ? `?${query}` : "") + globalThis.location.hash,
  );
  return true;
}

type SavedTab = PersistedTabSession["tabs"][number];
const isSameFile = (a: Pick<SavedTab, "rootId" | "filePath">, b: Pick<SavedTab, "rootId" | "filePath">) =>
  a.rootId === b.rootId && a.filePath === b.filePath;

/** Takes the place of `createSessionRestore`: opens nothing, and keeps the saved
 *  tabs in every write of the session, so the next start has them. */
export function keepSessionClosed(pane: PaneStore): SessionRestore & { files: SavedTab[] } {
  const tabs = pane.tabs.getPersistedSession()?.tabs ?? [];
  pane.keepClosed(pane.tabs.getPersistedSession());
  // One the person opens for good is an ordinary tab from then on: closed, or
  // dragged to the other pane, it must not come back here too. A temporary tab
  // gives its place to the next file, so it does not count.
  createEffect(
    () => pane.tabs.tabs().filter((tab) => tab.isPinned),
    (open) => {
      const kept = pane.keptClosed();
      const left = kept?.tabs.filter((tab) => !open.some((other) => isSameFile(tab, other)));
      if (kept && left && left.length < kept.tabs.length) pane.keepClosed({ ...kept, tabs: left });
    },
  );
  return {
    rootsChanged: () => null,
    settle: () => null,
    rootIds: () => [...new Set(tabs.map((tab) => tab.rootId))],
    // A draft was only in the page that ended: there is no file to open.
    files: tabs.filter((tab) => tab.filePath && tab.rootId !== SCRATCH_ROOT_ID),
  };
}

/** The saved tabs that `pane` keeps closed follow a rename or a move. */
export function keepMovedTabsClosed(
  pane: PaneStore,
  placeAfter: (tab: SavedTab) => { newRootId: string; path: string } | undefined,
): void {
  const kept = pane.keptClosed();
  if (!kept) return;
  let { activeTabId } = kept;
  const tabs = kept.tabs.map((tab) => {
    const place = placeAfter(tab);
    if (!place) return tab;
    const id = makeTabId(place.newRootId, place.path);
    if (activeTabId === tab.id) activeTabId = id;
    return { ...tab, id, rootId: place.newRootId, filePath: place.path, fileName: place.path.slice(place.path.lastIndexOf("/") + 1) };
  });
  pane.keepClosed({ tabs, activeTabId });
  pane.tabs.persistSession();
}
