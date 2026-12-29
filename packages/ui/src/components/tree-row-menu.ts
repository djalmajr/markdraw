import type { JSX } from "@solidjs/web";

/** One row of the file-item menu, opened by a right click and by the ⋮ button.
 *  `label` is a Paraglide thunk so the menu tracks the locale signal. `shortcut` is a string (mono label)
 *  or an element (glyph); absent for actions without a shortcut. */
export interface TreeMenuEntry {
  id: string;
  icon: JSX.Element;
  label: () => string;
  onSelect: () => void;
  shortcut?: JSX.Element | string;
  separatorBefore?: boolean;
  itemClass: string;
}

/** What the tree's one shared row menu shows: the row that asked builds its
 *  entries when the menu renders, from its own props and the app state then. */
export interface TreeMenuRequest {
  /** `${rootId}:${path}` of the row that asked, for its ⋮ button's aria-expanded. */
  key: string;
  build: () => TreeMenuEntry[];
  /** Where the focus goes when the menu closes. The menu asks for it, and only when the
   *  focus is not somewhere else already: a key can close it to go to the other pane. */
  finalFocus: () => HTMLElement | "none";
}
