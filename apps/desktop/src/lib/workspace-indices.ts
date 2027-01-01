// The references, the symbols and the anchors of the open folders (MRK-206).
//
// Each file keeps what it gave to the three indices. A file with a new text
// replaces only that part, and the indices are put together again from the parts:
// no other file is read or parsed.
//
// The list of files is not copied here (MRK-412): whether a folder has a file, its
// tree says.

import { buildAnchorIndex, type AnchorIndex } from "@markdraw/core/asciidoc-anchors.ts";
import { buildBacklinkIndex, extractIncludes, extractLinks, type BacklinkIndex, type LinkSource } from "@markdraw/core/backlinks.ts";
import { flattenWorkspace, type IndexedFile } from "@markdraw/core/file-index.ts";
import { normalizeLineEnds } from "@markdraw/core/line-ends.ts";
import type { FSEntry, QualifiedPath, WorkspaceRoot } from "@markdraw/core/types.ts";
import { isSupportedFile } from "@markdraw/core/utils.ts";
import { buildWorkspaceSymbols, type WorkspaceSymbol } from "@markdraw/core/workspace-symbols.ts";
import type { AnchorIndexState } from "./anchor-navigation.ts";
import { pathMatcher } from "./file-loader.ts";
import { resolveWrittenTarget } from "./navigation-target.ts";

interface Part {
  anchors: AnchorIndex;
  includes: string[];
  links: string[];
  symbols: WorkspaceSymbol[];
}

interface KnownFile {
  file: IndexedFile;
  /** Absolute. With a folder and its parent both open, two files have the same. */
  path: string;
  /** Null until the file is read, and when it cannot be read. */
  part: Part | null;
  /** Changes when a read starts and when a save ends: a read gives its text only
   *  when nothing newer started or ended meanwhile. */
  version: number;
  /** The end of the last group of reads this file waits for. */
  pending: Promise<void> | null;
}

interface WorkspaceIndicesDeps {
  readFile: (path: string) => Promise<string>;
  publish: (indices: { backlinks: BacklinkIndex; symbols: WorkspaceSymbol[] }) => void;
}

function partOf(file: IndexedFile, text: string): Part | null {
  const source = [{ rootId: file.rootId, rootName: file.rootName, path: file.path, content: normalizeLineEnds(text) }];
  try {
    return {
      anchors: buildAnchorIndex(source),
      includes: extractIncludes(source[0]!.content, file.path),
      links: extractLinks(source[0]!.content, file.path),
      symbols: buildWorkspaceSymbols(source),
    };
  } catch (error) {
    // The save that brought the text did not fail.
    console.error(`Could not index ${file.path}:`, error);
    return null;
  }
}

/** The entries of a folder by their path, made when a link first looks in it, and gone
 *  with its list: a document can have a thousand links, and a folder 300,000 files. */
const entriesByPath = new WeakMap<readonly FSEntry[], ReadonlyMap<string, FSEntry>>();

/** Whether the tree has a file at this path. */
function hasFile(entries: readonly FSEntry[], path: string): boolean {
  for (let level = entries, slash = -1; ;) {
    let byPath = entriesByPath.get(level);
    if (!byPath) entriesByPath.set(level, byPath = new Map(level.map((entry) => [entry.path, entry])));
    const found = byPath.get(path);
    if (found) return found.kind === "file";
    slash = path.indexOf("/", slash + 1);
    const children = slash < 0 ? undefined : byPath.get(path.slice(0, slash))?.children;
    if (!children) return false;
    level = children;
  }
}

/** Whether two trees list the same files in the same order. What did not change is
 *  the same object in both (`reconcileEntries` in create-app-state.ts). */
function isSameTree(before: readonly FSEntry[], now: readonly FSEntry[]): boolean {
  return before === now || (before.length === now.length && before.every((old, i) => {
    const entry = now[i]!;
    return old === entry
      || (old.kind === entry.kind && old.path === entry.path && isSameTree(old.children ?? [], entry.children ?? []));
  }));
}

export function createWorkspaceIndices({ readFile, publish }: WorkspaceIndicesDeps) {
  /** The documents, in the order of the tree, which is the one of the lists on the
   *  screen, and then the ones that only a tab has. */
  let files = new Map<string, KnownFile>();
  let anchors: AnchorIndex = new Map();
  let folders: ReadonlyMap<string, string> = new Map();
  /** The trees of the open folders, as the last `setTree` gave them. */
  let trees: ReadonlyMap<string, readonly FSEntry[]> = new Map();
  let names: ReadonlyMap<string, string> = new Map();
  /** The documents of the tabs, and the keys in `files` of the ones that no tree lists. */
  let inTabs: readonly QualifiedPath[] = [];
  let onlyInTabs: ReadonlySet<string> = new Set();

  /** The file that a link of `source` leads to, as a click on it finds it. */
  function targetOf(link: string, source: QualifiedPath): QualifiedPath | null {
    if (link.startsWith("../")) {
      const target = resolveWrittenTarget(link, folders as Map<string, string>, source.rootId);
      if (!target.stays || target.rootId === undefined) return null;
      const { path, rootId } = target;
      // With a folder and its parent both open, the parent has this source too,
      // and the same link there is the one that counts.
      if (rootId !== source.rootId && listedUnder(rootId, `${folders.get(source.rootId)}/${source.path}`)) return null;
      return { path, rootId };
    }
    const has = (rootId: string) => files.has(keyOf({ rootId, path: link })) || listedFile(rootId, link);
    // Its own folder first, also when no tree lists the file: it can be hidden.
    const other = has(source.rootId) ? undefined : [...folders.keys()].find(has);
    return { path: link, rootId: other ?? source.rootId };
  }

  /** Whether the tree of the folder lists a file at this path in it. */
  const listedFile = (rootId: string, path: string): boolean => hasFile(trees.get(rootId) ?? [], path);

  /** The same for a place on the disk. The path of a drive ends in a slash (`D:/`). */
  function listedUnder(rootId: string, place: string): boolean {
    const folder = folders.get(rootId)!.replace(/\/*$/, "/");
    return place.startsWith(folder) && listedFile(rootId, place.slice(folder.length));
  }

  function rebuild(): void {
    const sources: LinkSource[] = [];
    const symbols: WorkspaceSymbol[] = [];
    anchors = new Map();
    for (const { file, part } of files.values()) {
      if (!part) continue;
      sources.push({ rootId: file.rootId, path: file.path, includes: part.includes, links: part.links });
      for (const [id, locations] of part.anchors) {
        const known = anchors.get(id);
        if (known) known.push(...locations);
        else anchors.set(id, [...locations]);
      }
      for (const symbol of part.symbols) symbols.push(symbol);
    }
    publish({ backlinks: buildBacklinkIndex(sources, targetOf), symbols });
  }

  async function read(known: KnownFile): Promise<void> {
    const version = ++known.version;
    let part: Part | null = null;
    try {
      part = partOf(known.file, await readFile(known.path));
    } catch {
      // No permission, not text, or gone since the tree was read: it gives nothing.
    }
    if (known.version === version) known.part = part;
  }

  /** Reads these files, one after the other, and publishes once at the end. */
  function readAll(wanted: readonly KnownFile[]): void {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    for (const known of wanted) known.pending = pending;
    const isOpen = (known: KnownFile) => files.get(keyOf(known.file)) === known;
    void (async () => {
      for (const known of wanted) if (isOpen(known)) await read(known);
      for (const known of wanted) if (known.pending === pending) known.pending = null;
      rebuild();
    })().finally(finish);
  }

  const keyOf = ({ rootId, path }: QualifiedPath) => `${rootId}\0${path}`;

  /** Adds the document, with what was read of it before. */
  function add(rootId: string, path: string, before: ReadonlyMap<string, KnownFile>): void {
    const slash = path.lastIndexOf("/");
    const file: IndexedFile = { rootId, rootName: names.get(rootId)!, path, name: path.slice(slash + 1), parentDir: path.slice(0, Math.max(0, slash)) };
    const place = `${folders.get(rootId)}/${path}`;
    const known = before.get(keyOf(file));
    files.set(keyOf(file), known?.path === place ? known : { file, path: place, part: null, version: 0, pending: null });
  }

  /** The documents of the tabs that are in an open folder and that no tree lists. */
  function addOnlyInTabs(before: ReadonlyMap<string, KnownFile>): void {
    const added = new Set<string>();
    for (const { path, rootId } of inTabs) {
      const key = keyOf({ rootId, path });
      if (!folders.has(rootId) || !isSupportedFile(path) || files.has(key)) continue;
      add(rootId, path, before);
      added.add(key);
    }
    onlyInTabs = added;
  }

  function filesAt(paths: readonly string[]): KnownFile[] {
    const { matches } = pathMatcher(paths);
    return [...files.values()].filter(({ path }) => matches(path));
  }

  return {
    /** The open folders or their trees changed: reads the files that are new. */
    setTree(roots: readonly WorkspaceRoot[], rootPaths: ReadonlyMap<string, string>): void {
      const before = files;
      const treesBefore = trees;
      const isFolderClosed = [...folders.keys()].some((rootId) => !rootPaths.has(rootId));
      files = new Map();
      // In the order of the tree: a file can be in the first folder that has it.
      const open = roots.filter(({ id }) => rootPaths.has(id));
      folders = new Map(open.map(({ id }) => [id, rootPaths.get(id)!]));
      names = new Map(open.map(({ id, name }) => [id, name]));
      trees = new Map(open.map(({ entries, id }) => [id, entries]));
      const addDocuments = (root: WorkspaceRoot, entries: readonly FSEntry[]): void => {
        for (const { children, kind, path } of entries) {
          if (children) addDocuments(root, children);
          if (kind === "file" && isSupportedFile(path)) add(root.id, path, before);
        }
      };
      for (const root of open) addDocuments(root, root.entries);
      addOnlyInTabs(before);
      const unread = [...files.values()].filter(({ part, pending }) => !part && !pending);
      if (unread.length > 0) readAll(unread);
      // Where a link leads depends on what each folder has, and the lists follow
      // the order of the folders. New files are waited for, unless a folder left:
      // nothing of it can stay on the screen.
      const ids = [...trees.keys()];
      const isSame = ids.join("\0") === [...treesBefore.keys()].join("\0")
        && ids.every((id) => isSameTree(treesBefore.get(id)!, trees.get(id)!));
      if (isFolderClosed || (unread.length === 0 && !isSame)) rebuild();
    },

    /** The documents of the tabs. The tree does not read some folders by itself, and a
     *  document of one of them counts while a tab has it. No tree is walked here. */
    setTabs(documents: readonly QualifiedPath[]): void {
      inTabs = documents;
      const before = new Map([...onlyInTabs].map((key) => [key, files.get(key)!]));
      for (const key of before.keys()) files.delete(key);
      addOnlyInTabs(before);
      const opened = [...onlyInTabs].filter((key) => !before.has(key)).map((key) => files.get(key)!);
      if (opened.length > 0) readAll(opened);
      if ([...before.keys()].some((key) => !onlyInTabs.has(key))) rebuild();
    },

    /** The app wrote `text` in the file at this absolute path. */
    saved(path: string, text: string): void {
      const known = filesAt([path]);
      for (const each of known) {
        each.version += 1;
        each.part = partOf(each.file, text);
      }
      if (known.length > 0) rebuild();
    },

    /** These absolute paths changed on the disk. A folder stands for all in it. */
    changedOnDisk(paths: readonly string[]): void {
      const known = filesAt(paths);
      if (known.length > 0) readAll(known);
    },

    anchorState(): AnchorIndexState {
      for (const { pending } of files.values()) if (pending) return { index: null, pending };
      return { index: anchors, pending: null };
    },
  };
}

/** The documents of one open folder, for the search index of the chat. */
export function supportedFilesOf(roots: readonly WorkspaceRoot[], rootId: string): { path: string; mtime: number }[] {
  const root = roots.find((each) => each.id === rootId);
  if (!root) return [];
  return flattenWorkspace([root])
    .filter((file) => isSupportedFile(file.path))
    .map((file) => ({ path: file.path, mtime: 0 }));
}
