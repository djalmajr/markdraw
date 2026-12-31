import { createSignal } from "solid-js";

/**
 * MRK-116: the file tree's expanded-folders state, owned by the tree's host
 * instead of the FileTree component. The sidebar is a
 * `<Show when={props.showSidebar}>` (app-shell.tsx), which unmounts
 * FileTree on hide; with the state inside the component, the remounted tree
 * came back fully collapsed. The host (AppShell) creates one store and
 * passes it in, so expansion survives the hide/show toggle.
 *
 * Keyed by workspace root id. On desktop the id IS the folder's absolute
 * path (apps/desktop/src/lib/folder.ts, `id: path`), so closing a root and
 * reopening the same folder reuses the id: the store's owner (AppShell —
 * always mounted, unlike the tree) drops the entry when the root leaves the
 * open roots (`retainRoots`), and a reopened folder starts collapsed instead
 * of showing the previous visit's expansion.
 *
 * Reactivity: one signal holds a frozen Map<rootId, Set<path>>; every write
 * replaces the Map (and the touched root's Set), which is what notifies the
 * tree items — the same frozen-Set discipline FileTree used per root before
 * MRK-116, but with a single signal created once at store creation, so the
 * store never creates signals inside a child's render (where they would be
 * owned by that child and die with it).
 */
export interface FileTreeExpansion {
  isPathExpanded(rootId: string, path: string): boolean;
  /** The expanded paths of a root: the one list `read_dir` is sent, so
   *  expansion and "opened" can never disagree. */
  openPaths(rootId: string): string[];
  setPathExpanded(rootId: string, path: string, expanded: boolean): void;
  expandPaths(rootId: string, paths: string[]): void;
  /** A folder has a new path: it and the folders inside it are open there as
   *  they were at the old one, whatever was open at the new one before. */
  movePath(from: { rootId: string; path: string }, to: { rootId: string; path: string }): void;
  /** Whether the store holds an entry for `rootId` (never creates one). */
  hasRoot(rootId: string): boolean;
  /** Drop one root's entry — call when its workspace root closes. */
  dropRoot(rootId: string): void;
  /** Drop entries for every root not in `liveRootIds` (roots closed — the
   *  host prunes whenever its open-roots list changes, even while the tree
   *  is unmounted). */
  retainRoots(liveRootIds: Iterable<string>): void;
}

export function createFileTreeExpansion(): FileTreeExpansion {
  const [state, setState] = createSignal<Map<string, ReadonlySet<string>>>(new Map());

  // Every write starts from what `setState` hands it: `state()` still answers
  // from before the batch, and a second write in it would undo the first.

  /** Replace `rootId`'s Set via `mutate`; a null return means "no change". */
  function withRoot(rootId: string, mutate: (paths: Set<string>) => Set<string> | null): void {
    setState((current) => {
      const paths = mutate(new Set(current.get(rootId)));
      return paths === null ? current : new Map(current).set(rootId, paths);
    });
  }

  return {
    isPathExpanded(rootId, path) {
      return state().get(rootId)?.has(path) ?? false;
    },
    openPaths(rootId) {
      return [...(state().get(rootId) ?? [])];
    },
    setPathExpanded(rootId, path, expanded) {
      withRoot(rootId, (paths) => {
        if (paths.has(path) === expanded) return null;
        if (expanded) paths.add(path);
        else paths.delete(path);
        return paths;
      });
    },
    expandPaths(rootId, pathsToExpand) {
      withRoot(rootId, (paths) => {
        let changed = false;
        for (const p of pathsToExpand) {
          if (!paths.has(p)) { paths.add(p); changed = true; }
        }
        return changed ? paths : null;
      });
    },
    movePath(from, to) {
      const within = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`);
      const open: string[] = [];
      withRoot(from.rootId, (paths) => {
        for (const path of paths) if (within(path, from.path)) open.push(path);
        for (const path of open) paths.delete(path);
        return paths;
      });
      withRoot(to.rootId, (paths) => {
        for (const path of [...paths]) if (within(path, to.path)) paths.delete(path);
        for (const path of open) paths.add(to.path + path.slice(from.path.length));
        return paths;
      });
    },
    hasRoot(rootId) {
      return state().has(rootId);
    },
    dropRoot(rootId) {
      setState((current) => {
        if (!current.has(rootId)) return current;
        const map = new Map(current);
        map.delete(rootId);
        return map;
      });
    },
    retainRoots(liveRootIds) {
      const live = liveRootIds instanceof Set ? liveRootIds : new Set(liveRootIds);
      setState((current) => {
        const map = new Map([...current].filter(([rootId]) => live.has(rootId)));
        return map.size === current.size ? current : map;
      });
    },
  };
}