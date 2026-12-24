import type { Screen } from "e2e";
import type { TauriFixtures } from "e2e-tauri";

/**
 * Opens the "Workspace actions" menu of the only folder in the tree.
 *
 * `.workspace-root-actions` holds both the button and its menu, and rests at
 * opacity 0 until the header is hovered or focused
 * (`packages/ui/src/styles/index.css`). The engine's pointer is made of events,
 * which never match `:hover`, and `:focus-within` matches nothing while the
 * window is not in front. The menu itself is a popover: it is in the top layer,
 * where the opacity of that ancestor does not reach it, but e2e-tauri 0.4.0
 * leaves out everything inside an ancestor at opacity 0. So this sets what the
 * `:hover` rule sets, and the rest goes through the button a person clicks.
 */
export async function openWorkspaceMenu(
  screen: Screen,
  tauri: TauriFixtures["tauri"],
): Promise<void> {
  await tauri.evalJs(
    `(() => { const found = document.querySelectorAll('.workspace-root-actions'); if (found.length !== 1) throw new Error('expected one folder in the tree, found ' + found.length); found[0].style.opacity = '1'; found[0].style.pointerEvents = 'auto'; })()`,
  );
  await screen.getByRole("button", "Workspace actions").tap();
}
