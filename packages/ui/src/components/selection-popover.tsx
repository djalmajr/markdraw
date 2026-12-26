import { onCleanup, Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import IconSparkles from "~icons/lucide/sparkles";
import * as m from "@markdraw/i18n";
import { useLocale } from "@markdraw/i18n/solid";
import { detectPlatform } from "@markdraw/core/keyboard-shortcuts.ts";
import { keysInForce } from "./palette-keys.tsx";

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
    if (e.key === "Escape" && !e.defaultPrevented && !e.isComposing) onEscape(e);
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

export interface SelectionPopoverProps {
  /** Screen coords of the selection end, or null when hidden. */
  info: { left: number; bottom: number } | null;
  onAddToChat: () => void;
  /** Escape: the button and the selection go. */
  onDismiss?: () => void;
}

/**
 * A small floating menu anchored under the editor selection — "Add to chat"
 * attaches the selection to the chat as a context chip (also bound to a shortcut).
 * `onMouseDown` is prevented so clicking the button doesn't blur the editor
 * before the action reads the stored selection.
 */
export function SelectionPopover(props: SelectionPopoverProps): JSX.Element {
  // This one asks before the panes and their find bars, which are behind the
  // button: it does not wait for the mount.
  onCleanup(onEscapeLeft((e) => {
    if (!props.info || !props.onDismiss) return;
    e.preventDefault();
    props.onDismiss();
  }));

  return (
    <Show when={props.info}>
      {(info) => (
        <div
          class="selection-popover no-print"
          style={{
            left: `${Math.max(8, Math.min(info().left, window.innerWidth - 200))}px`,
            top: `${info().bottom + 6}px`,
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
      )}
    </Show>
  );
}
