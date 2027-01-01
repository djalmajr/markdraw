import { For, Show, createEffect, createMemo, createSignal, createUniqueId, flush, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";
import IconCopy from "~icons/lucide/copy";
import IconHistory from "~icons/lucide/history";
import IconSearch from "~icons/lucide/search";
import IconArchive from "~icons/lucide/archive";
import IconArchiveRestore from "~icons/lucide/archive-restore";
import IconTrash from "~icons/lucide/trash-2";
import IconEllipsis from "~icons/lucide/ellipsis";
import * as m from "@markdraw/i18n";
import { useLocale } from "@markdraw/i18n/solid";
import { groupChatSessions, searchChatSessions } from "@markdraw/core/ai-chat-sessions.ts";
import { findInApp } from "../lib/app-elements.ts";
import { isInputMethodKey } from "../lib/input-method.ts";
import type { AiChatSessionMeta } from "../composables/create-ai-chat-sessions.ts";
import { ContextMenuTrigger } from "./ui/context-menu.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.tsx";

export interface ChatHistoryMenuProps {
  /** Every session (open + closed + archived). */
  items: AiChatSessionMeta[];
  activeId: string | null;
  /** Localized label for untitled chats. */
  defaultTitle: string;
  /** Injected for tests; defaults to the wall clock. */
  now?: () => number;
  onActivate: (id: string) => void;
  onArchive: (id: string) => void;
  /** Can ask first. Settles when the chat is deleted, or when it stays. */
  onDelete: (id: string) => void | Promise<void>;
  /** Duplicate the session into a new chat. The row action renders only when
   *  this is provided. */
  onForkSession?: (id: string) => void;
  onRestore: (id: string) => void;
}

/** The place of the focus in the list: a conversation, and which of its two
 *  buttons. */
interface FocusSpot {
  id: string;
  more: boolean;
}

const OPEN = ".rp-history-row-open";
const MORE = ".rp-history-row-menu";

/**
 * The chat-history dropdown: a searchable list grouped into Today / Earlier /
 * Archived, with per-row archive·restore·delete. Uses a `Popover` (not a menu)
 * so it can host a focusable search input. A row holds two buttons, so this is
 * a list, and not a `listbox`. Pure presentational — the grouping/search logic
 * comes from `@markdraw/core`.
 */
export function ChatHistoryMenu(props: ChatHistoryMenuProps): JSX.Element {
  const [open, setOpen] = createSignal(false);
  const [query, setQuery] = createSignal("");
  const [asking, setAsking] = createSignal(false);
  const labelId = createUniqueId();
  let search: HTMLInputElement | undefined;
  let list: HTMLDivElement | undefined;

  const [menuOpen, setMenuOpen] = createSignal(false);
  const [menuId, setMenuId] = createSignal("");
  /** When each conversation was last active as the menu of a row opened. */
  const [heldDates, setHeldDates] = createSignal<Map<string, number>>(new Map());

  const label = (s: AiChatSessionMeta): string => s.title || props.defaultTitle;

  // A reply that ends moves its row, and the menu of a row closes when the row
  // moves: while one is open, the rows stay where they are.
  const items = createMemo(() =>
    menuOpen()
      ? props.items.map((s) => ({ ...s, lastActiveAt: heldDates().get(s.id) ?? s.lastActiveAt }))
      : props.items,
  );

  const groups = createMemo(() => {
    const now = props.now?.() ?? Date.now();
    const g = groupChatSessions(searchChatSessions(items(), query(), label), now);
    return [
      { id: "today", label: m.ai_history_today, rows: g.today },
      { id: "earlier", label: m.ai_history_earlier, rows: [...g.yesterday, ...g.previous7Days, ...g.older] },
      { id: "archived", label: m.ai_history_archived, rows: g.archived },
    ].filter((group) => group.rows.length > 0);
  });
  /** The conversations of every group, in the order of the screen. */
  const order = createMemo(() => groups().flatMap((group) => group.rows.map((s) => s.id)));

  // ── Focus ────────────────────────────────────────────────────────────────
  const rowOf = (id: string | undefined): HTMLElement | undefined =>
    [...(list?.querySelectorAll<HTMLElement>("[data-chat-id]") ?? [])].find((el) => el.dataset.chatId === id);

  function buttonAt(spot: FocusSpot): HTMLElement | undefined {
    return rowOf(spot.id)?.querySelector<HTMLElement>(spot.more ? MORE : OPEN) ?? undefined;
  }

  function focusSpot(): FocusSpot | null {
    const focused = document.activeElement;
    const row = focused?.closest<HTMLElement>("[data-chat-id]");
    if (!focused || !row || !list?.contains(row)) return null;
    return { id: row.dataset.chatId!, more: focused.matches(MORE) };
  }

  /** The row that took the place of `id`, which left the list `before`; the
   *  search when there is none. */
  function placeOf(id: string, before: string[]): HTMLElement | undefined {
    const at = before.indexOf(id);
    const next = [before[at + 1], before[at - 1], untrack(order)[0]].find((other) => other !== undefined && rowOf(other));
    return rowOf(next)?.querySelector<HTMLElement>(OPEN) ?? search;
  }

  // ── The menu of a row ────────────────────────────────────────────────────
  // One menu for the whole list, outside of the rows: a popup renders where it
  // is written, and its clicks and keys would act on the row (MRK-57).
  const [commanded, setCommanded] = createSignal(false);
  /** The order of the list when the row of the menu left it. */
  let leftFrom: string[] | null = null;
  let openedAt: FocusSpot | null = null;

  /** The conversation of the menu. After a command it stays as it was, or
   *  "Archive" would turn into "Restore" while the menu fades out. */
  const menuChat = createMemo<AiChatSessionMeta | undefined>((shown) =>
    commanded() ? shown : (props.items.find((s) => s.id === menuId()) ?? shown),
  );

  function onMenuOpenChange(next: boolean): void {
    if (next) {
      openedAt = focusSpot();
      leftFrom = null;
      setCommanded(false);
      setHeldDates(new Map(props.items.map((s) => [s.id, s.lastActiveAt])));
    }
    setMenuOpen(next);
  }

  /** Runs a command of the menu. `leaves`: it takes the row from its group. */
  function command(run: (id: string) => void, leaves: boolean): void {
    const before = order();
    setCommanded(true);
    run(menuId());
    flush();
    if (leaves) leftFrom = before;
  }

  /** "Delete" can ask first, in a dialog that is not a part of this popup: the
   *  history stays open below it and takes the focus back after the answer. */
  async function remove(): Promise<void> {
    const id = menuId();
    const before = order();
    setCommanded(true);
    setAsking(true);
    try {
      const answer = props.onDelete(id);
      flush();
      if (!rowOf(id)) leftFrom = before;
      await answer;
      flush();
      if (list?.isConnected && !leftFrom) {
        (buttonAt(openedAt ?? { id, more: false }) ?? placeOf(id, before))?.focus();
      }
    } finally {
      // The press that answered can still be on its way, and it is outside.
      setTimeout(() => setAsking(false));
    }
  }

  function focusAfterMenu(): HTMLElement | "trigger" {
    if (leftFrom) return placeOf(menuId(), leftFrom) ?? "trigger";
    return buttonAt(openedAt ?? { id: menuId(), more: false }) ?? "trigger";
  }

  // A row that changes place or leaves takes the focus with it, and the page
  // then gives it to nobody. The compute half still sees the list as it was.
  createEffect(
    () => ({ ids: order(), menuOf: menuOpen() ? menuId() : null, spot: focusSpot() }),
    ({ ids, menuOf, spot }, before) => {
      // The menu closes by itself when the button that opened it leaves.
      if (menuOf !== null && !ids.includes(menuOf)) leftFrom = before?.ids ?? ids;
      const focused = document.activeElement;
      if (!spot || (focused && focused !== document.body)) return;
      (buttonAt(spot) ?? placeOf(spot.id, before?.ids ?? ids))?.focus();
    },
  );

  // ── Opening a conversation ───────────────────────────────────────────────
  let opened = false;

  function onOpenChange(next: boolean): void {
    if (next) {
      opened = false;
      setQuery("");
    }
    setOpen(next);
  }

  function activate(id: string): void {
    opened = true;
    props.onActivate(id);
    setOpen(false);
  }

  const focusAfterHistory = (): HTMLElement | "trigger" =>
    (opened && findInApp(document, ".ai-panel .ai-composer-input")) || "trigger";

  // ── Keys ─────────────────────────────────────────────────────────────────
  const focusRow = (id: string | undefined): void => rowOf(id)?.querySelector<HTMLElement>(OPEN)?.focus();

  function onSearchKeyDown(e: KeyboardEvent): void {
    if (isInputMethodKey(e) || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      focusRow(order()[0]);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const first = order()[0];
      if (query().trim() && first !== undefined) activate(first);
    }
  }

  function onRowKeyDown(e: KeyboardEvent, id: string): void {
    if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key.length === 1 && e.key !== " ") {
      e.preventDefault();
      setQuery(query() + e.key);
      search?.focus();
      return;
    }
    // The key of an accent, or of an input method: what it writes comes after,
    // to the field that has the focus then.
    if (e.key === "Dead" || e.key === "Process" || e.keyCode === 229) {
      search?.focus();
      return;
    }
    // Not every web engine sends `contextmenu` for the keys of a menu.
    const menuKey = e.shiftKey ? e.key === "F10" : e.key === "ContextMenu" || e.key === "ArrowRight";
    if (menuKey) {
      e.preventDefault();
      rowOf(id)?.querySelector<HTMLElement>(MORE)?.click();
      return;
    }
    // The other arrows on "More options" open its menu.
    if (e.shiftKey || (e.target as HTMLElement).closest(MORE)) return;
    const ids = order();
    const at = ids.indexOf(id);
    if (e.key === "ArrowDown") focusRow(ids[at + 1]);
    else if (e.key === "ArrowUp" && at === 0) search?.focus();
    else if (e.key === "ArrowUp") focusRow(ids[at - 1]);
    else if (e.key === "Home") focusRow(ids[0]);
    else if (e.key === "End") focusRow(ids.at(-1));
    else return;
    e.preventDefault();
  }

  const Row = (p: { s: AiChatSessionMeta }): JSX.Element => (
    <ContextMenuTrigger
      as="li"
      class={["rp-history-row", { "rp-history-row-active": p.s.id === props.activeId }]}
      data-chat-id={p.s.id}
      payload={p.s.id}
      onKeyDown={(e: KeyboardEvent) => onRowKeyDown(e, p.s.id)}
    >
      <button
        type="button"
        class="rp-history-row-open"
        aria-current={p.s.id === props.activeId ? "true" : undefined}
        onClick={() => activate(p.s.id)}
      >
        {label(p.s)}
      </button>
      <DropdownMenuTrigger
        as="button"
        class="rp-history-row-menu"
        payload={p.s.id}
        aria-label={(useLocale(), `${m.ai_more_options()}: ${label(p.s)}`)}
      >
        <IconEllipsis width={14} height={14} />
      </DropdownMenuTrigger>
    </ContextMenuTrigger>
  );

  return (
    <Popover open={open()} onOpenChange={onOpenChange} dismissible={!asking()} placement="bottom-end">
      <PopoverTrigger
        as="button"
        class="rp-icon-btn"
        title={(useLocale(), m.ai_history())}
        aria-label={(useLocale(), m.ai_history())}
      >
        <IconHistory width={15} height={15} />
      </PopoverTrigger>
      <PopoverContent class="rp-history" aria-label={(useLocale(), m.ai_history())} finalFocus={focusAfterHistory}>
        <div class="rp-history-search">
          <IconSearch width={14} height={14} />
          <input
            ref={(el) => (search = el)}
            type="text"
            aria-label={(useLocale(), m.ai_history_search())}
            placeholder={(useLocale(), m.ai_history_search())}
            value={query()}
            onInput={(e) => setQuery(e.currentTarget.value)}
            onKeyDown={onSearchKeyDown}
          />
        </div>
        <DropdownMenu onOpenChange={onMenuOpenChange} onPayloadChange={setMenuId}>
          <div class="rp-history-list" ref={(el) => (list = el)}>
            <For each={groups()} keyed={(group) => group.id}>
              {(group) => (
                <>
                  <div class="rp-history-group-label" id={`${labelId}-${group().id}`}>
                    {(useLocale(), group().label())}
                  </div>
                  <ul role="list" aria-labelledby={`${labelId}-${group().id}`}>
                    <For each={group().rows} keyed={(s) => s.id}>
                      {(s) => <Row s={s()} />}
                    </For>
                  </ul>
                </>
              )}
            </For>
            <Show when={groups().length === 0}>
              <p class="rp-history-empty">
                {(useLocale(), props.items.length === 0 ? m.ai_history_empty() : m.ai_history_no_match())}
              </p>
            </Show>
          </div>
          <DropdownMenuContent finalFocus={focusAfterMenu}>
            <Show when={props.onForkSession}>
              <DropdownMenuItem onSelect={() => command((id) => props.onForkSession?.(id), false)}>
                <IconCopy width={14} height={14} />
                <span class="flex-1">{(useLocale(), m.chat_fork())}</span>
              </DropdownMenuItem>
            </Show>
            <Show
              when={menuChat()?.isArchived}
              fallback={
                <DropdownMenuItem onSelect={() => command(props.onArchive, true)}>
                  <IconArchive width={14} height={14} />
                  <span class="flex-1">{(useLocale(), m.ai_chat_archive())}</span>
                </DropdownMenuItem>
              }
            >
              <DropdownMenuItem onSelect={() => command(props.onRestore, true)}>
                <IconArchiveRestore width={14} height={14} />
                <span class="flex-1">{(useLocale(), m.ai_chat_restore())}</span>
              </DropdownMenuItem>
            </Show>
            <DropdownMenuSeparator />
            <DropdownMenuItem class="rp-history-delete" onSelect={() => void remove()}>
              <IconTrash width={14} height={14} />
              <span class="flex-1">{(useLocale(), m.ai_chat_delete())}</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </PopoverContent>
    </Popover>
  );
}
