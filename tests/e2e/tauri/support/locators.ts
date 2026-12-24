// Locators for names the app shows in more than one place. A file name is on
// its row of the tree, on its tab and in the `@` list of the chat, and all
// three can be buttons: `dnd-kit` gives the tree rows `role="button"` in an
// animation frame, so only once the window draws. A locator by role and name
// alone finds one or two elements depending on that.
import type { Locator, Screen } from "e2e";

/** The tabs of a file, in document order: only a tab holds a "Close Tab". */
export function fileTabs(screen: Screen, name: string): Locator {
  return screen
    .getByRole("button", name)
    .filter({ has: screen.getByRole("button", "Close Tab") });
}

/** The entry of a file in the `@` list: the only one that shows its path too. */
export function mentionEntry(screen: Screen, path: string): Locator {
  const label = path.split("/").pop() ?? path;
  return screen
    .getByRole("button")
    .filter({ has: screen.getByText(path).nth(label === path ? 1 : 0) });
}
