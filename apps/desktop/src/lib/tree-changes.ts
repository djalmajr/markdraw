import type { FSEntry } from "@markdraw/core/types.ts";

/** An entry of an answer of `read_dir_changes` (`tree_changes.rs`). `kept` marks a
 *  folder that no changed path asked about: it has no children, and the page keeps
 *  the ones that it has. */
export type ChangedEntry = Omit<FSEntry, "children"> & { kept?: boolean; children?: ChangedEntry[] };

export interface TreeChangesAnswer {
  whole: boolean;
  folders: { path: string; entries: ChangedEntry[] }[];
}

/**
 * The tree of the page with the answer in it. What did not change keeps its objects,
 * up to the whole tree. Null when only a read of the whole root is right: the answer
 * says so, or it speaks of a folder that the page does not have, or has as `unread`.
 */
export function applyTreeChanges(tree: FSEntry[], answer: TreeChangesAnswer): FSEntry[] | null {
  if (answer.whole) return null;
  const answers = new Map(answer.folders.map(({ path, entries }) => [path, entries]));
  /** The folders above the answered ones. */
  const above = new Set<string>();
  for (const path of answers.keys()) {
    for (let at = path; at;) above.add((at = at.slice(0, Math.max(0, at.lastIndexOf("/")))));
  }
  let used = 0;
  let isWhole = false;

  const same = (old: FSEntry[], next: FSEntry[]) =>
    old.length === next.length && next.every((entry, i) => entry === old[i]) ? old : next;

  /** A folder that the page has, with the answers for it and for what is inside. */
  function inside(folder: FSEntry): FSEntry {
    if (!folder.children || folder.unread) {
      isWhole = true;
      return folder;
    }
    const children = listOf(folder.path, folder.children);
    return children === folder.children ? folder : { ...folder, children };
  }

  function listOf(path: string, old: FSEntry[]): FSEntry[] {
    const entries = answers.get(path);
    if (entries) {
      used += 1;
      return take(old, entries);
    }
    if (!above.has(path)) return old;
    return same(old, old.map((entry) => (answers.has(entry.path) || above.has(entry.path) ? inside(entry) : entry)));
  }

  function take(old: FSEntry[], entries: ChangedEntry[]): FSEntry[] {
    const before = new Map(old.map((entry) => [entry.path, entry]));
    return same(old, entries.map(({ kept, children, ...entry }) => {
      const one = before.get(entry.path);
      if (kept) {
        if (one) return inside(one);
        isWhole = true;
        return entry;
      }
      const isAlike = one?.kind === entry.kind && !one.children === !children
        && !one.unread === !entry.unread && !one.onDemand === !entry.onDemand;
      if (!children) return isAlike ? one : entry;
      const list = take(isAlike ? one.children! : [], children);
      return isAlike && list === one.children ? one : { ...entry, children: list };
    }));
  }

  const next = listOf("", tree);
  // An answer for a folder that the way down did not find.
  return isWhole || used !== answers.size ? null : next;
}
