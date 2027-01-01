import { bindPersistentLayer } from "@ui-sdk/core";

/**
 * Keeps an element usable above every dialog, menu and palette of the app (MRK-196).
 *
 * A modal dialog makes the rest of the page inert, and its backdrop covers it. This is the
 * way of the library for what must stay usable (core.md, "Keep Something Usable Over Every
 * Layer"): the element goes to the top layer as a manual popover, and comes back above each
 * popup that opens later. A press inside it dismisses nothing. Its styles take the box of a
 * popover off (`.win-controls-layer`). Returns what undoes it.
 */
export function bindAboveModals(el: HTMLElement): () => void {
  el.popover = "manual";
  // A browser can refuse, and an error here would stop the whole page.
  const ask = (what: "showPopover" | "hidePopover") => {
    try {
      el[what]?.();
    } catch (error) {
      console.warn(`[above-modals] ${what}: ${error}`);
    }
  };
  ask("showPopover");
  const release = bindPersistentLayer(el);
  return () => {
    release();
    ask("hidePopover");
  };
}
