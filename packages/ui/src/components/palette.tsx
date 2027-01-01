import { Show, createMemo, createSignal, createUniqueId, For, onSettled, createEffect } from "solid-js";
import type { JSX } from "@solidjs/web";
import { Portal } from "@solidjs/web";
import * as m from "@markdraw/i18n";
import { useLocale } from "@markdraw/i18n/solid";
import { isInputMethodKey } from "../lib/input-method.ts";
import { createPaletteFocus, keepTabInside, panelTabStops } from "./palette-focus.tsx";
import { Button } from "./ui/button.tsx";

export interface PaletteNoticeProps {
  text: string;
  /** Shows the button that opens a folder. */
  onOpenFolder?: () => void;
}

/** What a search says when there is nothing it could look in. */
export function PaletteNotice(props: PaletteNoticeProps) {
  return (
    <div class="quick-open-empty flex flex-col items-center gap-3">
      <span>{props.text}</span>
      <Show when={props.onOpenFolder}>
        <Button size="sm" variant="outline" onClick={() => props.onOpenFolder?.()}>
          {(useLocale(), m.menu_open_folder())}
        </Button>
      </Show>
    </div>
  );
}

export interface PaletteProps<T> {
  open: boolean;
  items: readonly T[];
  /**
   * Returns the visible, ordered subset of `items` for the current query.
   * Caller owns the ranking strategy — `QuickOpen` plugs in fuzzy file
   * matching, `CommandPalette` plugs in a substring filter, etc. The
   * returned array preserves the order the rows should render in.
   */
  filter: (query: string, items: readonly T[]) => readonly T[];
  /** Stable key per item — reactive identity for the active-row highlight. */
  getKey: (item: T) => string;
  /** Renders one row. `isActive` lets the caller add the focus class. */
  renderRow: (item: T, query: string, isActive: boolean) => JSX.Element;
  placeholder?: string;
  /** Shown when `items` is empty (workspace empty / no commands at all). */
  emptyItemsMessage?: string;
  /** Shown when `filter` returns nothing for a non-empty query. */
  emptyResultsMessage?: string;
  /** In the place of the list, whatever the query is. */
  notice?: PaletteNoticeProps;
  ariaLabel?: string;
  onSelect: (item: T) => void;
  onClose: () => void;
}

/**
 * Generic command-palette shell. Owns the modal lifecycle, the input,
 * the keyboard navigation, and the active-row highlight. Knows nothing
 * about file ranking, command shapes, or symbol navigation — each
 * caller supplies an item list, a filter, and a row renderer.
 *
 * The fuzzy file picker (`QuickOpen`), the action palette
 * (`CommandPalette`), and the heading palette (`SymbolPalette`) all
 * compose this primitive instead of duplicating the keyboard handler.
 */
export function Palette<T>(props: PaletteProps<T>) {
  const listId = createUniqueId();
  const [query, setQuery] = createSignal("");
  /** What is looked for: a space at the ends, often pasted, is no part of it. */
  const term = createMemo(() => query().trim());
  const [activeIndex, setActiveIndex] = createSignal(0);
  let inputRef: HTMLInputElement | undefined;
  let listRef: HTMLUListElement | undefined;

  const filtered = createMemo<readonly T[]>(() => {
    if (!props.open) return [];
    return props.filter(term(), props.items);
  });

  const focus = createPaletteFocus(() => props.open);

  function clear(): void {
    setQuery("");
    setActiveIndex(0);
    inputRef?.focus();
  }

  function choose(item: T): void {
    focus.leave();
    props.onSelect(item);
  }

  // Persist query + selection across open/close cycles. The user can
  // dismiss the palette (Esc, click outside, pick) and come back to
  // their previous filter — matches VS Code's Cmd+P behavior. The
  // initial focus is paired with `select()` so the first keystroke
  // either replaces the previous query (just type) or refines it
  // (press End / arrow keys to deselect first). The same when the notice gives
  // its place to the list: its button had the focus.
  createEffect(() => ({ open: props.open, notice: !!props.notice }), ({ open }) => {
    if (!open) return;
    queueMicrotask(() => {
      inputRef?.focus();
      inputRef?.select();
    });
  });

  // Clamp the active index when the result set shrinks (the user types
  // more characters and the matching set narrows).
  createEffect(
    () => {
      const length = filtered().length;
      const active = activeIndex();
      return active >= length ? Math.max(0, length - 1) : null;
    },
    (clamped) => {
      if (clamped !== null) setActiveIndex(clamped);
    },
  );

  // Auto-scroll the active row into view inside the list container.
  createEffect(
    () => ({ open: props.open, index: activeIndex() }),
    ({ open, index }) => {
      if (!open || !listRef) return;
      const target = listRef.querySelector<HTMLElement>(`[data-palette-index="${index}"]`);
      target?.scrollIntoView({ block: "nearest" });
    },
  );

  function handleKeyDown(event: KeyboardEvent) {
    if (isInputMethodKey(event)) return;
    const length = filtered().length;
    switch (event.key) {
      case "Escape":
        event.preventDefault();
        event.stopPropagation();
        props.onClose();
        break;
      case "ArrowDown":
        event.preventDefault();
        if (length > 0) setActiveIndex((i) => (i + 1) % length);
        break;
      case "ArrowUp":
        event.preventDefault();
        if (length > 0) setActiveIndex((i) => (i - 1 + length) % length);
        break;
      case "PageDown":
        event.preventDefault();
        if (length > 0) setActiveIndex((i) => Math.min(length - 1, i + 10));
        break;
      case "PageUp":
        event.preventDefault();
        if (length > 0) setActiveIndex((i) => Math.max(0, i - 10));
        break;
      case "Home":
        if (event.metaKey || event.ctrlKey) {
          event.preventDefault();
          setActiveIndex(0);
        }
        break;
      case "End":
        if (event.metaKey || event.ctrlKey) {
          event.preventDefault();
          if (length > 0) setActiveIndex(length - 1);
        }
        break;
      case "Enter": {
        event.preventDefault();
        const picked = filtered()[activeIndex()];
        if (picked !== undefined) choose(picked);
        break;
      }
    }
  }

  function handleBackdropClick(event: MouseEvent & { currentTarget: Element }) {
    if (event.target !== event.currentTarget) return;
    focus.pressedOutside(event);
    props.onClose();
  }

  // A document-level capture covers a drifted focus (a press on the backdrop
  // area). Esc closes; Tab goes round inside the panel.
  onSettled(() => {
    function global(event: KeyboardEvent) {
      if (!props.open) return;
      if (event.key === "Escape" && event.target !== inputRef) {
        event.preventDefault();
        props.onClose();
        return;
      }
      const panel = inputRef?.closest(".quick-open-panel");
      if (panel) keepTabInside(event, panel, panelTabStops(panel));
    }
    document.addEventListener("keydown", global, true);
    return () => document.removeEventListener("keydown", global, true);
  });

  return (
    <Show when={props.open}>
      <Portal>
        <div class="quick-open-backdrop" onMouseDown={handleBackdropClick}>
          <div class="quick-open-panel" role="dialog" aria-label={props.ariaLabel ?? (useLocale(), m.palette_title())}>
            <div class="quick-open-input-wrap">
              <input
                ref={inputRef}
                class="quick-open-input"
                type="text"
                placeholder={props.placeholder ?? (useLocale(), m.palette_filter_placeholder())}
                value={query()}
                role="combobox"
                aria-expanded={props.notice ? "false" : "true"}
                aria-controls={props.notice ? undefined : listId}
                aria-activedescendant={props.notice ? undefined : `${listId}-${activeIndex()}`}
                onInput={(event) => setQuery(event.currentTarget.value)}
                onKeyDown={handleKeyDown}
              />
              <Show when={query().length > 0}>
                <button
                  type="button"
                  class="quick-open-clear"
                  aria-label={(useLocale(), m.palette_clear())}
                  title={(useLocale(), m.palette_clear())}
                  onMouseDown={(event) => {
                    // Mousedown so the input doesn't lose focus before
                    // the click handler runs.
                    event.preventDefault();
                    clear();
                  }}
                  onClick={clear}
                >
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round">
                    <line x1="6" y1="6" x2="18" y2="18" />
                    <line x1="6" y1="18" x2="18" y2="6" />
                  </svg>
                </button>
              </Show>
            </div>
            <Show when={props.notice}>
              {(notice) => <PaletteNotice text={notice().text} onOpenFolder={notice().onOpenFolder} />}
            </Show>
            <Show when={!props.notice}>
              <ul
                ref={listRef}
                id={listId}
                class="quick-open-list"
                role="listbox"
              >
                <Show
                  when={filtered().length > 0}
                  fallback={
                    <li class="quick-open-empty">
                      {props.items.length === 0
                        ? (props.emptyItemsMessage ?? (useLocale(), m.palette_empty()))
                        : (props.emptyResultsMessage ?? (useLocale(), m.find_in_files_no_results()))}
                    </li>
                  }
                >
                  <For each={filtered() as T[]}>
                    {(item, index) => (
                      <li
                        id={`${listId}-${index()}`}
                        data-palette-index={index()}
                        data-palette-key={props.getKey(item)}
                        role="option"
                        aria-selected={index() === activeIndex() ? "true" : "false"}
                        class={["quick-open-row", { "quick-open-row-active": index() === activeIndex() }]}

                        onMouseDown={(event) => {
                          // Mousedown so we pick before the input loses focus
                          // and any blur handlers fire.
                          event.preventDefault();
                          choose(item);
                        }}
                        onMouseEnter={() => setActiveIndex(index())}
                      >
                        {props.renderRow(item, term(), index() === activeIndex())}
                      </li>
                    )}
                  </For>
                </Show>
              </ul>
            </Show>
          </div>
        </div>
      </Portal>
    </Show>
  );
}
