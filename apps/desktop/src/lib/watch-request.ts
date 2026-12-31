/** What the page tells Rust to watch (MRK-408, C3/D9).
 *
 * Only the closed folders open on demand, the open roots, the two tree
 * options and the documents open in tabs matter to the watch. Expanding an
 * ordinary folder or typing in a document changes none of them.
 */

import { normalizeEventPath } from "./file-loader.ts";

export interface WatchRequest {
  paths: string[];
  includeHiddenEntries: boolean;
  respectGitignore: boolean;
  opened: string[];
  documents: string[];
}

export interface WatchTreeNode {
  path: string;
  kind?: string;
  unread?: boolean;
  onDemand?: boolean;
  children?: WatchTreeNode[];
}

export interface WatchRequestInputs {
  paths: string[];
  includeHiddenEntries: boolean;
  respectGitignore: boolean;
  /** Absolute paths of the on-demand folders currently expanded. */
  opened: string[];
  /** Absolute paths of the documents open in tabs (also parked ones). */
  documents: Iterable<string>;
}

/** Relative paths of folders the tree does not read whole: closed ones
 *  (`unread`) and ones read one level at a time (`onDemand`). */
export function onDemandPaths(entries: Iterable<WatchTreeNode>): Set<string> {
  const found = new Set<string>();
  const pending = [...entries];
  while (pending.length > 0) {
    const entry = pending.pop()!;
    if (entry.unread || entry.onDemand) found.add(entry.path);
    if (entry.children) {
      for (const child of entry.children) pending.push(child);
    }
  }
  return found;
}

/** Only the folders on the way to an expanded path — and their siblings at
 *  those levels — are walked. A subtree with nothing expanded inside it is
 *  never touched, and `children` of a leaf is never read. */
export function watchOpenedPaths(
  roots: Iterable<{ id: string; entries: WatchTreeNode[] }>,
  rootByRootId: (rootId: string) => string | undefined,
  expandedByRootId: (rootId: string) => Iterable<string>,
): string[] {
  const opened: string[] = [];
  for (const root of roots) {
    const abs = rootByRootId(root.id);
    if (!abs) continue;
    const expanded = new Set(expandedByRootId(root.id));
    if (expanded.size === 0) continue;
    const onWay = new Set<string>();
    for (const path of expanded) {
      const parts = path.split("/");
      for (let i = 1; i <= parts.length; i++) {
        onWay.add(parts.slice(0, i).join("/"));
      }
    }
    // Walk the top-level array, but descend only into folders on the way.
    const stack: WatchTreeNode[] = [...root.entries].reverse();
    while (stack.length > 0) {
      const entry = stack.pop()!;
      if (!onWay.has(entry.path)) continue;
      if (entry.unread || entry.onDemand) opened.push(`${abs}/${entry.path}`);
      const children = entry.children;
      if (children) {
        for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
      }
    }
  }
  return opened;
}

/** The request for the current page state. Reading it never walks the tree. */
export function buildWatchRequest(inputs: WatchRequestInputs): WatchRequest {
  return {
    paths: inputs.paths,
    includeHiddenEntries: inputs.includeHiddenEntries,
    respectGitignore: inputs.respectGitignore,
    opened: inputs.opened,
    documents: [...new Set(inputs.documents)].sort(),
  };
}

/** Stable identity of a request: two requests with the same key tell Rust
 *  exactly the same thing, whatever the order of roots, opened folders or
 *  tabs was. */
export function watchRequestKey(req: WatchRequest): string {
  return JSON.stringify([
    [...req.paths].sort(),
    req.includeHiddenEntries,
    req.respectGitignore,
    [...req.opened].sort(),
    [...new Set(req.documents)].sort(),
  ]);
}

/** The next request to send, or `undefined` when nothing asked changed. */
export function nextWatchRequest(
  previousKey: string | undefined,
  req: WatchRequest,
): { key: string; request: WatchRequest } | undefined {
  const key = watchRequestKey(req);
  return key === previousKey ? undefined : { key, request: req };
}

/** The changed paths that the watch of the document in front does not hear too.
 *  Rust writes every path with `/`; the folder is written as it was opened, on
 *  Windows with `\`. */
export function withoutFocused(changed: readonly string[], focused: readonly string[]): string[] {
  const heard = new Set(focused.map(normalizeEventPath));
  return changed.filter((path) => !heard.has(normalizeEventPath(path)));
}
