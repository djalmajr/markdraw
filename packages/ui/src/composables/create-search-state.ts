import { createSignal, untrack } from "solid-js";
import type { TabId } from "@markdraw/core/tabs.ts";

export interface SearchOptions {
  ignoreCase: boolean;
  ignoreDiacritics: boolean;
}

/** Where the current result is: an offset in the text of one document. */
export interface SearchPlace {
  /** The tab of that document. */
  key: TabId | null;
  offset: number;
}

/**
 * What the person asked one find bar for. It lives in the pane, because the
 * editor and the preview that show the bar come and go (MRK-78, MRK-117). It
 * keeps no text of a document, only the term and an offset.
 */
export interface SearchState {
  query: () => string;
  setQuery: (query: string) => void;
  options: () => SearchOptions;
  setOptions: (change: (options: SearchOptions) => SearchOptions) => void;
  /** Read when the results are found again, and never a reason to find them. */
  place: SearchPlace | null;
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
