// Keeps a copy of the unsaved text in the memory of the Rust process
// (src-tauri/src/unsaved_text.rs): the page can end by itself, and what it held
// would go with it. `unsaved-back.ts` gives it back to the page that comes next.
//
// The text can hold a password: it goes to that memory only, and neither it nor
// an error that could quote it is logged.

import { onCleanup } from "solid-js";
import { invoke } from "./chaos-invoke.ts";

const DELAY_MS = 500;
/** A text that changes without a pause is sent at the latest this long after the
 *  first change that was not. */
const LONGEST_WAIT_MS = 2_000;
/** Over this, in characters as below, it waits for the pause: building the message
 *  would be felt while typing. */
const NO_WAIT_LIMIT = 1_000_000;
/** In `localStorage`, with no text: the list has something of this page. Who clears
 *  the storage of the app wants a page that starts with nothing. */
const MARK_KEY = "markdraw-unsaved-kept";

/** The longest text of one tab, with the one it was typed over, in characters: a
 *  document of 5 MB. The page builds the whole message at once, and this one takes
 *  about 5 ms of the 16 ms between two frames. Over it, the tab is not kept. */
export const KEPT_LIMIT = 10_000_000;

export function hasKeptMark(): boolean {
  try {
    return localStorage.getItem(MARK_KEY) !== null;
  } catch {
    return false;
  }
}

/** Without it, only a reload that is not after an end gives nothing back. */
function setKeptMark(isOn: boolean): void {
  try {
    if (isOn === hasKeptMark()) return;
    if (isOn) localStorage.setItem(MARK_KEY, "1");
    else localStorage.removeItem(MARK_KEY);
  } catch {
    // Full or off.
  }
}

export interface Content {
  text: string;
  /** The text it was typed over. */
  base: string;
}

/** Where an unsaved text was. */
export interface Place {
  /** A drawing of a file keeps its change outside of the tab (drawing-files.ts). */
  kind: "file" | "draft" | "drawing";
  pane: number;
  /** Its place among the tabs of the pane. */
  index: number;
  active: boolean;
  mode: "edit" | "split" | "preview";
  tabId: string;
  rootId: string;
  /** Where the folder is, which may be closed. Empty for a draft. */
  rootPath: string;
  path: string;
  name: string;
  /** The person has not chosen between this text and the one of the disk. */
  held: boolean;
}

export interface KeptTab {
  key: string;
  place: Place;
  content: Content;
}

/** One unsaved text of this page. */
export interface UnsavedItem {
  /** With `id`, names the tab in this page. */
  owner: object;
  id: string;
  place: Place;
  /** Its text changed when one of these did. */
  stamp: readonly unknown[];
  /** How long its content is, when that is known without building it. */
  length?: number;
  /** Read only when it is sent. */
  content: () => Content;
}

interface Entry {
  key: string;
  /** Null for a text of an earlier page that is not in a tab yet. */
  item: UnsavedItem | null;
  place: Place;
  /** The stamp of the text the Rust side has. */
  sent: readonly unknown[] | null;
  /** The stamp of a text that is too long. */
  tooLong: readonly unknown[] | null;
  /** When its last change is old enough to be sent. */
  due: number;
  /** When it first changed after the last message that had it; null when it did not. */
  since: number | null;
  /** How long the last content that was built is. */
  length: number;
  /** The text of an earlier page, which the Rust side already has. */
  earlier?: KeptTab;
}

const isSame = (a: readonly unknown[] | null, b: readonly unknown[]) =>
  a !== null && a.length === b.length && a.every((value, at) => value === b[at]);

const isUnsent = ({ item, sent, tooLong }: Entry) =>
  (item ? !isSame(sent, item.stamp) && !isSame(tooLong, item.stamp) : sent === null);

export function createUnsavedKeeper() {
  /** Null until the list of the page before was read, and where nothing brings a
   *  page back: nothing is sent then. */
  let page: number | null = null;
  let entries: Entry[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** When a tab that only changed its place is told. */
  let moved = Infinity;
  let sending = false;
  let isOver = false;
  /** The last list without its texts. */
  let lastPlaces = "[]";

  /** Waits for the first text that is due. Each one has its own time: what is typed
   *  in one tab does not keep the text of another one waiting. */
  function schedule(): void {
    clearTimeout(timer);
    const due = Math.min(moved, ...entries.filter(isUnsent).map((entry) => entry.due));
    if (due !== Infinity && page !== null) timer = setTimeout(() => void send(), Math.max(0, due - Date.now()));
  }

  /** What the page has now that is not on the disk. `between`: a tab whose pane is
   *  changing its file; what is known about it stays. */
  function update(items: readonly UnsavedItem[], between: (item: UnsavedItem) => boolean): void {
    const now = Date.now();
    const isOf = (item: UnsavedItem) => (entry: Entry) => entry.item?.owner === item.owner && entry.item.id === item.id;
    const isHere = (entry: Entry) => items.some((item) => isOf(item)(entry));
    const next = entries.filter((entry) => entry.item === null || (between(entry.item) && !isHere(entry)));
    /** The entry of `item`. A tab that was renamed, or is in the other pane, has
     *  another id: it is the one with its very text whose tab is not there. */
    function entryOf(item: UnsavedItem): Entry | undefined {
      const own = entries.find(isOf(item));
      if (own && isSame(own.item!.stamp, item.stamp)) return own;
      return entries.find((entry) => entry.item?.place.kind === item.place.kind && isSame(entry.item.stamp, item.stamp)
        && !next.includes(entry) && !isHere(entry)) ?? own;
    }
    let isChanged = false;
    for (const item of items) {
      const known = entryOf(item);
      const entry: Entry = known ?? {
        key: crypto.randomUUID(), item, place: item.place, sent: null, tooLong: null, due: 0, since: null, length: 0,
      };
      if (entry.earlier) {
        // The tab has the very text that the earlier page sent.
        entry.sent = item.stamp;
        entry.earlier = undefined;
      } else if (!known || !isSame(known.item!.stamp, item.stamp)) {
        entry.since ??= now;
        const isLong = (item.length ?? entry.length) > NO_WAIT_LIMIT;
        entry.due = Math.min(now + DELAY_MS, isLong ? Infinity : entry.since + LONGEST_WAIT_MS);
        isChanged = true;
      }
      if (JSON.stringify(entry.place) !== JSON.stringify(item.place)) {
        // Under its old name, the text of a renamed file would be of no file.
        moved = Math.min(moved, known && !isOf(item)(known) ? now : now + DELAY_MS);
        isChanged = true;
      }
      Object.assign(entry, { item, place: item.place });
      next.push(entry);
    }
    // Saved, discarded or closed: it must not come back, so this does not wait.
    const gone = entries.filter((entry) => !next.includes(entry));
    const isGone = gone.length > 0;
    for (const { key, sent } of gone) {
      // Two tabs with one text became one, whose own copy is older.
      const same = sent && next.find((entry) => entry.item && !entry.earlier && isUnsent(entry) && isSame(sent, entry.item.stamp));
      if (same) Object.assign(same, { key, sent, since: null });
    }
    entries = next;
    if (isGone) void send();
    else if (isChanged) schedule();
  }

  /** The list for the Rust side: the text only of the tabs where it changed. */
  function message() {
    const now = Date.now();
    const marks: (() => void)[] = [];
    const tabs = entries.flatMap((entry) => {
      const { key, place, item, sent, earlier } = entry;
      if (!item) return [{ key, place, ...(sent ? {} : { content: earlier!.content }) }];
      const { stamp } = item;
      if (isSame(entry.tooLong, stamp)) return [];
      // Still being typed: the text from before stays, if there is one.
      if (isSame(sent, stamp) || entry.due > now) return sent ? [{ key, place }] : [];
      const content = item.content();
      entry.since = null;
      entry.length = content.text.length + content.base.length;
      if (entry.length > KEPT_LIMIT) {
        // Not the shorter text from before either: it is not what the person has.
        entry.sent = null;
        entry.tooLong = stamp;
        return [];
      }
      marks.push(() => { entry.sent = stamp; });
      return [{ key, place, content }];
    });
    return {
      tabs,
      hasText: marks.length > 0,
      places: JSON.stringify(tabs.map(({ key, place }) => [key, place])),
      sent: () => { for (const mark of marks) mark(); },
    };
  }

  /** The Rust side may have none of the texts. */
  function forgetSent(): void {
    lastPlaces = "";
    for (const entry of entries) entry.sent = null;
  }

  /** One list at a time: an older one can never arrive after a newer one, and
   *  bring back a text that was saved meanwhile. */
  async function send(): Promise<void> {
    if (page === null || sending || isOver) return;
    sending = true;
    try {
      let isRepeated = false;
      for (;;) {
        const next = message();
        moved = Infinity;
        if (!next.hasText && next.places === lastPlaces) break;
        setKeptMark(next.tabs.length > 0);
        const hasAll = await invoke<boolean>("unsaved_text_replace", { page, tabs: next.tabs });
        if (isOver) return;
        next.sent();
        lastPlaces = next.places;
        if (hasAll || isRepeated) continue;
        // It does not have a text that was left out: all of them go again.
        isRepeated = true;
        forgetSent();
      }
      schedule();
    } catch {
      // The error can quote the text. The next change sends everything.
      console.error("Failed to keep a copy of the unsaved text");
      clearTimeout(timer);
      forgetSent();
    } finally {
      sending = false;
    }
  }

  onCleanup(() => {
    isOver = true;
    clearTimeout(timer);
  });

  return {
    update,
    /** From now on the list is sent. `earlier` stays in it until each text is in a
     *  tab: this page can end too, before that. `isOther`: the Rust side still has a
     *  list that is not for this page. */
    start(thisPage: number, earlier: readonly KeptTab[], isOther = false): void {
      page = thisPage;
      entries = [
        ...earlier.map((tab): Entry => ({ key: tab.key, item: null, place: tab.place, sent: [], tooLong: null, due: 0, since: null, length: 0, earlier: tab })),
        ...entries,
      ];
      lastPlaces = isOther ? "" : JSON.stringify(earlier.map(({ key, place }) => [key, place]));
      if (isOther) void send();
      else schedule();
    },
    /** The text `key` of an earlier page is in the tab `id` of `owner` now. */
    adopt(key: string, owner: object, id: string): void {
      const entry = entries.find((each) => each.key === key);
      if (entry?.earlier) entry.item = { owner, id, place: entry.place, stamp: [], content: () => entry.earlier!.content };
    },
  };
}
