import { createSignal, onSettled, createEffect, Show, untrack } from "solid-js";
import { Portal } from "@solidjs/web";
import IconCaseSensitive from "~icons/lucide/case-sensitive";
import IconLanguages from "~icons/lucide/languages";
import * as m from "@markdraw/i18n";
import { useLocale } from "@markdraw/i18n/solid";
import {
  createSearchState,
  nearestResult,
  offsetAfterEdit,
  type SearchOptions,
  type SearchSourcePlace,
  type SearchState,
} from "../composables/create-search-state.ts";
import { findInApp } from "../lib/app-elements.ts";
import { isInputMethodKey } from "../lib/input-method.ts";

export type { SearchOptions } from "../composables/create-search-state.ts";

interface SearchOverlayProps {
  visible: boolean;
  /** The term, the options and the current result, kept by the host so that
   *  they outlive this bar. Without it they last as long as the bar does. */
  search?: SearchState;
  /** The document in `container`: another one starts at its first result. */
  documentKey?: string | null;
  /** Grows when the text in `container` changes. */
  contentVersion?: number;
  class?: string;
  placeholder?: string;
  container?: HTMLElement;
  portalHost?: HTMLElement;
  matchCount?: number;
  currentIndex?: number;
  onClose: () => void;
  onNext?: () => void;
  onPrev?: () => void;
  onSearchChange?: (query: string, options: SearchOptions) => void;
}

interface TextMatch {
  from: number;
  to: number;
}

function findScrollableAncestor(start: HTMLElement | null): HTMLElement | null {
  let node = start?.parentElement ?? null;
  while (node) {
    const style = window.getComputedStyle(node);
    const overflowY = style.overflowY;
    const canScroll = overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay";
    if (canScroll && node.scrollHeight > node.clientHeight + 1) {
      return node;
    }
    node = node.parentElement;
  }
  return null;
}

function getOffsetTopWithin(node: HTMLElement, ancestor: HTMLElement): number {
  let top = 0;
  let current: HTMLElement | null = node;

  while (current && current !== ancestor) {
    top += current.offsetTop;
    current = current.offsetParent as HTMLElement | null;
  }

  if (current === ancestor) return top;

  const nodeRect = node.getBoundingClientRect();
  const ancestorRect = ancestor.getBoundingClientRect();
  return nodeRect.top - ancestorRect.top + ancestor.scrollTop;
}

function normalizeWithMap(input: string, options: SearchOptions) {
  let normalized = "";
  const map: number[] = [];

  for (let index = 0; index < input.length; index += 1) {
    const char = input[index]!;
    let chunk = char;

    if (options.ignoreDiacritics) {
      chunk = chunk.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    }
    if (options.ignoreCase) {
      chunk = chunk.toLowerCase();
    }

    normalized += chunk;
    for (let i = 0; i < chunk.length; i += 1) {
      map.push(index);
    }
  }

  return { normalized, map };
}

export function findTextMatches(input: string, query: string, options: SearchOptions): TextMatch[] {
  if (!query) return [];

  const { normalized, map } = normalizeWithMap(input, options);
  const normalizedQuery = normalizeWithMap(query, options).normalized;
  if (!normalizedQuery) return [];

  const matches: TextMatch[] = [];
  let startAt = 0;
  while (startAt <= normalized.length) {
    const idx = normalized.indexOf(normalizedQuery, startAt);
    if (idx === -1) break;

    const from = map[idx] ?? 0;
    const afterIndex = idx + normalizedQuery.length;
    const to = afterIndex < map.length ? (map[afterIndex] ?? input.length) : input.length;
    matches.push({ from, to });

    // One result per match: the next one starts after this one, not inside it.
    startAt = idx + normalizedQuery.length;
  }

  return matches;
}

interface Word { from: number; text: string; to: number }

/** The words of a text and where each one is. */
function wordsOf(text: string, options: SearchOptions): Word[] {
  return Array.from(text.matchAll(/[\p{L}\p{M}\p{N}]+/gu), (found) => {
    let word = found[0];
    if (options.ignoreDiacritics) word = word.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    if (options.ignoreCase) word = word.toLowerCase();
    return { from: found.index, text: word, to: found.index + found[0].length };
  });
}

/** The addresses of a line, which the page does not show, as spaces: each word
 *  keeps its column. */
function withoutAddresses(line: string): string {
  return line.replace(/\]\([^)]*\)|\b(?:https?|link|xref|image|mailto):[^\s[\]]*/g, (address) => " ".repeat(address.length));
}

/** How many of `words` are in `among`, each one counted once. */
function shared(words: readonly Word[], among: readonly Word[]): number {
  const left = among.map((word) => word.text);
  return words.filter((word) => {
    const at = left.indexOf(word.text);
    if (at >= 0) left.splice(at, 1);
    return at >= 0;
  }).length;
}

/** How many words on each side tell an occurrence from the others. */
const WORDS_AROUND = 12;
/** What a block of the page is, for a line that is only the words looked for. */
const BLOCK = "p, li, h1, h2, h3, h4, h5, h6, td, th, dt, dd, figcaption, caption, summary";

/**
 * Which mark of the page is the occurrence that "Search in files…" chose
 * (MRK-419). The page has no line to point at, and it may hide some of the
 * occurrences, so none is told by its number: it is the one with the words of
 * the line before it and after it. That holds for a line of code, of a table
 * and of a paragraph written in many lines, where the block says more than the
 * line. Of two that are the same, and when the page does not show the one
 * chosen (a comment, the address of a link), it is the one nearest to the
 * place of the line. There is at least one mark.
 */
export function chooseSourceMark(
  marks: readonly HTMLElement[],
  offsets: readonly number[],
  text: string,
  source: SearchSourcePlace,
  options: SearchOptions,
): number {
  const near = source.fraction * text.length;
  const nearest = nearestResult(offsets, near);
  const line = withoutAddresses(source.lineText);
  const end = source.column + source.query.length;
  if (!line.slice(source.column, end).trim()) return nearest;
  const lineWords = wordsOf(line, options);
  const before = lineWords.filter((word) => word.to <= source.column).slice(-WORDS_AROUND);
  const after = lineWords.filter((word) => word.from >= end).slice(0, WORDS_AROUND);
  const around = before.length + after.length;

  const page = wordsOf(text, options);
  /** The first word of the page that ends after `offset`. */
  const wordAt = (offset: number): number => {
    let [low, high] = [0, page.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (page[middle]!.to <= offset) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  const scoreOf = (index: number): number => {
    if (around === 0) {
      const block = marks[index]!.closest(BLOCK)?.textContent ?? "";
      return wordsOf(block, options).length === lineWords.length ? 1 : 0;
    }
    const from = offsets[index]!;
    const first = wordAt(from);
    let next = wordAt(from + (marks[index]!.textContent ?? "").length);
    if (next < page.length && page[next]!.from < from + (marks[index]!.textContent ?? "").length) next += 1;
    return shared(before, page.slice(Math.max(0, first - before.length), first))
      + shared(after, page.slice(next, next + after.length));
  };

  let chosen = nearest;
  let best = 0;
  for (let index = 0; index < marks.length; index += 1) {
    const score = scoreOf(index);
    const isNearer = Math.abs(offsets[index]! - near) < Math.abs(offsets[chosen]! - near);
    if (score > best || (score === best && score > 0 && isNearer)) [best, chosen] = [score, index];
  }
  // Fewer than half of the words: the page does not show that line.
  return best * 2 >= Math.max(around, 1) ? chosen : nearest;
}

export function SearchOverlay(props: SearchOverlayProps) {
  const ownSearch = createSearchState();
  const search = () => props.search ?? ownSearch;
  const query = () => search().query();
  const options = () => search().options();

  const [internalMatchCount, setInternalMatchCount] = createSignal(0);
  const [internalCurrentIndex, setInternalCurrentIndex] = createSignal(0);
  const [externalMatchCount, setExternalMatchCount] = createSignal(0);
  const [externalCurrentIndex, setExternalCurrentIndex] = createSignal(0);

  let inputRef: HTMLInputElement | undefined;
  let marks: HTMLElement[] = [];
  /** Where each mark starts in `searchedText`. */
  let markOffsets: number[] = [];
  let searchedText = "";
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;

  const useExternalEngine = () => !!props.onSearchChange;

  function clearHighlights() {
    for (const mark of marks) {
      const parent = mark.parentNode;
      if (parent) {
        parent.replaceChild(document.createTextNode(mark.textContent || ""), mark);
        parent.normalize();
      }
    }
    marks = [];
    markOffsets = [];
    searchedText = "";
    setInternalMatchCount(0);
    setInternalCurrentIndex(0);
  }

  function documentKey(): string | null {
    return untrack(() => props.documentKey) ?? null;
  }

  function goToMark(index: number, scroll = true) {
    setInternalCurrentIndex(index);
    untrack(search).place = { key: documentKey(), offset: markOffsets[index]! };
    activateMark(index, scroll);
  }

  function activateMark(index: number, scroll = true) {
    for (const mark of marks) {
      mark.classList.remove("search-active");
    }
    if (marks[index]) {
      const target = marks[index]!;
      target.classList.add("search-active");
      if (!scroll) return;

      const explicitHost = props.container?.closest(".content") as HTMLElement | null;
      const scrollHost = explicitHost ?? findScrollableAncestor(target);
      if (scrollHost) {
        const targetTop = getOffsetTopWithin(target, scrollHost);
        const desiredTop = targetTop - (scrollHost.clientHeight * 0.35);
        scrollHost.scrollTo({ top: Math.max(0, desiredTop), behavior: "smooth" });
      } else {
        target.scrollIntoView({ block: "center", behavior: "smooth" });
      }
    }
  }

  /** The text that a search looks in, in the order of the document. */
  function searchableText(container: HTMLElement): Text[] {
    const walker = document.createTreeWalker(
      container,
      NodeFilter.SHOW_TEXT,
      {
        acceptNode(node) {
          const parent = node.parentElement;
          if (!parent) return NodeFilter.FILTER_REJECT;
          // The drawing that only the paper shows is a second copy of the diagram.
          if (parent.closest(".search-overlay, .print-diagram")) return NodeFilter.FILTER_REJECT;
          if (parent.tagName === "SCRIPT" || parent.tagName === "STYLE") return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        },
      },
    );
    const textNodes: Text[] = [];
    let node: Node | null;
    while ((node = walker.nextNode())) textNodes.push(node as Text);
    return textNodes;
  }

  /** Where the current result is now, when its own text is still there: only
   *  other parts of the document changed, such as diagrams that were drawn. */
  function currentOffset(container: HTMLElement): number | undefined {
    const mark = marks[untrack(internalCurrentIndex)];
    if (!mark || !container.contains(mark)) return undefined;
    let offset = 0;
    for (const node of searchableText(container)) {
      if (mark.contains(node)) return offset;
      offset += node.data.length;
    }
    return undefined;
  }

  /** `fromFirst`: the person asked for something else, so the first result is
   *  the current one. Else the current one stays the nearest to where it was. */
  function highlightMatches(
    container: HTMLElement, currentQuery: string, currentOptions: SearchOptions, fromFirst: boolean,
  ) {
    const textBefore = searchedText;
    const stillAt = currentOffset(container);
    clearHighlights();
    if (!currentQuery) return;

    const textNodes = searchableText(container);
    const nextMarks: HTMLElement[] = [];
    const nextOffsets: number[] = [];
    let text = "";
    for (const textNode of textNodes) {
      const content = textNode.textContent || "";
      const start = text.length;
      text += content;
      const ranges = findTextMatches(content, currentQuery, currentOptions);
      if (ranges.length === 0) continue;

      const fragment = document.createDocumentFragment();
      let cursor = 0;

      for (const range of ranges) {
        if (range.from > cursor) {
          fragment.appendChild(document.createTextNode(content.slice(cursor, range.from)));
        }

        const mark = document.createElement("mark");
        mark.className = "search-highlight";
        mark.textContent = content.slice(range.from, range.to);
        fragment.appendChild(mark);
        nextMarks.push(mark);
        nextOffsets.push(start + range.from);
        cursor = range.to;
      }

      if (cursor < content.length) {
        fragment.appendChild(document.createTextNode(content.slice(cursor)));
      }

      textNode.parentNode?.replaceChild(fragment, textNode);
    }

    marks = nextMarks;
    markOffsets = nextOffsets;
    searchedText = text;
    setInternalMatchCount(nextMarks.length);
    const place = untrack(search).place;
    // What "Search in files…" chose (MRK-419). It is used once, by the first page
    // that has the words: a diagram may still bring them.
    const chosen = place?.key === documentKey() && place.source?.query === currentQuery ? place.source : undefined;
    if (chosen && nextMarks.length > 0) {
      goToMark(chooseSourceMark(nextMarks, nextOffsets, text, chosen, currentOptions));
      return;
    }
    const offset = !fromFirst && place && place.key === documentKey()
      ? stillAt ?? offsetAfterEdit(textBefore || text, text, place.offset)
      : 0;
    if (nextMarks.length > 0) goToMark(nearestResult(nextOffsets, offset), fromFirst);
    // No result now: the next text may have one again, near the same place.
    else if (place) untrack(search).place = { key: documentKey(), offset, source: chosen };
  }

  function goNext() {
    if (props.onNext) {
      props.onNext();
      const count = externalMatchCount();
      if (count > 0) {
        setExternalCurrentIndex((prev) => (prev + 1) % count);
      }
      queueMicrotask(() => inputRef?.focus());
      return;
    }
    if (internalMatchCount() === 0) return;
    const next = (internalCurrentIndex() + 1) % internalMatchCount();
    goToMark(next);
    queueMicrotask(() => inputRef?.focus());
  }

  function goPrev() {
    if (props.onPrev) {
      props.onPrev();
      const count = externalMatchCount();
      if (count > 0) {
        setExternalCurrentIndex((prev) => (prev - 1 + count) % count);
      }
      queueMicrotask(() => inputRef?.focus());
      return;
    }
    if (internalMatchCount() === 0) return;
    const prev = (internalCurrentIndex() - 1 + internalMatchCount()) % internalMatchCount();
    goToMark(prev);
    queueMicrotask(() => inputRef?.focus());
  }

  function handleKeyDown(e: KeyboardEvent) {
    // The key belongs to the text being composed, or a layer on top took it.
    if (isInputMethodKey(e) || e.defaultPrevented) return;
    if (e.key === "Escape") {
      // "Add to chat", an enlarged image or a diagram is over the bar: it is its key.
      if (findInApp(document, '.selection-popover, [aria-modal="true"]')) return;
      e.preventDefault();
      e.stopPropagation();
      props.onClose();
    } else if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      if (e.shiftKey) {
        goPrev();
      } else {
        goNext();
      }
    }
  }

  function toggleIgnoreCase() {
    search().setOptions((prev) => ({ ...prev, ignoreCase: !prev.ignoreCase }));
  }

  function toggleIgnoreDiacritics() {
    search().setOptions((prev) => ({ ...prev, ignoreDiacritics: !prev.ignoreDiacritics }));
  }

  createEffect(() => props.visible, (visible) => {
    if (!visible) return;
    queueMicrotask(() => inputRef?.focus());
  });

  let observedHost: HTMLElement | undefined;
  let pendingSelection: { start: number; end: number } | null = null;

  // Read during Show's `when` evaluation, i.e. before the old DOM is replaced.
  function portalTarget(): HTMLElement | undefined {
    const host = props.portalHost;
    if (host !== observedHost) {
      if (inputRef && document.activeElement === inputRef) {
        pendingSelection = {
          start: inputRef.selectionStart ?? inputRef.value.length,
          end: inputRef.selectionEnd ?? inputRef.value.length,
        };
      }
      observedHost = host;
    }
    return host;
  }

  createEffect(() => props.portalHost, () => {
    const selection = pendingSelection;
    if (!selection) return;
    pendingSelection = null;
    queueMicrotask(() => {
      const input = inputRef;
      if (!input) return;
      input.focus();
      input.setSelectionRange(selection.start, selection.end);
    });
  });

  createEffect(
    () => ({ count: props.matchCount ?? 0, index: props.currentIndex ?? 0 }),
    ({ count, index }) => {
      setExternalMatchCount(count);
      setExternalCurrentIndex(index);
    },
  );

  /** The person asked for something else, and its results are not shown yet: the
   *  document can still be on its way. */
  let askedAnew = false;
  createEffect(
    () => ({
      visible: props.visible,
      search: search(),
      key: props.documentKey ?? null,
      version: props.contentVersion,
      query: query(),
      options: options(),
      external: useExternalEngine(),
      container: props.container,
    }),
    ({ visible, search: currentSearch, key, query: currentQuery, options: currentOptions, external, container }, previous) => {
      clearTimeout(debounceTimer);
      if (!visible) {
        askedAnew = false;
        clearHighlights();
        return;
      }

      if (external) {
        props.onSearchChange?.(currentQuery, currentOptions);
        return;
      }

      // A bar that comes back with its pane, another document and a new text
      // keep the scroll: the tab's restored position or the target of a link.
      const sameSearch = previous !== undefined && previous.search === currentSearch;
      if (sameSearch && key !== previous.key) askedAnew = false;
      else if (sameSearch && (!previous.visible || currentQuery !== previous.query || currentOptions !== previous.options)) {
        askedAnew = true;
      }

      if (container !== previous?.container || key !== previous?.key || !container) clearHighlights();
      if (!container) return;

      debounceTimer = setTimeout(() => {
        const fromFirst = askedAnew;
        askedAnew = false;
        highlightMatches(container, currentQuery, currentOptions, fromFirst);
      }, 120);
    },
  );

  onSettled(() => () => {
    clearTimeout(debounceTimer);
    clearHighlights();
  });

  const displayMatchCount = () => (useExternalEngine() ? externalMatchCount() : internalMatchCount());
  const displayCurrentIndex = () => (useExternalEngine() ? externalCurrentIndex() : internalCurrentIndex());

  const overlay = () => (
    <div class={`search-overlay search-overlay-inline ${props.class ?? ""} ${props.visible ? "" : "search-overlay-hidden"}`}>
      <input
        class="search-input"
        placeholder={props.placeholder ?? (useLocale(), m.search_page_placeholder())}
        ref={inputRef}
        type="text"
        value={query()}
        onInput={(e) => search().setQuery(e.currentTarget.value)}
        onKeyDown={handleKeyDown}
      />
      <button
        class={["search-option-btn", { "search-option-btn-active": options().ignoreCase }]}
        aria-pressed={options().ignoreCase ? "true" : "false"}
        aria-label={(useLocale(), m.search_ignore_case())}
        title={(useLocale(), m.search_ignore_case())}
        onClick={toggleIgnoreCase}
      >
        <IconCaseSensitive width={13} height={13} />
      </button>
      <button
        class={["search-option-btn", { "search-option-btn-active": options().ignoreDiacritics }]}
        aria-pressed={options().ignoreDiacritics ? "true" : "false"}
        aria-label={(useLocale(), m.search_ignore_accents())}
        title={(useLocale(), m.search_ignore_accents())}
        onClick={toggleIgnoreDiacritics}
      >
        <IconLanguages width={13} height={13} />
      </button>
      <span class="search-count">
        {displayMatchCount() > 0 ? `${displayCurrentIndex() + 1}/${displayMatchCount()}` : "0/0"}
      </span>
      <button class="search-nav-btn" aria-label={(useLocale(), m.search_previous())} onClick={goPrev}>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="18 15 12 9 6 15" /></svg>
      </button>
      <button class="search-nav-btn" aria-label={(useLocale(), m.search_next())} onClick={goNext}>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9" /></svg>
      </button>
      <button class="search-nav-btn" aria-label={(useLocale(), m.about_close())} onClick={props.onClose}>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
      </button>
    </div>
  );

  return (
    <Show when={portalTarget()} fallback={overlay()}>
      {(host) => <Portal mount={host()}>{overlay()}</Portal>}
    </Show>
  );
}
