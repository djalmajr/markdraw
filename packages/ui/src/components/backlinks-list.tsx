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

/** The last part of a folder id: the name of the open folder. */
function folderName(rootId: string | undefined): string | undefined {
  if (!rootId) return undefined;
  const parts = rootId.replace(/\/+$/, "").split("/");
  return parts.at(-1) || undefined;
}

/**
 * What a row shows. Without equal names the label stays as given. When
 * two rows share a name, each one shows the path inside its open folder;
 * when the paths are equal too, the name of the open folder goes first.
 */
export function backlinkRowLabel(entries: readonly BacklinkEntry[], entry: BacklinkEntry): string {
  const base = entry.path.includes("/")
    ? entry.path.slice(entry.path.lastIndexOf("/") + 1)
    : entry.path;
  if (entries.filter((other) => other.path === entry.path).length === 1
    && entries.filter((other) =>
      (other.path.includes("/") ? other.path.slice(other.path.lastIndexOf("/") + 1) : other.path) === base
    ).length === 1) return entry.label;
  if (entries.filter((other) => other.path === entry.path).length === 1) return entry.path;
  const folder = folderName(entry.rootId);
  return folder ? `${folder}/${entry.path}` : entry.path;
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
