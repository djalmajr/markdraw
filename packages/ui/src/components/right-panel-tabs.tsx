import { For, Show, createMemo, createSignal, createEffect, onCleanup, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";
import { PointerSensor } from "@dnd-kit/dom";
import { closestInApp, findInApp } from "../lib/app-elements.ts";
import { isInputMethodKey } from "../lib/input-method.ts";
import { useDragOperation, useDraggable, useDroppable } from "../lib/dnd/index.ts";
import IconCircleQuestionMark from "~icons/lucide/circle-question-mark";
import IconPin from "~icons/lucide/pin";
import IconPlus from "~icons/lucide/plus";
import IconEllipsis from "~icons/lucide/ellipsis";
import IconX from "~icons/lucide/x";
import IconCheck from "~icons/lucide/check";
import IconChevronLeft from "~icons/lucide/chevron-left";
import IconChevronRight from "~icons/lucide/chevron-right";
import * as m from "@markdraw/i18n";
import { useLocale } from "@markdraw/i18n/solid";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "./ui/context-menu.tsx";
import { documentKeyboardTarget, moveFocus } from "./palette-focus.tsx";

const SCROLL_STEP = 150;

export interface RightPanelTab {
  /** "toc" | "backlinks" (special panes) or a chat session id. */
  id: string;
  kind: "toc" | "backlinks" | "chat";
  /** Chat title (specials derive their label from `kind`). */
  title: string;
  /** Chat only — drives the activity dot on inactive tabs. */
  streaming?: boolean;
  /** Chat only — a request of it waits for the decision of the person. */
  awaitingDecision?: boolean;
  /** Pinned tabs sort left, show a pin glyph, and resist bulk close. */
  pinned?: boolean;
}

export interface RightPanelOverflowItem {
  id: string;
  label: string;
  checked?: boolean;
  separatorBefore?: boolean;
  /** Optional trailing count (e.g. the backlinks count on References). */
  count?: number;
  onSelect: () => void;
}

export interface RightPanelTabsProps {
  /** Ordered (pinned-first) strip tabs. */
  tabs: RightPanelTab[];
  /** Encoded active id: "toc" | "backlinks" | "chat:<id>" | "". */
  activeId: string;
  /** Emits the encoded id when a strip tab is clicked. */
  onSelect: (encodedId: string) => void;
  /** Close one tab (encoded id). */
  onClose: (encodedId: string) => void;
  onCloseOthers: (encodedId: string) => void;
  onCloseToRight: (encodedId: string) => void;
  onCloseAll: () => void;
  onTogglePin: (encodedId: string) => void;
  // Chat-only actions (by session id).
  onRenameChat?: (id: string, title: string) => void;
  onExportChat?: (id: string) => void;
  onArchiveChat?: (id: string) => void;
  onDeleteChat?: (id: string) => void;
  onNewChat?: () => void;
  /** "…" overflow contents (host-built so they reflect the active tab). */
  overflowItems: RightPanelOverflowItem[];
  /** The history dropdown trigger+content, rendered in the actions cluster. */
  historySlot?: JSX.Element;
  /** False when the panel is hidden (the strip stays mounted behind a class).
   *  A hiding with the keyboard inside the strip hands it to the document. */
  visible?: boolean;
}

const encode = (tab: RightPanelTab): string => (tab.kind === "chat" ? `chat:${tab.id}` : tab.id);

/** Where the insertion line renders during a strip drag, mirroring
 *  reorderRightPanelTab's REAL semantics so the preview never lies:
 *  same group → before the hovered tab when moving left, after it when
 *  moving right; CROSS-group hovers clamp to the pinned/unpinned boundary
 *  (a drag never changes pin status), so the line moves to the boundary
 *  tab instead of the hovered one. Returns null when nothing would move. */
export function rpDropIndicator(
  tabs: readonly RightPanelTab[],
  sourceEncoded: string | null,
  hoverEncoded: string | null,
): { encoded: string; side: "after" | "before" } | null {
  if (!sourceEncoded || !hoverEncoded || sourceEncoded === hoverEncoded) return null;
  const sourceIdx = tabs.findIndex((t) => encode(t) === sourceEncoded);
  const hoverIdx = tabs.findIndex((t) => encode(t) === hoverEncoded);
  if (sourceIdx === -1 || hoverIdx === -1) return null;
  const source = tabs[sourceIdx];
  const hover = tabs[hoverIdx];
  if (!source || !hover) return null;
  if (!!source.pinned === !!hover.pinned) {
    return { encoded: hoverEncoded, side: sourceIdx > hoverIdx ? "before" : "after" };
  }
  if (source.pinned) {
    // Pinned dragged over the unpinned region → lands at the END of the
    // pinned group: line after the last pinned tab.
    const lastPinned = [...tabs].reverse().find((t) => t.pinned);
    return lastPinned ? { encoded: encode(lastPinned), side: "after" } : null;
  }
  // Unpinned dragged over the pinned region → lands at the START of the
  // unpinned group: line before the first unpinned tab.
  const firstUnpinned = tabs.find((t) => !t.pinned);
  return firstUnpinned ? { encoded: encode(firstUnpinned), side: "before" } : null;
}

// Namespaced dnd ids so right-panel tab drags never collide with the editor
// tab ("tab::"), pane drop-zone ("pane::") or workspace-root ("root::")
// namespaces — the from* parsers are mutually exclusive by prefix.
const RP_TAB_DND_PREFIX = "rp-tab::";

/** Build the dnd id for a strip tab from its ENCODED id
 *  ("toc" | "backlinks" | "chat:<id>"). */
export function toRpTabDndId(encodedId: string): string {
  return `${RP_TAB_DND_PREFIX}${encodedId}`;
}

/** Parse a right-panel-tab dnd id back into the encoded tab id. Returns null
 *  for any other namespace (editor tabs, pane drop zones, workspace roots),
 *  so the AppShell-level DragDropProvider can route rp-tab drops safely. */
export function fromRpTabDndId(dndId: unknown): string | null {
  if (typeof dndId !== "string") return null;
  if (!dndId.startsWith(RP_TAB_DND_PREFIX)) return null;
  return dndId.slice(RP_TAB_DND_PREFIX.length);
}

// MRK-417 — the keyboard of a panel tab that closes must land somewhere. What
// the strip on the screen offers the host; it registers while on the screen.
let handOffKeyboard: (() => void) | null = null;

/** Where the keyboard of a panel tab goes after it left by a way the strip does
 *  not see — the "Delete" of a chat, whose question holds the keyboard while it
 *  is open (MRK-417). It moves nothing: it lands the keyboard, when nobody holds
 *  it, on the tab that fronts now, or on the document of the pane in use. */
export function restorePanelKeyboard(): void {
  handOffKeyboard?.();
}

/**
 * The unified right-panel tab strip. All tabs (the openable Outline / References
 * specials and N chat tabs) render uniformly: pinned-first, each with a
 * right-click context menu (Pin/Unpin, Close, Close others/to the right/all, and
 * for chats Export / Rename / Archive / Delete) and inline rename. The `+` (new
 * chat), history and "…" overflow controls live on the right. Purely
 * presentational — all state arrives via props.
 */
export function RightPanelTabs(props: RightPanelTabsProps): JSX.Element {
  const [hasOverflow, setHasOverflow] = createSignal(false);
  const [canScrollLeft, setCanScrollLeft] = createSignal(false);
  const [canScrollRight, setCanScrollRight] = createSignal(false);
  // The chat session id currently being renamed inline, or null.
  const [editingId, setEditingId] = createSignal<string | null>(null);
  const [draft, setDraft] = createSignal("");
  let listRef: HTMLDivElement | undefined;

  // ── MRK-417: a closing of the strip does not leave the keyboard on the page ──
  // The strip remembers the element of itself that had the keyboard last. What
  // takes that element out of the screen — a closing of its tab, a hiding of the
  // panel — owes the keyboard a place: the tab that fronts now, or the document
  // of the pane in use when the strip is gone — the same target of a palette
  // closing. The field of a chat that comes to the front does not keep a
  // keyboard that a closing left without an owner (S7); who holds it elsewhere,
  // writing, keeps it (S4).
  let hadFocus: HTMLElement | null = null;
  const isVisible = () => props.visible !== false;
  const keyboardIsNowhere = (): boolean => {
    const active = document.activeElement;
    if (!active || active === document.body || !active.isConnected) return true;
    // Hiding the panel takes the keyboard out of a strip behind `display: none`.
    return !isVisible() && !!listRef?.contains(active);
  };
  // A question asked first (the dialog of a deletion) or a menu holds the
  // keyboard until it leaves the screen: the hand-off waits for it, no fixed
  // time. A menu says it here because a right-click puts the keyboard on the
  // row before opening it: the debt of that row must survive the menu.
  const keyboardIsAsked = (): boolean =>
    !!findInApp(document, '[role="dialog"], [role="alertdialog"], [role="menu"]');
  const frontTab = (): HTMLElement | null =>
    isVisible() && listRef?.isConnected && props.activeId
      ? listRef.querySelector<HTMLElement>(`[data-rp-tab="${CSS.escape(props.activeId)}"]`)
      : null;

  /** `owed` is what had the keyboard when the tab closed or the panel hid. */
  function handOff(owed: HTMLElement, attempt = 0): void {
    if (keyboardIsAsked()) {
      // What holds the keyboard is still on the screen; the check runs again
      // once it leaves, up to ~1s (the pattern of `focusComposerAfterMenusClose`).
      if (attempt < 60) requestAnimationFrame(() => handOff(owed, attempt + 1));
      return;
    }
    // A chat coming to the front focuses its field; that answer to the mounting
    // does not outlive a closing that left the keyboard without an owner (S7).
    const composerTook = (document.activeElement as HTMLElement | null)?.classList.contains("ai-composer-input");
    // Somebody took the keyboard on purpose: nothing is owed.
    if (!keyboardIsNowhere() && !composerTook) return;
    // A closing that is answered instead of carried out (the "Cancel" of the
    // question) leaves the tab on the screen: the keyboard goes back to it, as
    // the question took it from it. Only a tab that is gone yields the place to
    // the one that now fronts, or to the document when the strip itself is gone.
    const place = owed.isConnected && isVisible() ? owed : frontTab();
    moveFocus(() => place ?? documentKeyboardTarget());
  }

  function trackFocusIn(event: FocusEvent): void {
    const target = event.target;
    if (target instanceof HTMLElement && listRef?.contains(target)) {
      hadFocus = target; // the keyboard is where it was put: the debt is paid.
      return;
    }
    // The keyboard is in another place now, also when what had it is gone (the
    // field of a "Rename" that Escape closed). A question or a menu gives it back.
    if (!keyboardIsAsked()) hadFocus = null;
  }
  document.addEventListener("focusin", trackFocusIn);

  /** What the strip owes is taken once: a place chosen after it is not undone. */
  function settleDebt(): void {
    const owed = hadFocus;
    hadFocus = null;
    if (owed) queueMicrotask(() => handOff(owed));
  }

  handOffKeyboard = settleDebt;
  onCleanup(() => {
    document.removeEventListener("focusin", trackFocusIn);
    if (handOffKeyboard === settleDebt) handOffKeyboard = null;
  });

  // A close settles the strip: when the element that had the keyboard left with
  // the tab, the keyboard goes with it, once the strip shows the tab of the front.
  createEffect(
    () => [props.tabs, props.activeId] as const,
    () => {
      if (!hadFocus?.isConnected) settleDebt();
    },
  );

  // The panel hid with the keyboard inside the strip: the document of the pane
  // in use takes it. In the browser the hiding already moved the focus out; the
  // hand-off owes it the same place a closing gives.
  let wasVisible = isVisible();
  createEffect(
    () => isVisible(),
    (visible) => {
      if (wasVisible && !visible) settleDebt();
      wasVisible = visible;
    },
  );

  function updateScrollState(): void {
    if (!listRef) return;
    const { scrollLeft, scrollWidth, clientWidth } = listRef;
    setHasOverflow(scrollWidth > clientWidth + 1);
    setCanScrollLeft(scrollLeft > 0);
    setCanScrollRight(scrollLeft + clientWidth < scrollWidth - 1);
  }

  // Re-measure when the tab set changes and scroll the active tab into view.
  createEffect(
    () => [props.tabs, props.activeId] as const,
    () => {
      queueMicrotask(() => {
        if (listRef && props.activeId) {
          const el = listRef.querySelector(`[data-rp-tab="${CSS.escape(props.activeId)}"]`);
          el?.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
        }
        updateScrollState();
      });
    },
  );

  const isActive = (tab: RightPanelTab): boolean => props.activeId === encode(tab);

  const labelOf = (tab: RightPanelTab): string => {
    useLocale();
    if (tab.kind === "toc") return m.toc_tab_outline();
    if (tab.kind === "backlinks") return m.toc_tab_references();
    return tab.title || m.ai_chat_default_title();
  };

  function startRename(tab: RightPanelTab): void {
    if (tab.kind !== "chat") return;
    setDraft(tab.title || "");
    setEditingId(tab.id);
  }
  function commitRename(): void {
    const id = editingId();
    if (id) props.onRenameChat?.(id, draft());
    setEditingId(null);
  }

  // Reorder drag is only meaningful with 2+ tabs; the strip's action buttons
  // (+ / history / …) live outside the draggable refs and are never targets.
  const canDragTabs = (): boolean => props.tabs.length > 1;

  // Insertion-line preview, derived centrally from the LIVE drag operation
  // (the same source/target the drop handler reads on dragend, so the
  // preview can't disagree with the drop) — per-element isDropTarget proved
  // unreliable mid-drag. Centralized so a cross-group hover lights up the
  // BOUNDARY tab instead of the hovered one. Outside a DragDropProvider the
  // hook yields no operation and the preview stays off.
  const dragOperation = useDragOperation();
  const dropIndicator = createMemo(() =>
    rpDropIndicator(
      props.tabs,
      fromRpTabDndId(dragOperation.source()?.id),
      fromRpTabDndId(dragOperation.target()?.id),
    ),
  );

  /** Keep the ACTIVE tab inside the strip viewport: on boot the restored
   *  active tab can sit beyond the overflow, and programmatic fronting
   *  (⌘L, fork, new chat) lands on tabs the user never scrolled to. The
   *  scroll is done on the list element directly — scrollIntoView could
   *  also scroll ancestor panels. */
  function scrollActiveTabIntoView(behavior: ScrollBehavior): void {
    const list = listRef;
    if (!list || !props.activeId) return;
    const el = list.querySelector<HTMLElement>(`[data-rp-tab="${CSS.escape(props.activeId)}"]`);
    if (!el) return;
    const left = el.offsetLeft;
    const right = left + el.offsetWidth;
    if (left < list.scrollLeft) list.scrollTo({ behavior, left });
    else if (right > list.scrollLeft + list.clientWidth) {
      list.scrollTo({ behavior, left: right - list.clientWidth });
    }
  }

  createEffect(
    () => props.activeId,
    (_id, prev) => {
        // Microtask: the <For> row for a freshly-created tab renders in the
        // same flush as the activeId change. Instant on mount, smooth after.
        queueMicrotask(() => scrollActiveTabIntoView(prev === undefined ? "auto" : "smooth"));
    },
  );

  function StripTab(tabProps: { tab: RightPanelTab }): JSX.Element {
    // `<For keyed=…>` keeps this row while its tab id is in the strip and
    // hands the tab as a LIVE value, so read it where the value is used —
    // never once in this body — and a rename/pin/streaming change updates the
    // row instead of rebuilding it. Only the key-derived encoded id is a
    // snapshot (the key IS the id, so it cannot change under this row).
    const tab = (): RightPanelTab => tabProps.tab;
    const id = untrack(() => encode(tab()));
    let rowRef: HTMLElement | undefined;
    const isThere = () => props.tabs.some((other) => encode(other) === encode(tab()));
    const dndId = toRpTabDndId(id);
    const draggable = useDraggable({
      id: dndId,
      get data() {
        return { name: labelOf(tab()) };
      },
      get disabled() {
        return !canDragTabs();
      },
      // No keyboard sensor: Enter and Space on a focused tab show it.
      sensors: [PointerSensor],
    });
    const droppable = useDroppable({
      id: dndId,
      get data() {
        return { name: labelOf(tab()) };
      },
      get disabled() {
        return !canDragTabs();
      },
    });

    const indicatorSide = (): "after" | "before" | null => {
      const ind = dropIndicator();
      return ind && ind.encoded === id ? ind.side : null;
    };

    return (
      <ContextMenu>
        <ContextMenuTrigger
          as="div"
          class={["rp-tab", {
            "rp-tab-active": isActive(tab()),
            "rp-tab-dragging": draggable.isDragging(),
            "rp-tab-drop-after": indicatorSide() === "after",
            "rp-tab-drop-before": indicatorSide() === "before",
            "rp-tab-pinned": !!tab().pinned,
          }]}
          // The keyboard reaches a tab, and a closing hands it to one (MRK-417).
          tabindex={0}
          data-rp-tab={id}
          title={labelOf(tab())}
          role="tab"
          aria-selected={isActive(tab()) ? "true" : "false"}
          ref={(el: HTMLElement) => {
            rowRef = el;
            draggable.ref(el);
            droppable.ref(el);
          }}
          onClick={() => {
            if (editingId() !== tab().id) props.onSelect(encode(tab()));
          }}
          onKeyDown={(e: KeyboardEvent) => {
            // The close button inside keeps its own keys.
            if (e.target !== e.currentTarget) return;
            if (e.key !== "Enter" && e.key !== " ") return;
            e.preventDefault();
            props.onSelect(encode(tab()));
          }}
          onDblClick={() => startRename(tab())}
          onMouseDown={(e: MouseEvent) => {
            if (e.button === 1) {
              e.preventDefault();
              props.onClose(encode(tab()));
            }
          }}
        >
          <Show when={tab().pinned}>
            {/* HI4/Q18: the glyph carries an accessible name so screen
                readers and the e2e tree see the pin state (an unnamed svg
                is invisible to both). */}
            <IconPin
              width={11}
              height={11}
              class="rp-tab-pin"
              role="img"
              aria-label={(useLocale(), m.ai_tab_pinned())}
            />
          </Show>
          {/* The mark that a decision waits takes the place of the dot, also on
              the active tab. A named image, so the name of the tab says it. */}
          <Show
            when={tab().kind === "chat" && tab().awaitingDecision}
            fallback={
              <Show when={tab().kind === "chat" && tab().streaming && !isActive(tab())}>
                <span class="rp-tab-dot" aria-hidden="true" />
              </Show>
            }
          >
            <IconCircleQuestionMark
              width={12}
              height={12}
              class="rp-tab-awaiting shrink-0 text-primary"
              role="img"
              aria-label={(useLocale(), m.ai_tab_awaiting_decision())}
            />
          </Show>
          <Show
            when={editingId() === tab().id}
            fallback={<span class="rp-tab-name">{labelOf(tab())}</span>}
          >
            <input
              class="rp-tab-rename"
              value={draft()}
              autofocus
              aria-label={(useLocale(), `${m.ai_tab_rename()}: ${labelOf(tab())}`)}
              onClick={(e) => e.stopPropagation()}
              onInput={(e) => setDraft(e.currentTarget.value)}
              onBlur={(e) => {
                // Don't commit if focus is moving into a menu/popover (e.g.
                // right-clicking the tab while editing) — that isn't "done".
                const next = e.relatedTarget;
                if (next instanceof HTMLElement && closestInApp(next, '[role="menu"]')) return;
                commitRename();
              }}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (isInputMethodKey(e)) return;
                if (e.key === "Enter") commitRename();
                else if (e.key === "Escape") setEditingId(null);
              }}
            />
          </Show>
          {/* Hide close while renaming so a stray Tab/click can't drop the
              tab mid-edit. */}
          <Show when={editingId() !== tab().id}>
            <button
              type="button"
              class="rp-tab-close"
              aria-label={(useLocale(), m.tab_close())}
              onClick={(e) => {
                e.stopPropagation();
                props.onClose(encode(tab()));
              }}
            >
              <IconX width={12} height={12} />
            </button>
          </Show>
        </ContextMenuTrigger>

        <ContextMenuContent
          class="rp-tab-menu"
          // MRK-417: when the tab of this menu left the strip, the tab in front
          // has the focus. The field of "Rename" keeps it. In every other way it
          // goes where a menu gives it back by itself.
          finalFocus={() => {
            if (!isThere()) return frontTab() ?? documentKeyboardTarget();
            return rowRef?.querySelector<HTMLElement>(".rp-tab-rename") ?? undefined;
          }}
        >
          <ContextMenuItem onSelect={() => props.onTogglePin(encode(tab()))}>
            {tab().pinned ? (useLocale(), m.ai_tab_unpin()) : (useLocale(), m.ai_tab_pin())}
          </ContextMenuItem>
          <Show when={tab().kind === "chat"}>
            <ContextMenuSeparator />
            <ContextMenuItem onSelect={() => startRename(tab())}>
              {(useLocale(), m.ai_tab_rename())}
            </ContextMenuItem>
            <ContextMenuItem onSelect={() => props.onExportChat?.(tab().id)}>
              {(useLocale(), m.ai_tab_export())}
            </ContextMenuItem>
            <ContextMenuItem onSelect={() => props.onArchiveChat?.(tab().id)}>
              {(useLocale(), m.ai_chat_archive())}
            </ContextMenuItem>
          </Show>
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={() => props.onClose(encode(tab()))}>
            {(useLocale(), m.tab_close())}
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => props.onCloseOthers(encode(tab()))}>
            {(useLocale(), m.tab_close_others())}
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => props.onCloseToRight(encode(tab()))}>
            {(useLocale(), m.tab_close_to_right())}
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => props.onCloseAll()}>
            {(useLocale(), m.tab_close_all())}
          </ContextMenuItem>
          <Show when={tab().kind === "chat"}>
            <ContextMenuSeparator />
            <ContextMenuItem class="rp-tab-menu-danger" onSelect={() => props.onDeleteChat?.(tab().id)}>
              {(useLocale(), m.ai_chat_delete())}
            </ContextMenuItem>
          </Show>
        </ContextMenuContent>
      </ContextMenu>
    );
  }

  return (
    <div class="rp-strip">
      <Show when={hasOverflow()}>
        <button
          class={["rp-strip-scroll", { "rp-strip-scroll-disabled": !canScrollLeft() }]}
          
          onClick={() => listRef?.scrollBy({ left: -SCROLL_STEP, behavior: "smooth" })}
          aria-label={(useLocale(), m.tab_scroll_left())}
        >
          <IconChevronLeft width={14} height={14} />
        </button>
      </Show>

      <div class="rp-strip-tabs" ref={listRef} onScroll={updateScrollState} role="tablist">
        <For each={props.tabs} keyed={(tab) => tab.id}>{(tab) => <StripTab tab={tab()} />}</For>
      </div>

      <Show when={hasOverflow()}>
        <button
          class={["rp-strip-scroll", { "rp-strip-scroll-disabled": !canScrollRight() }]}
          
          onClick={() => listRef?.scrollBy({ left: SCROLL_STEP, behavior: "smooth" })}
          aria-label={(useLocale(), m.tab_scroll_right())}
        >
          <IconChevronRight width={14} height={14} />
        </button>
      </Show>

      <div class="rp-strip-actions">
        <Show when={props.onNewChat}>
          <button
            type="button"
            class="rp-icon-btn"
            title={(useLocale(), m.ai_new_chat())}
            aria-label={(useLocale(), m.ai_new_chat())}
            onClick={() => {
              props.onNewChat!();
              queueMicrotask(() => {
                listRef?.scrollTo({ left: listRef.scrollWidth, behavior: "smooth" });
                updateScrollState();
              });
            }}
          >
            <IconPlus width={15} height={15} />
          </button>
        </Show>

        {props.historySlot}

        <DropdownMenu>
          <DropdownMenuTrigger
            as="button"
            class="rp-icon-btn"
            title={(useLocale(), m.ai_more_options())}
            aria-label={(useLocale(), m.ai_more_options())}
          >
            <IconEllipsis width={15} height={15} />
          </DropdownMenuTrigger>
          <DropdownMenuContent class="rp-overflow-menu">
            <For each={props.overflowItems}>
              {(item) => (
                <>
                  <Show when={item.separatorBefore}>
                    <DropdownMenuSeparator />
                  </Show>
                  <DropdownMenuItem onSelect={item.onSelect}>
                    <span class="flex-1">{item.label}</span>
                    <Show when={item.count != null && item.count > 0}>
                      <span class="rp-overflow-count">{item.count}</span>
                    </Show>
                    <Show when={item.checked}>
                      <IconCheck width={14} height={14} />
                    </Show>
                  </DropdownMenuItem>
                </>
              )}
            </For>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}
