import { createEffect } from "solid-js";
import { closestInApp, findInApp } from "../lib/app-elements.ts";

const PANEL = ".quick-open-backdrop";

/** What had the focus before the overlay on the screen opened. */
let lastOrigin: Element | null = null;

/** The element to go back to. An overlay opened from another overlay, or from
 *  an item of a menu, goes back to where the first one came from. */
function currentOrigin(): Element | null {
  const active = document.activeElement;
  if (closestInApp(active, PANEL)) return lastOrigin;
  const trigger = closestInApp(active, '[role="menu"]')?.getAttribute("aria-labelledby");
  return (trigger ? document.getElementById(trigger) : null) ?? active;
}

function isUsable(target: Element | null | undefined): target is HTMLElement {
  return target instanceof HTMLElement
    && target !== document.body
    && target.isConnected
    && (target.checkVisibility?.() ?? true);
}

/** The editor of the active pane, else the document it shows. */
function documentTarget(): HTMLElement | null {
  const pane = findInApp(document, ".pane-view-active") ?? document;
  const selection = document.getSelection();
  const selected = selection && !selection.isCollapsed ? selection.anchorNode?.parentElement : null;
  // The focus on the editor would drop a selection made in the document.
  const reading = selected?.closest<HTMLElement>(".doc-body");
  const editor = pane.querySelector(".cm-content");
  if (!reading && isUsable(editor)) return editor;
  const page = reading ?? pane.querySelector<HTMLElement>(".doc-body") ?? pane.querySelector<HTMLElement>(".content-panels");
  if (page && !page.hasAttribute("tabindex")) {
    page.tabIndex = -1;
    page.style.outline = "none";
  }
  return page;
}

function giveBack(origin: Element | null): void {
  if (isUsable(origin)) {
    origin.focus({ preventScroll: true });
    if (document.activeElement === origin) return;
  }
  documentTarget()?.focus({ preventScroll: true });
}

const TEXT_FIELD = 'textarea, [contenteditable="true"], input:not([type]), input[type="text"], input[type="search"]';

/** The field of text under a press on the backdrop of an overlay. */
export function fieldUnder(event: MouseEvent, backdrop: Element): HTMLElement | null {
  const under = document.elementsFromPoint?.(event.clientX, event.clientY).find((el) => !backdrop.contains(el));
  return under?.closest<HTMLElement>(TEXT_FIELD) ?? null;
}

/** The focus of an overlay that takes it by itself: remembers who had it on
 *  open, and gives it back on close unless something else took it meanwhile. */
export function createPaletteFocus(isOpen: () => boolean) {
  let origin: Element | null = null;
  let wasOpen = false;

  createEffect(
    () => {
      const open = isOpen();
      if (open && !wasOpen) {
        origin = currentOrigin();
        lastOrigin = origin;
      }
      return open;
    },
    (open) => {
      const closed = wasOpen && !open;
      wasOpen = open;
      if (!closed) return;
      const active = document.activeElement;
      if (!active || active === document.body || closestInApp(active, PANEL)) giveBack(origin);
    },
  );

  return {
    /** Call when a press on the backdrop closes the overlay. */
    pressedOutside(event: MouseEvent & { currentTarget: Element }): void {
      // The browser would move the focus to the page after the overlay is gone.
      event.preventDefault();
      origin = fieldUnder(event, event.currentTarget) ?? origin;
    },
    /** Call before the choice runs, so what it opens or focuses starts from
     *  the element the person was on, not from an input about to leave. */
    leave: () => {
      if (isUsable(origin)) origin.focus({ preventScroll: true });
    },
  };
}

/** The `finalFocus` of a dialog of ui-sdk that a signal opens. */
export function createDialogReturn(isOpen: () => boolean): () => HTMLElement | null {
  let origin: Element | null = null;
  let wasOpen = false;
  createEffect(
    () => {
      const open = isOpen();
      if (open && !wasOpen) origin = currentOrigin();
      wasOpen = open;
    },
    () => {},
  );
  return () => (isUsable(origin) ? origin : documentTarget());
}
