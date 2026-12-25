import { createEffect, onCleanup } from "solid-js";
import { effectivePaneEditorMode, type AppState } from "@markdraw/ui/composables/create-app-state.ts";
import type { PaneStore } from "@markdraw/ui/composables/create-pane-store.ts";
import type { OwnWrites } from "./external-reload.ts";
import { openCopiesWhere, type OpenCopy } from "./save-failure.ts";

const DELAY_MS = 1000;

/** The tab an autosave is about. It may be in the background by then. */
export interface AutosaveTarget {
  pane: PaneStore;
  tabId: string;
}

interface Waiting extends AutosaveTarget {
  text: string;
  saved: string;
  /** The tab is the one being edited, and how. */
  edited: string | null;
  timer?: ReturnType<typeof setTimeout>;
}

/** Saves the unsaved text of every tab one second after its last change, wherever
 *  the person is by then: another pane, another tab, or Preview (MRK-250). */
export function createFileAutosave(
  state: Pick<AppState, "paneManager">,
  save: (target: AutosaveTarget) => Promise<void>,
  reindex: (target: AutosaveTarget) => void,
  /** Records what each save writes (absolute path + content hash), so the
   *  watcher event that echoes it does not convert the document again. */
  echo?: { writes: OwnWrites; rootPath: (rootId: string | null) => string | undefined },
) {
  const waiting = new Set<Waiting>();

  /** The tabs with a text that is not saved. `save` leaves a draft alone. */
  const unsaved = () => openCopiesWhere(state.paneManager.panes(), () => true)
    .filter((copy) => copy.unsaved && !copy.inTransition);
  const isOf = ({ pane, tabId }: AutosaveTarget) => (copy: OpenCopy) => copy.pane === pane && copy.tab.id === tabId;

  function start(entry: Waiting): void {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      const target = { pane: entry.pane, tabId: entry.tabId };
      // Watcher reloads and undo can leave the buffer equal to the last save:
      // there is nothing to write.
      const copy = unsaved().find(isOf(target));
      if (!copy) return;
      // What this save writes: `save` takes the buffer in this same tick, before
      // it reads the disk. When it then writes nothing, because the file changed
      // elsewhere, the mark matches only a disk with this very text.
      const rootPath = echo?.rootPath(copy.tab.rootId);
      if (echo && rootPath) echo.writes.mark(`${rootPath}/${copy.tab.filePath}`, copy.text);
      void save(target).then(() => reindex(target));
    }, DELAY_MS);
  }

  createEffect(
    () => {
      const active = state.paneManager.activePane();
      // The mode the editor shows: plain text without a preview edits even while
      // the pane's stored mode is still "preview".
      const mode = effectivePaneEditorMode(active);
      const copies = unsaved().map((copy) => ({
        copy,
        edited: copy.pane === active && copy.tab.id === active.tabs.activeTabId() && mode !== "preview" ? mode : null,
      }));
      return copies;
    },
    (copies) => {
      const isNew = copies.filter(({ copy }) => ![...waiting].some((entry) => isOf(entry)(copy)));
      for (const entry of waiting) {
        if (copies.some(({ copy }) => isOf(entry)(copy))) continue;
        // Renamed, or moved to the other pane: the same text goes on waiting.
        const moved = isNew.findIndex(({ copy }) => copy.text === entry.text && copy.saved === entry.saved);
        if (moved >= 0) {
          const [{ copy }] = isNew.splice(moved, 1) as [(typeof isNew)[number]];
          Object.assign(entry, { pane: copy.pane, tabId: copy.tab.id });
          // A save asked under the old name was refused.
          if (!entry.timer) start(entry);
          continue;
        }
        clearTimeout(entry.timer);
        waiting.delete(entry);
      }
      for (const { copy, edited } of copies) {
        const { text, saved } = copy;
        const known = [...waiting].find((entry) => isOf(entry)(copy));
        const entry: Waiting = known ?? { pane: copy.pane, tabId: copy.tab.id, text, saved, edited };
        waiting.add(entry);
        const typed = !known || known.text !== text;
        // Not only a new text. A save that ended after an undo left the disk with
        // the text that was undone; and a text the disk refused is tried again
        // when the person comes back to it.
        const again = !entry.timer && (entry.saved !== saved || (edited !== null && entry.edited !== edited));
        Object.assign(entry, { text, saved, edited });
        if (typed || again) start(entry);
      }
    },
  );

  onCleanup(() => {
    for (const { timer } of waiting) clearTimeout(timer);
    waiting.clear();
  });
}
