import type { PaneManager } from "../composables/create-pane-manager.ts";
import type { PaneStore } from "../composables/create-pane-store.ts";
import { moveFocus } from "./palette-focus.tsx";

/** What the view of a pane adds to it: where the keyboard goes in that pane,
 *  null when the pane is not on the screen. */
export type FocusablePane = PaneStore & { focusTarget?: () => HTMLElement | null };

/** "Focus First Pane" and "Focus Second Pane": the pane is the active one, and
 *  what the person types next goes to its document. */
export function focusPane(manager: PaneManager, index: number): void {
  const pane = manager.panes()[index] as FocusablePane | undefined;
  if (!pane) return;
  manager.setActivePane(index);
  moveFocus(() => pane.focusTarget?.() ?? null);
}
