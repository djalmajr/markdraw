import { createEffect, createSignal, onCleanup, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";
import IconSparkles from "~icons/lucide/sparkles";
import * as m from "@markdraw/i18n";
import { useLocale } from "@markdraw/i18n/solid";
import { detectPlatform } from "@markdraw/core/keyboard-shortcuts.ts";
import { keysInForce } from "./palette-keys.tsx";
import { isInputMethodKey } from "../lib/input-method.ts";

/** The keys of "Add selection to chat", in the platform's own signs. */
function hintKeys(): string {
  const platform = detectPlatform(typeof navigator === "undefined" ? "" : navigator.platform);
  return keysInForce("ai.inlineAction", platform).join(platform === "mac" ? "" : "+");
}

/**
 * Runs `onEscape` for an Escape that nothing took: not the element with the
 * focus, and not a layer on top. A layer can listen on the window too, and only
 * since it opened, as a menu, a hint or an enlarged image does. So the place at
 * the end of the queue is taken again for each key. Who asked first is called
 * first. Returns the way to stop.
 */
export function onEscapeLeft(onEscape: (event: KeyboardEvent) => void): () => void {
  const last = (e: KeyboardEvent) => {
    if (e.key === "Escape" && !e.defaultPrevented && !isInputMethodKey(e)) onEscape(e);
  };
  const queue = (e: KeyboardEvent) => {
    window.removeEventListener("keydown", last);
    if (e.key === "Escape") window.addEventListener("keydown", last);
  };
  window.addEventListener("keydown", queue, true);
  return () => {
    window.removeEventListener("keydown", queue, true);
    window.removeEventListener("keydown", last);
  };
}

/** Screen coords of the selection end, and whether its pane shows that end. */
export interface SelectionAnchor {
  left: number;
  bottom: number;
  visible: boolean;
}

/** The end of the selection is in the visible area of its pane. */
function visibleInArea(left: number, bottom: number, area: Element | null | undefined): boolean {
  if (!area || !area.isConnected) return true;
  const box = area.getBoundingClientRect();
  // A test environment without layout gives a zeroed rect: do not hide it.
  if (box.width === 0 && box.height === 0) return true;
  return bottom >= box.top && bottom <= box.bottom && left >= box.left && left <= box.right;
}

/** Live coords of a DOM selection's end, for the rendered preview. */
export function anchorFromRange(
  range: Range | null,
  area: Element | null | undefined,
  fallback: { left: number; bottom: number },
): SelectionAnchor {
  if (!range) return { ...fallback, visible: true };
  const end = document.createRange();
  end.setStart(range.endContainer, range.endOffset);
  end.collapse(true);
  let rect = end.getBoundingClientRect();
  if (rect.bottom === 0 && rect.left === 0) rect = range.getBoundingClientRect();
  const left = rect.left || fallback.left;
  const bottom = rect.bottom || fallback.bottom;
  return { left, bottom, visible: visibleInArea(left, bottom, area) };
}

/** Live coords of CodeMirror's selection end, for the editor. */
export function anchorFromCoords(
  coords: { left: number; bottom: number } | null | undefined,
  area: Element | null | undefined,
  fallback: { left: number; bottom: number },
): SelectionAnchor {
  if (!coords) return { ...fallback, visible: false };
  return { left: coords.left, bottom: coords.bottom, visible: visibleInArea(coords.left, coords.bottom, area) };
}

export interface SelectionPopoverProps {
  /** Screen coords of the selection end, or null when hidden. */
  info: { from: number; to: number; text: string; left: number; bottom: number }
    | { bottom: number; left: number; source: "preview"; text: string }
    | null;
  /** Live position of the selection end, read at most once per frame while
   *  there is a selection. Falls back to `info` when absent. */
  anchor?: () => SelectionAnchor;
  onAddToChat: () => void;
  /** Escape: the button and the selection go. */
  onDismiss?: () => void;
}

/**
 * A small floating menu anchored under the editor selection — "Add to chat"
 * attaches the selection to the chat as a context chip (also bound to a shortcut).
 * `onMouseDown` is prevented so clicking the button doesn't blur the editor
 * before the action reads the stored selection.
 *
 * Its position follows the live selection while the page scrolls or changes
 * size: one layout read per frame, no app state written on scroll, and no
 * listeners while there is no selection. The AppState info (the selected text
 * and offsets) stays put when the end is scrolled out of view; only the button
 * goes, and it comes back with the text.
 */
export function SelectionPopover(props: SelectionPopoverProps): JSX.Element {
  // This one asks before the panes and their find bars, which are behind the
  // button: it does not wait for the mount.
  onCleanup(onEscapeLeft((e) => {
    if (!props.info || !props.onDismiss) return;
    e.preventDefault();
    props.onDismiss();
  }));

  const [pos, setPos] = createSignal<{ left: number; bottom: number } | null>(null);
  const [visible, setVisible] = createSignal(true);
  let teardown: (() => void) | undefined;
  onCleanup(() => teardown?.());

  createEffect(() => props.info, (info) => {
    teardown?.();
    teardown = undefined;
    if (!info) {
      setPos(null);
      setVisible(true);
      return;
    }
    const anchor = untrack(() => props.anchor);
    let frame = 0;
    const measure = () => {
      const at = anchor ? anchor() : { left: info.left, bottom: info.bottom, visible: true };
      setPos({ left: at.left, bottom: at.bottom });
      setVisible(at.visible);
    };
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    };
    measure();
    window.addEventListener("scroll", schedule, { capture: true, passive: true });
    window.addEventListener("resize", schedule);
    window.visualViewport?.addEventListener("resize", schedule);
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : undefined;
    if (observer) {
      // The texts too: a picture or a diagram that loads above moves the end.
      for (const el of document.querySelectorAll(".content-panels, .content, .content article, .editor-container, .cm-content")) observer.observe(el);
    }
    teardown = () => {
      if (frame) cancelAnimationFrame(frame);
      window.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
      window.visualViewport?.removeEventListener("resize", schedule);
      observer?.disconnect();
    };
  });

  const at = () => pos() ?? props.info ?? { left: 0, bottom: 0 };

  return (
    <Show when={props.info && visible()}>
      <div
        class="selection-popover no-print"
        style={{
          left: `${Math.max(8, Math.min(at().left, window.innerWidth - 200))}px`,
          top: `${at().bottom + 6}px`,
        }}
        onMouseDown={(e) => e.preventDefault()}
      >
        <button type="button" class="selection-popover-btn" onClick={() => props.onAddToChat()}>
          <IconSparkles width={13} height={13} />
          <span>{(useLocale(), m.ai_add_to_chat())}</span>
          <Show when={hintKeys()}>
            <kbd class="selection-popover-kbd">{hintKeys()}</kbd>
          </Show>
        </button>
      </div>
    </Show>
  );
}
