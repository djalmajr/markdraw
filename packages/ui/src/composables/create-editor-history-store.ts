// Per-tab undo history for the Editor (MRK-126 stage 1).
//
// Undo history belongs to a tab's document, not to the mounted view: a tab
// switch, a preview-slot recycle or a pane teardown destroys the CodeMirror
// view, and a fresh view starts with a fresh history — the user's edits stop
// being undoable while a naive "record every swap" alternative drags the
// previous file's text into Undo (MRK-75; the archived attempt of this card
// failed on exactly that). The host owns one pane-scoped map of these
// entries; the Editor saves the outgoing document's serialized state under
// the key the view ACTUALLY holds and restores the incoming document's when
// its lineage still matches.
//
// Key = (pane store identity, tab id): a history never crosses panes or
// twins — two panes can hold the same file with independent buffers, and
// the tab id (`root::path[#N]`, core/tabs.ts) is document identity per tab
// instance. The host prunes entries against each pane's live tab ids
// (the `prunePublished` precedent in create-app-state.ts), so a closed tab,
// a recycled preview slot or a record renamed away drops its history and
// reopening starts fresh.
//
// In-memory only: history survives Editor unmount within the host's
// lifetime (tab swaps, media round trips), not app restarts.

import { untrack } from "solid-js";
import type { EditorState } from "@codemirror/state";
import type { PaneStore } from "./create-pane-store.ts";

/** `EditorState.toJSON({ history: historyField })`: document text, selection
 *  and the undo history together — a history is only valid against the
 *  document it was recorded on, so all three travel as one unit. */
export type SerializedEditorState = ReturnType<EditorState["toJSON"]>;

export interface EditorHistoryEntry {
  /** The tab's saved content at save time. On restore the host compares it
   *  with the tab's current saved content: equal → the entry holds the
   *  document's own buffer (an unsaved edit legitimately differs from the
   *  saved content and must win); different → the content changed while the
   *  view was away (the disk won) and the entry is dropped, the document
   *  starts fresh with an empty history. */
  lineage: string;
  /** The serialized state installed back into the view. */
  json: SerializedEditorState;
}

/** Pane-bound undo-history handle handed to one Editor (MRK-126). All three
 *  operations are no-ops when the entry is absent or its tab closed. */
export interface EditorHistory {
  save(tabId: string, entry: EditorHistoryEntry): void;
  load(tabId: string): EditorHistoryEntry | undefined;
  drop(tabId: string): void;
}

export interface EditorHistoryStore {
  /** The handle of one pane's entries, for the Editor mounted in it. */
  forPane(pane: PaneStore): EditorHistory;
  /** Drop every entry of a pane (its pane left the layout — collapse). */
  dropPane(pane: PaneStore): void;
  /** Drop the entries whose tab id is not in `liveTabIds`. */
  prunePane(pane: PaneStore, liveTabIds: ReadonlySet<string>): void;
  /** Move the entry of `oldTabId` to `newTabId` within one pane (a rename:
   *  the tab keeps its document, only its id changes). A no-op when the
   *  pane holds no entry for `oldTabId`. No liveness check: the old id is
   *  expected to be dead — the prune is what drops records that leave the
   *  tab list without a rekey. */
  rekeyPane(pane: PaneStore, oldTabId: string, newTabId: string): void;
  /** Move the entry of `oldTabId` from one pane to another under `newTabId`
   *  (a move to the other pane: the history follows the tab, and the source
   *  keeps no entry for it). A no-op when the source holds no entry. */
  transferPane(from: PaneStore, to: PaneStore, oldTabId: string, newTabId: string): void;
}

export function createEditorHistoryStore(): EditorHistoryStore {
  const panes = new WeakMap<PaneStore, Map<string, EditorHistoryEntry>>();
  return {
    forPane(pane) {
      return {
        save(tabId, entry) {
          // A late save after the tab closed must not re-seed its entry
          // (MRK-126 case 5): the pane's live tab list is the liveness
          // authority. The read is untracked — the callers are effects and
          // cleanups, and the tab list must not become their dependency.
          if (!untrack(() => pane.tabs.getTab(tabId))) return;
          let map = panes.get(pane);
          if (!map) panes.set(pane, (map = new Map()));
          map.set(tabId, entry);
        },
        load(tabId) {
          return panes.get(pane)?.get(tabId);
        },
        drop(tabId) {
          panes.get(pane)?.delete(tabId);
        },
      };
    },
    dropPane(pane) {
      panes.delete(pane);
    },
    prunePane(pane, liveTabIds) {
      const map = panes.get(pane);
      if (!map) return;
      for (const tabId of Array.from(map.keys())) {
        if (!liveTabIds.has(tabId)) map.delete(tabId);
      }
    },
    rekeyPane(pane, oldTabId, newTabId) {
      const map = panes.get(pane);
      const entry = map?.get(oldTabId);
      if (!map || !entry || oldTabId === newTabId) return;
      map.delete(oldTabId);
      map.set(newTabId, entry);
    },
    transferPane(from, to, oldTabId, newTabId) {
      const source = panes.get(from);
      const entry = source?.get(oldTabId);
      if (!source || !entry || from === to) return;
      source.delete(oldTabId);
      let target = panes.get(to);
      if (!target) panes.set(to, (target = new Map()));
      target.set(newTabId, entry);
    },
  };
}