import { createSignal, untrack } from "solid-js";
import type { TabId } from "@markdraw/core/tabs.ts";

export interface SearchOptions {
  ignoreCase: boolean;
  ignoreDiacritics: boolean;
}

/**
 * What "Search in files…" chose, of the document on the screen. The words of
 * `lineText` around `column` tell which occurrence of the page it is, and
 * `fraction`, how far into the document the line is, tells apart two that are
 * the same. Used by one search of the bar.
 */
export interface SearchSourcePlace {
  line: number;
  column: number;
  lineText: string;
  query: string;
  fraction: number;
}

/** Where the current result is: an offset in the text of one document. */
export interface SearchPlace {
  /** The tab of that document. */
  key: TabId | null;
  offset: number;
  /** A choice from "Search in files…" that the bar has not used yet (MRK-419). */
  source?: SearchSourcePlace;
}

/**
 * One result of "Search in files…" chosen for a document shown in Preview:
 * where it is in the source, and how the search that found it was asked. It
 * travels to the pane that opens the document, which turns it into a search of
 * that document's preview bar (MRK-419).
 */
export interface FindInFilesJump {
  rootId: string;
  path: string;
  /** Line of the source, counted from 0, as the search answers it. */
  line: number;
  /** Column of the occurrence in that line, counted from 0. */
  column: number;
  lineText: string;
  query: string;
  caseSensitive: boolean;
}

/**
 * What the person asked one find bar for. It lives in the pane, because the
 * editor and the preview that show the bar come and go (MRK-78, MRK-117) and
 * because the bar is of its pane alone (MRK-73): the open flag, the term, the
 * options and the position all travel with the pane and with no other. It
 * keeps no text of a document, only the term and an offset.
 */
export interface SearchState {
  query: () => string;
  setQuery: (query: string) => void;
  options: () => SearchOptions;
  setOptions: (change: (options: SearchOptions) => SearchOptions) => void;
  /** Read when the results are found again, and never a reason to find them. */
  place: SearchPlace | null;
  /** Whether the bar of this search is open in the pane that holds the state.
   *  Per-pane, like the term: opening the bar of one pane never opens the bar
   *  of the other (MRK-73). */
  open: () => boolean;
  setOpen: (value: boolean | ((prev: boolean) => boolean)) => void;
  /** Grows on each request to open this bar and focus its field. The bar of a
   *  pane opens on the request of that pane alone, so the menu, the shortcut
   *  and the toolbar button of a pane ask the bar of that pane (MRK-73). */
  trigger: () => number;
  setTrigger: (value: number | ((prev: number) => number)) => void;
  /** Asks this bar to open with its field focused, without closing another. */
  request: () => void;
  /** The document the term was typed over, by the id of its tab. The term can be
   *  text of it, and it stays when the pane shows another one. Null without a
   *  term: the search is then of no document in particular. */
  document: () => TabId | null;
  /** The document of the tab `from` is the one of the tab `to` now. True when the
   *  term is of it. */
  follow: (from: TabId, to: TabId) => boolean;
  /** Forgets what is of a document that does not stay. True when the term was of
   *  one, and so nothing of the search is left. */
  forget: (stays: (document: TabId | null) => boolean) => boolean;
  /** Nothing of the search stays. */
  clear: () => void;
}

const DEFAULT_OPTIONS: SearchOptions = { ignoreCase: true, ignoreDiacritics: true };

/** `shownDocument`: the tab of the document on the screen. */
export function createSearchState(shownDocument: () => TabId | null = () => null): SearchState {
  const [query, setQuery] = createSignal("");
  const [options, setOptions] = createSignal<SearchOptions>(DEFAULT_OPTIONS);
  const [open, setOpen] = createSignal(false);
  const [trigger, setTrigger] = createSignal(0);
  let document: TabId | null = null;
  const state: SearchState = {
    query,
    setQuery: (next) => {
      document = next ? untrack(shownDocument) : null;
      setQuery(next);
    },
    options,
    setOptions: (change) => { setOptions(change); },
    place: null,
    open,
    setOpen,
    trigger,
    setTrigger,
    request: () => {
      setOpen(true);
      setTrigger((value) => value + 1);
    },
    document: () => document,
    follow: (from, to) => {
      if (state.place?.key === from) state.place = { ...state.place, key: to };
      if (document !== from) return false;
      document = to;
      return true;
    },
    forget: (stays) => {
      if (!stays(document)) {
        state.clear();
        return true;
      }
      // A term of another document, looked for in this one.
      if (state.place && !stays(state.place.key)) state.place = null;
      return false;
    },
    clear: () => {
      setQuery("");
      setOptions(DEFAULT_OPTIONS);
      setOpen(false);
      state.place = null;
      document = null;
    },
  };
  return state;
}

/** The result nearest to `offset`, the first one when two are as near.
 *  `starts` goes up. */
export function nearestResult(starts: readonly number[], offset: number): number {
  let nearest = 0;
  for (let index = 1; index < starts.length; index += 1) {
    if (Math.abs(starts[index]! - offset) >= Math.abs(starts[nearest]! - offset)) break;
    nearest = index;
  }
  return nearest;
}

/** Where `offset` of the text `before` is in the text `after`: an edit moves
 *  what comes after it, and leaves the rest. */
export function offsetAfterEdit(before: string, after: string, offset: number): number {
  const shortest = Math.min(before.length, after.length);
  let start = 0;
  while (start < shortest && before[start] === after[start]) start += 1;
  if (offset < start) return offset;
  let tail = 0;
  while (tail < shortest - start && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail += 1;
  if (offset >= before.length - tail) return offset + after.length - before.length;
  return start;
}
