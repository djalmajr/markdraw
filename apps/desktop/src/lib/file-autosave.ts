import { createEffect, createSignal, onCleanup } from "solid-js";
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
  /** The place of its last edit among all of them. Going back to it is no edit. */
  order: number;
  /** Something keeps the text from being saved. */
  waits: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

/** Saves the unsaved text of every tab one second after its last change, wherever
 *  the person is by then: another pane, another tab, or Preview (MRK-250).
 *
 *  Two tabs can hold different unsaved texts of one file. Then only the one with
 *  the last keystroke is saved, whatever the person looks at (MRK-256); the other
 *  waits until that one has nothing unsaved, or is gone. A tab this never writes,
 *  because it waits for an answer or its folder is closed, makes no other wait. A
 *  text that waited, also for its folder to open, gets its second again, and `save` asks when it would replace
 *  what another tab saved. */
export function createFileAutosave(
  state: Pick<AppState, "paneManager">,
  save: (target: AutosaveTarget) => Promise<void>,
  reindex: (target: AutosaveTarget) => void,
  /** Records what each save writes (absolute path + content hash), so the
   *  watcher event that echoes it does not convert the document again. */
  echo?: { writes: OwnWrites; rootPath: (rootId: string | null) => string | undefined },
  /** Whether something else keeps a text from being saved now: a question about
   *  it, a file in the Trash, or a folder that is closed. `save` refuses it by itself; this one tells when
   *  that is over, so it reads signals. */
  isKept: (target: AutosaveTarget) => boolean = () => false,
  /** A tab with unsaved text is in the other pane now, with another id. */
  onMoved: (from: AutosaveTarget, to: AutosaveTarget) => void = () => {},
) {
  const waiting = new Set<Waiting>();
  let edits = 0;
  /** Changes with the order of a tab, or with the tab of an order: who shows something by it follows. */
  const [orders, setOrders] = createSignal(0);

  /** The tabs with a text that is not saved. `save` leaves a draft alone. */
  const unsaved = () => openCopiesWhere(state.paneManager.panes(), () => true)
    .filter((copy) => copy.unsaved && !copy.inTransition);
  /** The tabs whose pane still shows another file. */
  const inTransition = () => openCopiesWhere(state.paneManager.panes(), () => true).filter((copy) => copy.inTransition);
  const isOf = ({ pane, tabId }: AutosaveTarget) => (copy: OpenCopy) => copy.pane === pane && copy.tab.id === tabId;

  /** Undefined when the folder of the tab is closed: nothing saves that tab. */
  function placeOf({ tab }: OpenCopy): string | undefined {
    const rootPath = echo ? echo.rootPath(tab.rootId) : tab.rootId;
    return rootPath && `${rootPath}/${tab.filePath}`;
  }

  /** The place of the last keystroke of a tab with unsaved text, among all of them. */
  const orderAt = ({ pane, tabId }: AutosaveTarget) =>
    [...waiting].find((entry) => entry.pane === pane && entry.tabId === tabId)?.order ?? 0;
  const editOrder = (target: AutosaveTarget) => (orders(), orderAt(target));

  /** Does another tab have other text of the file, edited later, that will be
   *  saved? One that is held, or that came back from a page that ended, waits for
   *  the person, who may never answer. */
  function isBehind(copy: OpenCopy, copies: readonly OpenCopy[]): boolean {
    const orderOf = ({ pane, tab }: OpenCopy) => orderAt({ pane, tabId: tab.id });
    return copies.some((other) => !other.held && !other.asItCame && placeOf(other) === placeOf(copy) && other.text !== copy.text && orderOf(other) > orderOf(copy));
  }

  function start(entry: Waiting): void {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      const target = { pane: entry.pane, tabId: entry.tabId };
      // Watcher reloads and undo can leave the buffer equal to the last save:
      // there is nothing to write.
      const copies = unsaved();
      const copy = copies.find(isOf(target));
      if (!copy || isBehind(copy, copies)) return;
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
        kept: isKept({ pane: copy.pane, tabId: copy.tab.id }),
        edited: copy.pane === active && copy.tab.id === active.tabs.activeTabId() && mode !== "preview" ? mode : null,
      }));
      return { copies, between: inTransition() };
    },
    ({ copies, between }) => {
      const before = edits;
      let movedOne = false;
      const isNew = copies.filter(({ copy }) => ![...waiting].some((entry) => isOf(entry)(copy)));
      for (const entry of waiting) {
        if (copies.some(({ copy }) => isOf(entry)(copy))) continue;
        // Renamed, or moved to the other pane: the same text goes on waiting.
        const moved = isNew.findIndex(({ copy }) => copy.text === entry.text && copy.saved === entry.saved);
        if (moved >= 0) {
          const [{ copy }] = isNew.splice(moved, 1) as [(typeof isNew)[number]];
          const from = { pane: entry.pane, tabId: entry.tabId };
          Object.assign(entry, { pane: copy.pane, tabId: copy.tab.id });
          movedOne = true;
          if (from.pane !== copy.pane) onMoved(from, { pane: copy.pane, tabId: copy.tab.id });
          // A save asked under the old name was refused.
          if (!entry.timer) start(entry);
          continue;
        }
        clearTimeout(entry.timer);
        if (between.some(isOf(entry))) {
          // The person goes back to its tab. It keeps its place among the edits.
          entry.timer = undefined;
          entry.waits = true;
          continue;
        }
        waiting.delete(entry);
      }
      for (const { copy, edited, kept } of copies) {
        const { text, saved } = copy;
        const known = [...waiting].find((entry) => isOf(entry)(copy));
        const entry: Waiting = known ?? { pane: copy.pane, tabId: copy.tab.id, text, saved, edited, order: 0, waits: kept };
        waiting.add(entry);
        const typed = !known || known.text !== text;
        const returned = edited !== null && entry.edited !== edited;
        // Not only a new text. A save that ended after an undo left the disk with
        // the text that was undone; and a text the disk refused is tried again
        // when the person comes back to it.
        const again = !entry.timer && (entry.saved !== saved || returned);
        Object.assign(entry, { text, saved, edited });
        // One that came back was not typed in this page.
        if (typed && !copy.asItCame) entry.order = edits += 1;
        if (typed || again) start(entry);
      }
      for (const { copy, kept } of copies) {
        const entry = [...waiting].find((each) => isOf(each)(copy))!;
        const waits = kept || isBehind(copy, copies.map((each) => each.copy));
        if (entry.waits && !waits) start(entry);
        entry.waits = waits;
      }
      if (edits !== before || movedOne) setOrders((value) => value + 1);
    },
  );

  onCleanup(() => {
    for (const { timer } of waiting) clearTimeout(timer);
    waiting.clear();
  });

  return { editOrder };
}
