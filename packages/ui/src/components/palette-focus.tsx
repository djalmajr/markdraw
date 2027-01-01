import { createEffect, onCleanup } from "solid-js";
import { EditorView } from "@codemirror/view";
import { closestInApp, findInApp } from "../lib/app-elements.ts";
import { isInputMethodKey } from "../lib/input-method.ts";

/** The palettes and the help: what holds the keyboard over the page. */
const PANEL = ".quick-open-backdrop, .shortcuts-help-backdrop";
/** The viewers of an image and of a diagram. */
const VIEWER = '[role="dialog"][aria-modal="true"]';
/** What keeps the focus while it is open. */
const OVERLAY = `${PANEL}, ${VIEWER}, [role="alertdialog"]`;

/** What had the focus before the overlay on the screen opened. */
let lastOrigin: Element | null = null;
/** Where the person asked to go while an overlay was open: it gives the focus
 *  there, and not back to where it came from. */
let askedFor: (() => HTMLElement | null) | null = null;

function rememberOrigin(): Element | null {
  if (!closestInApp(document.activeElement, OVERLAY)) askedFor = null;
  return currentOrigin();
}

const KEYBOARD_FOCUS = "data-keyboard-focus";

/** The last thing the person did was on the keyboard. `:focus-visible` cannot tell:
 *  for a focus given by code, the browser looks at how the focus of before came. */
let byKeyboard = false;
if (typeof window !== "undefined") {
  window.addEventListener("keydown", () => { byKeyboard = true; }, true);
  const pressed = () => {
    byKeyboard = false;
    for (const el of document.querySelectorAll(`[${KEYBOARD_FOCUS}]`)) el.removeAttribute(KEYBOARD_FOCUS);
  };
  window.addEventListener("pointerdown", pressed, true);
  // A press inside a drawing or a page of HTML comes as this one (`pressFrame`).
  window.addEventListener("mousedown", pressed, true);
}

/** Gives the focus without a scroll. The style shows it where the keyboard brought
 *  it, until the next press of the mouse. */
export function focusInPlace(target: HTMLElement): void {
  target.toggleAttribute(KEYBOARD_FOCUS, byKeyboard);
  target.focus({ preventScroll: true });
}

function putFocus(target: HTMLElement): void {
  // The editor puts its own caret back; the browser would start from the top.
  const editor = target.matches(".cm-content") ? EditorView.findFromDOM(target) : null;
  if (editor) editor.focus();
  else focusInPlace(target);
}

function isNowhere(active: Element | null): boolean {
  return !active || active === document.body;
}

/** An open overlay that keeps the focus. A press inside it can leave the focus
 *  with nobody, and the overlay is still the one on the screen. */
function overlayHasFocus(): boolean {
  const active = document.activeElement;
  return !!closestInApp(active, OVERLAY)
    || !!findInApp(document, isNowhere(active) ? `${PANEL}, ${VIEWER}` : VIEWER);
}

/** ui-sdk closes a menu by its keys and by a press outside, and not when code
 *  moves the focus. Tab is the key that leaves a menu: it closes the submenus
 *  too, and does not bring the focus back later. */
function leaveMenu(): void {
  const menu = closestInApp(document.activeElement, '[role="menu"]');
  menu?.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
}

/** Takes the focus to `target`, or leaves that to the overlay that has it. */
export function moveFocus(target: () => HTMLElement | null): void {
  if (overlayHasFocus()) {
    askedFor = target;
    return;
  }
  leaveMenu();
  const el = target();
  if (el) putFocus(el);
}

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

/** A viewer of an image or of a diagram is on the screen: it keeps the keyboard. */
export function viewerOnScreen(): boolean {
  return !!findInApp(document, VIEWER);
}

/** With a viewer open, what still answers: the layers that open over it
 *  (palettes, searches, help, settings), what asks for a pane, and save. */
export const ANSWERS_BEHIND_THE_VIEWER = new Set([
  "file.save",
  "nav.quickOpen",
  "nav.commandPalette",
  "nav.goToSymbol",
  "nav.findInFiles",
  "nav.workspaceSymbols",
  "view.focusFirstPane",
  "view.focusSecondPane",
  "app.settings",
  "help.shortcuts",
]);

/** The editor of the active pane, else the document it shows. Exported for
 *  what gives the keyboard back like a palette does: the panel tab strip (MRK-417). */
export function documentKeyboardTarget(): HTMLElement | null {
  const pane = findInApp(document, ".pane-view-active") ?? document;
  const selection = document.getSelection();
  const selected = selection && !selection.isCollapsed ? selection.anchorNode?.parentElement : null;
  // The focus on the editor would drop a selection made in the document.
  const reading = selected?.closest<HTMLElement>(".doc-body");
  const editor = pane.querySelector(".cm-content");
  if (!reading && isUsable(editor)) return editor;
  // The pane view declares the role and the name on what takes the keyboard:
  // the scroll container of the preview, else `.content-panels` itself.
  return (
    reading?.closest<HTMLElement>(".content")
    ?? pane.querySelector<HTMLElement>(".content")
    ?? pane.querySelector<HTMLElement>(".content-panels")
  );
}

/** Where the focus goes from an overlay: the overlay it was opened from, which
 *  is still open, else the pane asked for, else where it came from. */
function placeAfter(origin: Element | null): HTMLElement | null {
  const usable = isUsable(origin) ? origin : null;
  if (usable && closestInApp(usable, OVERLAY)) return usable;
  const asked = askedFor?.();
  return isUsable(asked) ? asked : usable;
}

function giveBack(origin: Element | null): void {
  const place = placeAfter(origin);
  if (place) {
    putFocus(place);
    if (document.activeElement === place) return;
  }
  const target = documentKeyboardTarget();
  if (target) focusInPlace(target);
}

/** Is this the last layer that opened? One under it does not take the keyboard. */
function isOnTop(container: Element): boolean {
  const layers = `${PANEL}, [role="alertdialog"]`;
  const top = Array.from(document.querySelectorAll(layers)).findLast((el) => closestInApp(el, layers) === el);
  return !top || top.contains(container);
}

/** Tab does not leave the layer that keeps the keyboard: at the end of its
 *  ring the key is consumed and goes round. `stops` is the caller's ring (a
 *  palette, the help, a search); without it the container's buttons and links
 *  form the ring (the viewers), and focus that is nowhere joins it. */
export function keepTabInside(
  event: KeyboardEvent,
  container: Element | null | undefined,
  stops?: HTMLElement[],
): void {
  if (event.key !== "Tab" || !container || isInputMethodKey(event)) return;
  const active = document.activeElement;
  let ring: HTMLElement[];
  let at: number;
  if (stops) {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (isNowhere(active) ? !isOnTop(container) : !container.contains(active)) return;
    ring = stops;
    at = ring.indexOf(active as HTMLElement);
    if (at === -1 && !isNowhere(active)) return;
  } else {
    if (isNowhere(active) ? findInApp(document, PANEL) : !container.contains(active)) return;
    ring = Array.from(container.querySelectorAll<HTMLElement>("button:not(:disabled), a"))
      .filter((el) => el.matches("button") || el.hasAttribute("href") || el.hasAttribute("xlink:href"));
    at = ring.indexOf(active as HTMLElement);
  }
  const isEdge = event.shiftKey ? at <= 0 : at === -1 || at >= ring.length - 1;
  if (!isEdge) return;
  event.preventDefault();
  ring.at(event.shiftKey ? -1 : 0)?.focus();
}

/** The keyboard stops of an open panel: its field, buttons, links, focusables. */
export function panelTabStops(panel: Element): HTMLElement[] {
  return Array.from(
    panel.querySelectorAll<HTMLElement>('input:not([disabled]), button:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])'),
  );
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

  function goBack(): void {
    const active = document.activeElement;
    if (isNowhere(active) || !active!.isConnected || closestInApp(active, PANEL)) giveBack(origin);
  }

  // It leaves with what holds it, as a viewer does with its document.
  onCleanup(() => {
    if (wasOpen) queueMicrotask(goBack);
  });

  createEffect(
    () => {
      const open = isOpen();
      if (open && !wasOpen) {
        origin = rememberOrigin();
        lastOrigin = origin;
      }
      return open;
    },
    (open) => {
      const closed = wasOpen && !open;
      wasOpen = open;
      if (closed) goBack();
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
     *  the element the person was on, or from the pane asked for meanwhile, not
     *  from an input about to leave. */
    leave: () => {
      const place = placeAfter(origin);
      if (place) putFocus(place);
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
      if (open && !wasOpen) origin = rememberOrigin();
      wasOpen = open;
    },
    () => {},
  );
  return () => placeAfter(origin) ?? documentKeyboardTarget();
}
