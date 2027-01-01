import { For, Show } from "solid-js";
import * as m from "@markdraw/i18n";
import { useLocale } from "@markdraw/i18n/solid";

export interface BacklinkEntry {
  /** Workspace path of the linking source file. */
  path: string;
  /** Display label — typically the basename. */
  label: string;
  /** Optional rootId so the click handler knows which workspace it
   *  belongs to (a single Markdraw window can have multiple roots). */
  rootId?: string;
}

export interface BacklinksListProps {
  /** Sources that reference the current document. Empty array → the
   *  empty-state message. */
  entries: BacklinkEntry[];
  /** Callback when the user clicks a row. The host resolves the
   *  click into a `loadFileContent` / `loadInActiveTab` call. */
  onSelect: (entry: BacklinkEntry) => void;
}

const nameOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/** The name of an open folder, after as many of the folders above it as it takes
 *  to tell it from the `others`; with none left, its whole address. */
function folderLabel(rootId: string, others: readonly string[]): string {
  const partsOf = (id: string) => id.split(/[\\/]+/).filter(Boolean);
  const parts = partsOf(rootId);
  for (let count = 1; count <= parts.length; count += 1) {
    const label = parts.slice(-count).join("/");
    if (others.every((other) => partsOf(other).slice(-count).join("/") !== label)) return label;
  }
  return rootId;
}

/**
 * What a row shows. Without equal names the label stays as given. When
 * two rows share a name, each one shows the path inside its open folder;
 * when the paths are equal too, the name of the open folder goes first.
 */
export function backlinkRowLabel(entries: readonly BacklinkEntry[], entry: BacklinkEntry): string {
  if (entries.filter((other) => nameOf(other.path) === nameOf(entry.path)).length === 1) return entry.label;
  const samePath = entries.filter((other) => other.path === entry.path);
  if (samePath.length === 1 || !entry.rootId) return entry.path;
  const others = samePath.flatMap(({ rootId }) => (rootId && rootId !== entry.rootId ? [rootId] : []));
  return `${folderLabel(entry.rootId, others)}/${entry.path}`;
}

/**
 * Pure list of inbound references for the active document. Lives
 * inside the right gutter, beneath the TOC. Visibility is owned by
 * the panel host (`<Show>` around this component) — the list itself
 * always renders, falling back to the empty-state copy when there
 * are no entries to show.
 */
export function BacklinksList(props: BacklinksListProps) {
  return (
    <section class="backlinks-section">
      <Show
        when={props.entries.length > 0}
        fallback={
          <p class="backlinks-empty">{(useLocale(), m.backlinks_empty())}</p>
        }
      >
        <ul class="backlinks-tree">
          <For each={props.entries}>
            {(entry) => {
              const label = backlinkRowLabel(props.entries, entry);
              const title = label === entry.label ? entry.path : label;
              return (
                <li class="backlinks-item">
                  <button
                    class="backlinks-link"
                    type="button"
                    title={title}
                    aria-label={label}
                    onClick={() => props.onSelect(entry)}
                  >
                    {label}
                  </button>
                </li>
              );
            }}
          </For>
        </ul>
      </Show>
    </section>
  );
}
