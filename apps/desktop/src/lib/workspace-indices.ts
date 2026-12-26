// The references, the symbols and the anchors of the open folders (MRK-206).
//
// Each file keeps what it gave to the three indices. A file with a new text
// replaces only that part, and the indices are put together again from the parts:
// no other file is read or parsed.

import { buildAnchorIndex, type AnchorIndex } from "@markdraw/core/asciidoc-anchors.ts";
import { buildBacklinkIndex, type BacklinkIndex } from "@markdraw/core/backlinks.ts";
import { flattenWorkspace, type IndexedFile } from "@markdraw/core/file-index.ts";
import { normalizeLineEnds } from "@markdraw/core/line-ends.ts";
import type { WorkspaceRoot } from "@markdraw/core/types.ts";
import { isSupportedFile } from "@markdraw/core/utils.ts";
import { buildWorkspaceSymbols, type WorkspaceSymbol } from "@markdraw/core/workspace-symbols.ts";
import type { AnchorIndexState } from "./anchor-navigation.ts";
import { pathMatcher } from "./file-loader.ts";

interface Part {
  anchors: AnchorIndex;
  backlinks: BacklinkIndex;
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
      backlinks: buildBacklinkIndex(source),
      symbols: buildWorkspaceSymbols(source),
    };
  } catch (error) {
    // The save that brought the text did not fail.
    console.error(`Could not index ${file.path}:`, error);
    return null;
  }
}

export function createWorkspaceIndices({ readFile, publish }: WorkspaceIndicesDeps) {
  /** In the order of the tree, which is the one of the lists on the screen. */
  let files = new Map<string, KnownFile>();
  let anchors: AnchorIndex = new Map();

  function rebuild(): void {
    const backlinks: BacklinkIndex = new Map();
    const symbols: WorkspaceSymbol[] = [];
    anchors = new Map();
    for (const { part } of files.values()) {
      if (!part) continue;
      for (const [target, sources] of part.backlinks) {
        const known = backlinks.get(target);
        if (!known) backlinks.set(target, [...sources]);
        // The same path in two open folders is one source here.
        else for (const source of sources) if (!known.includes(source)) known.push(source);
      }
      for (const [id, locations] of part.anchors) {
        const known = anchors.get(id);
        if (known) known.push(...locations);
        else anchors.set(id, [...locations]);
      }
      for (const symbol of part.symbols) symbols.push(symbol);
    }
    publish({ backlinks, symbols });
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

  const keyOf = (file: IndexedFile) => `${file.rootId}\0${file.path}`;

  function filesAt(paths: readonly string[]): KnownFile[] {
    const { matches } = pathMatcher(paths);
    return [...files.values()].filter(({ path }) => matches(path));
  }

  return {
    /** The open folders or their trees changed: reads the files that are new. */
    setTree(roots: readonly WorkspaceRoot[], rootPaths: ReadonlyMap<string, string>): void {
      const before = files;
      files = new Map();
      let kept = 0;
      for (const file of flattenWorkspace(roots)) {
        const root = rootPaths.get(file.rootId);
        if (!root || !isSupportedFile(file.path)) continue;
        const path = `${root}/${file.path}`;
        const key = keyOf(file);
        const known = before.get(key);
        if (known?.path === path) {
          files.set(key, known);
          kept += 1;
        } else {
          files.set(key, { file, path, part: null, version: 0, pending: null });
        }
      }
      const unread = [...files.values()].filter(({ part, pending }) => !part && !pending);
      if (unread.length > 0) readAll(unread);
      else if (kept !== before.size) rebuild();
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
