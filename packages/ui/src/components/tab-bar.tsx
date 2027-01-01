import { For, Show, createEffect, createMemo, createSignal, createUniqueId } from "solid-js";
import { createMenuController } from "@ui-sdk/core/menu";
import { PointerActivationConstraints, PointerSensor } from "@dnd-kit/dom";
import { useDraggable, useDroppable } from "../lib/dnd/index.ts";
import { tabDisplayName, type TabStore } from "../composables/create-tab-store.ts";
import type { TabState } from "@markdraw/core/tabs.ts";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "./ui/context-menu.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";
import * as m from "@markdraw/i18n";
import { useLocale } from "@markdraw/i18n/solid";
import IconX from "~icons/lucide/x";
import IconPlus from "~icons/lucide/plus";
import IconChevronLeft from "~icons/lucide/chevron-left";
import IconChevronRight from "~icons/lucide/chevron-right";

interface TabBarProps {
  tabStore: TabStore;
  /** Pane index this bar belongs to. Encoded into the dnd id so the
   *  cross-pane DragDropProvider in AppShell can route reorders
   *  (same pane) vs moves (different pane). */
  paneIndex: number;
  activeTabDirty?: boolean;
  /** Carries the bar's own pane, like every callback of this bar that the
   *  host resolves (MRK-74): the keyboard activates a tab with no `mousedown`,
   *  so the pane is not the active one, and the activation a `mousedown` asks
   *  for may not be published yet when the `click` arrives. */
  onActivateTab: (tabId: string, paneIndex: number) => void;
  /** MRK-137: carries the bar's own pane. The middle button closes on
   *  `mousedown`, before the pane root's `mousedown` activates the pane, so
   *  the host cannot resolve it from the active pane. */
  onCloseTab: (tabId: string, paneIndex: number) => void;
  onNewTab?: (paneIndex: number) => void;
  /** MRK-131: host handlers for the bulk close items (Close Others / Close to
   *  the Right / Close All). When provided, the context menu routes through
   *  the host, which snapshots the tab ids the action closes in this pane and
   *  asks before discarding unsaved ones (desktop). When omitted, the bar
   *  keeps calling the store directly — hosts without the ask-first wiring
   *  (and the component tests that mount the bar bare) behave as before. */
  onCloseOthers?: (tabId: string, paneIndex: number) => void;
  onCloseToRight?: (tabId: string, paneIndex: number) => void;
  onCloseAll?: (paneIndex: number) => void;
  /** When provided, the tab context menu shows a "Move to Other Pane"
   *  item. The label flips to "Open in Split Pane" when only one pane
   *  exists (the host then auto-splits). When omitted (single-pane
   *  hosts like the extension), the entry is hidden. */
  onMoveToOtherPane?: (tabId: string) => void;
  /** Label for the move-to-other-pane menu item. Caller supplies it
   *  so the wording reflects the current number of panes. */
  moveToOtherPaneLabel?: string;
}

const TAB_DND_PREFIX = "tab::";
const SCROLL_STEP = 150;
const defaultPointerActivation = PointerSensor.defaults.activationConstraints;
const tabPointerSensor = PointerSensor.configure({
  activationConstraints(event, source) {
    if (event.pointerType === "mouse") {
      return [new PointerActivationConstraints.Distance({ value: 8 })];
    }
    return typeof defaultPointerActivation === "function"
      ? defaultPointerActivation(event, source)
      : defaultPointerActivation;
  },
});

/** An empty tab has no file: its stored name is fixed, so the text comes from
 *  the messages. Call it where the locale is followed. */
export function tabTitle(tab: Pick<TabState, "fileName" | "filePath">): string {
  return tab.filePath ? tabDisplayName(tab) : m.tab_new_tab();
}

/** Build the dnd id for a tab, encoding both pane index + tab id. */
export function toTabDndId(paneIndex: number, tabId: string): string {
  return `${TAB_DND_PREFIX}${paneIndex}::${tabId}`;
}

/** Parse a tab dnd id back into its pane index + tab id. Returns null
 *  for non-tab ids. Exported so the AppShell-level DragDropProvider
 *  can route cross-pane drops correctly. */
export function fromTabDndId(dndId: unknown): { paneIndex: number; tabId: string } | null {
  if (typeof dndId !== "string") return null;
  if (!dndId.startsWith(TAB_DND_PREFIX)) return null;
  const rest = dndId.slice(TAB_DND_PREFIX.length);
  const sep = rest.indexOf("::");
  if (sep < 0) return null;
  const paneIndex = Number(rest.slice(0, sep));
  if (!Number.isInteger(paneIndex)) return null;
  return { paneIndex, tabId: rest.slice(sep + 2) };
}

function DraggableTab(props: {
  tab: TabState;
  paneIndex: number;
  isActive: boolean;
  isDirty: boolean;
  displayName: string;
  canDrag: boolean;
  onActivate: () => void;
  onClose: () => void;
  onCloseOthers: () => void;
  onCloseAll: () => void;
  onCloseToRight: () => void;
  onMove?: () => void;
  onPin?: () => void;
  moveLabel?: string;
}) {
  const dndId = () => toTabDndId(props.paneIndex, props.tab.id);
  // Not `tab.id`: two panes can have the same file.
  const hintId = createUniqueId();
  const temporaryHint = createMemo(() =>
    props.tab.isPinned ? "" : (useLocale(), m.tab_temporary_hint()),
  );
  const draggable = useDraggable({
    get id() { return dndId(); },
    get data() { return { name: props.displayName }; },
    get disabled() { return !props.canDrag; },
    sensors: [tabPointerSensor],
  });
  const droppable = useDroppable({
    get id() { return dndId(); },
    get data() { return { name: props.displayName }; },
    get disabled() { return !props.canDrag; },
  });
  const menuController = createMenuController();
  let tabRef: HTMLDivElement | undefined;

  // Drag pins the preview tab (VSCode parity). Watch the dnd-kit
  // dragging flag rather than wiring an `onDragStart` — the kit
  // doesn't expose a direct callback at this layer, but the boolean
  // flips synchronously when the gesture commits, which is the
  // exact moment we want to pin.
  createEffect(
    () => ({
      dragging: draggable.isDragging(),
      pinned: props.tab.isPinned,
      onPin: props.onPin,
    }),
    ({ dragging, pinned, onPin }) => {
      if (dragging && !pinned) onPin?.();
    },
  );

  return (
    <Tooltip openDelay={600}>
      <ContextMenu controller={menuController}>
        <TooltipTrigger as="span" class="tab-bar-item-tooltip-trigger" data-tab-id={props.tab.id} aria-label={props.displayName} tabIndex={-1}>
          <ContextMenuTrigger
            as="div"
            controller={menuController}
            aria-label={props.displayName}
            role="button"
            tabIndex={0}
            class={[`tab-bar-item ${props.isActive ? "tab-bar-item-active" : ""}`, { "tab-bar-item-dragging": draggable.isDragging() }]}
            
            data-preview={!props.tab.isPinned ? "true" : undefined}
            aria-describedby={props.tab.isPinned ? undefined : hintId}
            ref={(el: HTMLDivElement) => {
              tabRef = el;
              draggable.ref(el);
              droppable.ref(el);
            }}
            onClick={() => props.onActivate()}
            onKeyDown={(e: KeyboardEvent) => {
              if (e.target !== e.currentTarget) return;
              if (
                e.key === "ContextMenu"
                || (e.key === "F10" && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey)
              ) {
                e.preventDefault();
                if (tabRef) {
                  void menuController.open({ anchor: tabRef, focus: "first" });
                }
                return;
              }
              if (e.key !== "Enter" && e.key !== " ") return;
              e.preventDefault();
              props.onActivate();
            }}
            onDblClick={() => props.onPin?.()}
            onMouseDown={(e: MouseEvent) => {
              if (e.button === 1) {
                e.preventDefault();
                props.onClose();
              }
            }}
          >
            <span class="tab-bar-item-name">
              {props.displayName}
            </span>
            <Show when={props.isDirty}>
              <span class="tab-bar-item-dirty" />
            </Show>
            <button
              class={["tab-bar-item-close", { "tab-bar-item-close-dirty": props.isDirty }]}
              aria-label={(useLocale(), m.command_close_tab())}
              
              onClick={(e) => {
                e.stopPropagation();
                props.onClose();
              }}
            >
              <IconX width={12} height={12} />
            </button>
          </ContextMenuTrigger>
          <Show when={temporaryHint()}>
            <span id={hintId} class="sr-only">{temporaryHint()}</span>
          </Show>
        </TooltipTrigger>
        <ContextMenuContent class="min-w-40">
          <Show when={props.onMove}>
            <ContextMenuItem onSelect={() => props.onMove?.()}>
              {props.moveLabel ?? (useLocale(), m.tree_move_to_other_pane())}
            </ContextMenuItem>
            <ContextMenuSeparator />
          </Show>
          <ContextMenuItem onSelect={props.onClose}>{(useLocale(), m.tab_close())}</ContextMenuItem>
          <ContextMenuItem onSelect={props.onCloseOthers}>{(useLocale(), m.tab_close_others())}</ContextMenuItem>
          <ContextMenuItem onSelect={props.onCloseToRight}>{(useLocale(), m.tab_close_to_right())}</ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={props.onCloseAll}>{(useLocale(), m.tab_close_all())}</ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
      <TooltipContent>
        {props.tab.filePath.startsWith("scratch://")
          ? `${(useLocale(), tabDisplayName(props.tab))} (${m.tab_unsaved_scratch()})`
          : `${props.tab.rootId}/${props.tab.filePath}`}
        {temporaryHint() ? ` — ${temporaryHint()}` : ""}
      </TooltipContent>
    </Tooltip>
  );
}

export function TabBar(props: TabBarProps) {
  const tabs = () => props.tabStore.tabs();
  const activeTabId = () => props.tabStore.activeTabId();
  // Drag is enabled even when there's a single tab, because cross-pane
  // moves are useful with one tab too. Reorder (in-pane) is the only
  // case that legitimately requires `tabs.length > 1`, and the
  // AppShell-level handler short-circuits a tab-onto-itself drop.
  const canDrag = () => true;
  const [hasOverflow, setHasOverflow] = createSignal(false);
  const [canScrollLeft, setCanScrollLeft] = createSignal(false);
  const [canScrollRight, setCanScrollRight] = createSignal(false);

  let listRef: HTMLDivElement | undefined;

  function updateScrollState() {
    if (!listRef) return;
    const { scrollLeft, scrollWidth, clientWidth } = listRef;
    const overflow = scrollWidth > clientWidth + 1;
    setHasOverflow(overflow);
    setCanScrollLeft(scrollLeft > 0);
    setCanScrollRight(scrollLeft + clientWidth < scrollWidth - 1);
  }

  // Watch for overflow changes
  createEffect(
    () => tabs(),
    () => queueMicrotask(updateScrollState),
  );

  // Scroll active tab into view when it changes
  createEffect(
    () => activeTabId(),
    (id) => {
      if (!id || !listRef) return;
      queueMicrotask(() => {
        const el = listRef?.querySelector(`[data-tab-id="${CSS.escape(id)}"]`);
        if (el) {
          el.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
          queueMicrotask(updateScrollState);
        }
      });
    },
  );

  function scrollLeft() {
    listRef?.scrollBy({ left: -SCROLL_STEP, behavior: "smooth" });
  }

  function scrollRight() {
    listRef?.scrollBy({ left: SCROLL_STEP, behavior: "smooth" });
  }

  const displayNames = createMemo(() => {
    useLocale();
    const list = tabs();
    const names = new Map(list.map((t) => [t.id, tabTitle(t)]));
    const nameCount = new Map<string, number>();
    for (const name of names.values()) {
      nameCount.set(name, (nameCount.get(name) ?? 0) + 1);
    }
    const result = new Map<string, string>();
    for (const t of list) {
      const name = names.get(t.id)!;
      if (!t.filePath || (nameCount.get(name) ?? 0) <= 1) {
        result.set(t.id, name);
      } else {
        const parts = t.filePath.split("/");
        const parent = parts.length > 1 ? parts[parts.length - 2] : t.rootId.split("/").pop();
        result.set(t.id, `${name} — ${parent}`);
      }
    }
    return result;
  });

  return (
    <div class={["tab-bar", { "tab-bar-empty": tabs().length === 0 }]}>
      <Show when={hasOverflow()}>
        <button
          class={["tab-bar-scroll tab-bar-scroll-left", { "tab-bar-scroll-disabled": !canScrollLeft() }]}
          aria-label={(useLocale(), m.tab_scroll_left())}
          
          onClick={scrollLeft}
        >
          <IconChevronLeft width={14} height={14} />
        </button>
      </Show>
      <div
        class="tab-bar-list"
        ref={listRef}
        onScroll={updateScrollState}
      >
        <For each={tabs()} keyed={(tab) => tab.id}>
          {(tab) => (
            <DraggableTab
              tab={tab()}
              paneIndex={props.paneIndex}
              isActive={tab().id === activeTabId()}
              isDirty={tab().id === activeTabId() ? (props.activeTabDirty ?? false) : tab().editorContent !== tab().savedContent}
              displayName={displayNames().get(tab().id) ?? tabTitle(tab())}
              canDrag={canDrag()}
              onActivate={() => props.onActivateTab(tab().id, props.paneIndex)}
              onClose={() => props.onCloseTab(tab().id, props.paneIndex)}
              onCloseOthers={() => {
                if (props.onCloseOthers) props.onCloseOthers(tab().id, props.paneIndex);
                else props.tabStore.closeOtherTabs(tab().id);
              }}
              onCloseAll={() => {
                if (props.onCloseAll) props.onCloseAll(props.paneIndex);
                else props.tabStore.closeAllTabs();
              }}
              onCloseToRight={() => {
                if (props.onCloseToRight) props.onCloseToRight(tab().id, props.paneIndex);
                else props.tabStore.closeTabsToRight(tab().id);
              }}
              onMove={props.onMoveToOtherPane ? () => props.onMoveToOtherPane!(tab().id) : undefined}
              onPin={() => props.tabStore.pinTab(tab().id)}
              moveLabel={props.moveToOtherPaneLabel}
            />
          )}
        </For>
      </div>
      <Show when={hasOverflow()}>
        <button
          class={["tab-bar-scroll tab-bar-scroll-right", { "tab-bar-scroll-disabled": !canScrollRight() }]}
          aria-label={(useLocale(), m.tab_scroll_right())}
          
          onClick={scrollRight}
        >
          <IconChevronRight width={14} height={14} />
        </button>
      </Show>
      <Show when={props.onNewTab}>
        <button
          class="tab-bar-new"
          onClick={() => {
            props.onNewTab!(props.paneIndex);
            queueMicrotask(() => {
              listRef?.scrollTo({ left: listRef.scrollWidth, behavior: "smooth" });
              updateScrollState();
            });
          }}
          title={(useLocale(), m.tab_new_tab())}
          aria-label={(useLocale(), m.tab_new_tab())}
        >
          <IconPlus width={14} height={14} />
        </button>
      </Show>
    </div>
  );
}
