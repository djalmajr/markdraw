import { For, Show, createEffect, createMemo, onSettled } from "solid-js";
import { Portal } from "@solidjs/web";
import {
  SHORTCUTS,
  detectPlatform,
  groupShortcuts,
  type Platform,
  type ShortcutDescriptor,
  type ShortcutGroup,
} from "@markdraw/core/keyboard-shortcuts.ts";
import { FIXED_SHORTCUTS } from "@markdraw/core/keybindings.ts";
import * as m from "@markdraw/i18n";
import { useLocale } from "@markdraw/i18n/solid";
import { createPaletteFocus, focusInPlace, keepTabInside } from "./palette-focus.tsx";
import { keysInForce } from "./palette-keys.tsx";

const messages = m as unknown as Record<string, () => string>;

function resolveMessage(key: string): string {
  return messages[key]?.() ?? key;
}

export const GROUP_TITLE_KEYS: Record<ShortcutGroup, string> = {
  File: "shortcuts_section_file",
  Tabs: "shortcuts_section_tabs",
  Navigation: "shortcuts_section_navigation",
  AI: "shortcuts_section_ai",
  Help: "shortcuts_section_help",
};

/** The keys of the tree. Settings lists the catalog only: they cannot change there. */
const TREE_SHORTCUTS = FIXED_SHORTCUTS
  .filter((s) => ["tree.newFile", "tree.newFolder", "tree.moveToTrash"].includes(s.id))
  .map((s): ShortcutDescriptor => ({ ...s, group: "File" }));

/** The caps the menu of a row shows for the same keys. */
const KEY_CAPS: Record<string, string> = { Backspace: "⌫", Delete: "Del" };

export interface ShortcutsHelpProps {
  open: boolean;
  /** Override the auto-detected platform. Test-only; production callers
   *  rely on the `navigator.platform` lookup performed inside the modal. */
  platform?: Platform;
  onClose: () => void;
}

export function ShortcutsHelp(props: ShortcutsHelpProps) {
  const platform = createMemo<Platform>(() => {
    if (props.platform) return props.platform;
    return detectPlatform(typeof navigator === "undefined" ? "" : navigator.platform);
  });

  const grouped = createMemo(() => groupShortcuts([...SHORTCUTS, ...TREE_SHORTCUTS]));

  // The help takes the keyboard as the palettes do and gives it back on close.
  const focus = createPaletteFocus(() => props.open);
  let panelRef: HTMLDivElement | undefined;
  let bodyRef: HTMLDivElement | undefined;
  createEffect(
    () => props.open,
    (open) => {
      if (open) queueMicrotask(() => { if (bodyRef) focusInPlace(bodyRef); });
    },
  );

  function handleBackdropClick(event: MouseEvent & { currentTarget: Element }) {
    if (event.target !== event.currentTarget) return;
    focus.pressedOutside(event);
    props.onClose();
  }

  // Esc closes from anywhere; Tab goes round inside, its body is the one stop.
  // Capture phase so the editor / file tree don't swallow the keys.
  onSettled(() => {
    function global(event: KeyboardEvent) {
      if (!props.open) return;
      if (event.key === "Escape") {
        event.preventDefault();
        props.onClose();
      } else if (event.key === "Tab" && panelRef && bodyRef) {
        keepTabInside(event, panelRef, [bodyRef]);
      }
    }
    document.addEventListener("keydown", global, true);
    return () => document.removeEventListener("keydown", global, true);
  });

  return (
    <Show when={props.open}>
      <Portal>
        <div class="shortcuts-help-backdrop" onMouseDown={handleBackdropClick}>
          <div
            class="shortcuts-help-panel"
            ref={panelRef}
            role="dialog"
            aria-label={(useLocale(), m.shortcuts_title())}
          >
            <div class="shortcuts-help-header">
              <h2 class="shortcuts-help-title">{(useLocale(), m.shortcuts_title())}</h2>
              <span class="shortcuts-help-platform">
                {platform() === "mac" ? "macOS" : "Windows / Linux"}
              </span>
            </div>
            <div
              class="shortcuts-help-body"
              ref={bodyRef}
              role="region"
              aria-label={(useLocale(), m.shortcuts_title())}
              tabindex={0}
            >
              <For each={[...grouped().keys()]}>
                {(groupName) => (
                  <section class="shortcuts-help-group">
                    <h3 class="shortcuts-help-group-title">
                      {(useLocale(), resolveMessage(GROUP_TITLE_KEYS[groupName]))}
                    </h3>
                    <ul class="shortcuts-help-list">
                      <For each={grouped().get(groupName) ?? []}>
                        {(shortcut) => <Row shortcut={shortcut} platform={platform()} />}
                      </For>
                    </ul>
                  </section>
                )}
              </For>
            </div>
          </div>
        </div>
      </Portal>
    </Show>
  );
}

function Row(props: { shortcut: ShortcutDescriptor; platform: Platform }) {
  return (
    <li class="shortcuts-help-row">
      <span class="shortcuts-help-desc">
        {(useLocale(), resolveMessage(props.shortcut.descriptionKey))}
      </span>
      <span class="shortcuts-help-keys">
        <For each={keysInForce(props.shortcut.id, props.platform)}>
          {(token, index) => (
            <>
              <Show when={index() > 0}>
                <span class="shortcuts-help-key-sep">+</span>
              </Show>
              <kbd class="shortcuts-help-key">{KEY_CAPS[token] ?? token}</kbd>
            </>
          )}
        </For>
      </span>
    </li>
  );
}
