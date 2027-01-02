import { invoke } from "./chaos-invoke.ts";
import type { FSEntry } from "@markdraw/core/types.ts";
import type { TreeChangesAnswer } from "./tree-changes.ts";

export type { FSEntry };

export async function openDirectory(): Promise<string | null> {
  return await invoke<string | null>("open_directory_dialog", { callId: crypto.randomUUID() });
}

/** Asks where to save a file. The id: see `invoke_once.rs`. */
export async function saveFileDialog(
  defaultDir: string | null,
  defaultName: string,
): Promise<string | null> {
  return await invoke<string | null>("save_file_dialog", {
    callId: crypto.randomUUID(),
    defaultDir,
    defaultName,
  });
}

export async function readTree(
  rootPath: string,
  includeHiddenEntries = false,
  respectGitignore = false,
  opened: readonly string[] = [],
): Promise<FSEntry[]> {
  return await invoke<FSEntry[]>("read_dir", {
    includeHiddenEntries,
    respectGitignore,
    path: rootPath,
    opened: [...opened],
  });
}

export type { TreeChangesAnswer } from "./tree-changes.ts";

/** The partial re-read of `read_dir_changes`: only the folders that hold
 *  one of `changed` (relative to the root, `/`-joined), with the options
 *  and the opened folders of `readTree`. */
export async function readTreeChanges(
  rootPath: string,
  includeHiddenEntries = false,
  respectGitignore = false,
  opened: readonly string[] = [],
  changed: readonly string[] = [],
): Promise<TreeChangesAnswer> {
  return await invoke<TreeChangesAnswer>("read_dir_changes", {
    changed: [...changed],
    includeHiddenEntries,
    opened: [...opened],
    path: rootPath,
    respectGitignore,
  });
}

export async function readFileContent(filePath: string): Promise<string> {
  return await invoke<string>("read_file", { path: filePath });
}

export async function readFileByPath(
  rootPath: string,
  relativePath: string,
): Promise<string | null> {
  try {
    return await invoke<string>("read_file_relative", {
      root: rootPath,
      relativePath,
    });
  } catch {
    return null;
  }
}

export async function readFilesRelative(
  rootPath: string,
  paths: string[],
): Promise<Map<string, string>> {
  const result = await invoke<Record<string, string>>("read_files_relative", {
    root: rootPath,
    paths,
  });
  return new Map(Object.entries(result));
}

/** Renames, moves and deletes the caller has no answer to yet, by the absolute
 *  path they take away. `done` tells whether they did. */
const removals = new Set<{ path: string; done: Promise<boolean> }>();

async function removing(path: string, operation: Promise<void>): Promise<void> {
  const removal = { path, done: operation.then(() => true, () => false) };
  removals.add(removal);
  try {
    await operation;
  } finally {
    removals.delete(removal);
  }
}

/** Writes the text of a file. Rejects when a rename, move or delete that was
 *  still going on when this was called, or that started while this waited for
 *  one, took the file away: its old name must not come back, and the text stays
 *  unsaved in its tab, which gets the new name.
 *
 *  The backend refuses such a write too, but only while the removal runs there.
 *  Between its end and the moment the page knows about it, only the page can
 *  tell that the write came from before. */
export async function writeFile(
  filePath: string,
  content: string,
): Promise<void> {
  const removal = () => [...removals].find(({ path }) => filePath === path || filePath.startsWith(`${path}/`));
  for (let running = removal(); running; running = removal()) {
    if (await running.done) throw new Error("The file was renamed, moved or deleted before it was saved");
    // It failed. Its caller may not know yet, and must not be waited for again.
    removals.delete(running);
  }
  await invoke("write_file", { path: filePath, content });
}

export async function renameFile(
  rootPath: string,
  oldRelative: string,
  newRelative: string,
): Promise<void> {
  await removing(`${rootPath}/${oldRelative}`, invoke("rename_file", {
    root: rootPath,
    oldRelative,
    newRelative,
  }));
}

export async function trashPath(
  rootPath: string,
  relative: string,
): Promise<void> {
  await removing(`${rootPath}/${relative}`, invoke("trash_path", { root: rootPath, relative }));
}

export async function createFile(
  rootPath: string,
  relative: string,
): Promise<void> {
  await invoke("create_file", { root: rootPath, relative });
}

export async function createDir(
  rootPath: string,
  relative: string,
): Promise<void> {
  await invoke("create_dir", { root: rootPath, relative });
}

export async function copyPath(
  srcRoot: string,
  fromRelative: string,
  dstRoot: string,
  toRelative: string,
): Promise<void> {
  await invoke("copy_path", { srcRoot, fromRelative, dstRoot, toRelative });
}

export async function movePath(
  srcRoot: string,
  srcRelative: string,
  dstRoot: string,
  dstRelative: string,
): Promise<void> {
  await removing(`${srcRoot}/${srcRelative}`, invoke("move_path", { srcRoot, srcRelative, dstRoot, dstRelative }));
}

export interface FileMatch {
  /** Workspace-relative, forward-slash path. */
  path: string;
  /** 0-indexed line in the source file. */
  line_number: number;
  /** Verbatim text of the matched line (no normalization). */
  line_text: string;
  /** Byte offset where the match begins inside `line_text`. */
  column_start: number;
  /** Byte offset where the match ends (exclusive). */
  column_end: number;
}

export interface FindInFilesOptions {
  caseSensitive?: boolean;
  includeHiddenEntries?: boolean;
}

export async function findInFiles(
  rootPath: string,
  query: string,
  options: FindInFilesOptions = {},
): Promise<FileMatch[]> {
  return await invoke<FileMatch[]>("find_in_files", {
    root: rootPath,
    query,
    caseSensitive: options.caseSensitive ?? false,
    includeHiddenEntries: options.includeHiddenEntries ?? false,
  });
}
