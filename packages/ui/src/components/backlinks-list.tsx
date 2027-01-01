import { For, Show, createMemo } from "solid-js";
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
const partsOf = (path: string): string[] => path.split(/[\\/]+/).filter(Boolean);

/**
 * What each row shows. A name that no other row has stays as given. Rows that share a
 * name show the path inside their open folder; the ones that still look the same, as
 * many of the folders above as it takes to tell them apart.
 */
export function backlinkRowLabels(entries: readonly BacklinkEntry[]): string[] {
  const rows = entries.map((entry) => {
    const parts = [...partsOf(entry.rootId ?? ""), ...partsOf(entry.path)];
    const isAlone = entries.filter((other) => nameOf(other.path) === nameOf(entry.path)).length === 1;
    return { address: parts.join("/"), count: partsOf(entry.path).length, entry, label: isAlone ? entry.label : entry.path, parts };
  });
  for (;;) {
    // One file can have two rows, of a folder and of the one around it: nothing tells them apart.
    const alike = rows.filter((row) =>
      row.count <= row.parts.length && rows.some((other) => other.label === row.label && other.address !== row.address));
    if (alike.length === 0) return rows.map(({ label }) => label);
    for (const row of alike) {
      row.count += 1;
      row.label = row.count <= row.parts.length ? row.parts.slice(-row.count).join("/") : `${row.entry.rootId}/${row.entry.path}`;
    }
  }
}

/**
 * Pure list of inbound references for the active document. Lives
 * inside the right gutter, beneath the TOC. Visibility is owned by
 * the panel host (`<Show>` around this component) — the list itself
 * always renders, falling back to the empty-state copy when there
 * are no entries to show.
 */
export function BacklinksList(props: BacklinksListProps) {
  const rows = createMemo(() => {
    const entries = props.entries;
    return backlinkRowLabels(entries).map((label, i) => ({ entry: entries[i]!, label }));
  });
  return (
    <section class="backlinks-section">
      <Show
        when={rows().length > 0}
        fallback={
          <p class="backlinks-empty">{(useLocale(), m.backlinks_empty())}</p>
        }
      >
        <ul class="backlinks-tree">
          <For each={rows()}>
            {({ entry, label }) => {
              return (
                <li class="backlinks-item">
                  <button
                    class="backlinks-link"
                    type="button"
                    title={label === entry.label ? entry.path : label}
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
