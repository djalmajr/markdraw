import * as v from "valibot";
import { RecentFileSchema, type RecentFile, safeJsonParse, tryParse } from "./schemas.ts";

const LEGACY_STORAGE_KEY = "markdraw-recent-files";
const STORAGE_KEY = "markdraw-recent-files-v2";
const MAX_RECENT = 10;

const RecentFileListSchema = v.array(RecentFileSchema);

function readRecentFiles(): RecentFile[] {
  localStorage.removeItem(LEGACY_STORAGE_KEY);

  // Validate the whole list shape at the storage boundary. The schema
  // is permissive (`v.array(RecentFileSchema)`) so individual broken
  // entries fail the parse — that's intentional: a list with one
  // garbage entry should not nuke the rest. We fall back to
  // per-element tryParse below to preserve the surviving entries.
  const list = safeJsonParse(localStorage.getItem(STORAGE_KEY), v.array(v.unknown()));
  if (!list) return [];

  const files: RecentFile[] = [];
  for (const item of list) {
    const file = tryParse(RecentFileSchema, item);
    if (file) files.push(file);
  }
  return files.slice(0, MAX_RECENT);
}

const absolutePath = (file: RecentFile) => `${file.rootPath}/${file.path}`;
const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const isWithin = (path: string, parent: string) => path === parent || path.startsWith(`${parent}/`);

function getRecentFiles(): RecentFile[] {
  return readRecentFiles();
}

/** Puts the file first, or before the first one that `isOlder` says is older. */
function addRecentFile(file: RecentFile, isOlder: (other: RecentFile) => boolean = () => true): RecentFile[] {
  // Validate input at the API boundary too — callers may pass user-shaped data.
  const validated = v.parse(RecentFileSchema, file);
  // By where the file is: two open folders can hold it, one inside the other.
  const files = readRecentFiles().filter((recentFile) => absolutePath(recentFile) !== absolutePath(validated));

  const place = files.findIndex(isOlder);
  files.splice(place < 0 ? files.length : place, 0, validated);
  const trimmed = files.slice(0, MAX_RECENT);
  localStorage.setItem(STORAGE_KEY, JSON.stringify(trimmed));
  return trimmed;
}

function removeRecentFile(path: string, rootPath: string): RecentFile[] {
  const files = readRecentFiles().filter((recentFile) => {
    return !(recentFile.path === path && recentFile.rootPath === rootPath);
  });
  localStorage.setItem(STORAGE_KEY, JSON.stringify(files));
  return files;
}

/** `file` after the file or folder at `from` went to `to` (both absolute), or
 *  itself when it is not in there. `root` is the folder that has it when it left
 *  the one it was opened from. */
function movedRecentFile(file: RecentFile, from: string, to: string, root: Pick<RecentFile, "rootName" | "rootPath">): RecentFile {
  const path = absolutePath(file);
  if (!isWithin(path, from)) return file;
  const now = to + path.slice(from.length);
  if (isWithin(file.rootPath, from)) {
    // The folder it was opened from has the new name, or is in the one that has.
    const rootPath = to + file.rootPath.slice(from.length);
    return { ...file, rootName: baseName(rootPath), rootPath };
  }
  const { rootName, rootPath } = isWithin(now, file.rootPath) ? file : root;
  return { name: baseName(now), path: now.slice(rootPath.length + 1), rootName, rootPath };
}

/** The file or folder at `from` is now at `to` (both absolute): its files keep
 *  their place in the list, with the new name. */
function moveRecentFiles(from: string, to: string, root: Pick<RecentFile, "rootName" | "rootPath">): RecentFile[] {
  const moved = new Set<RecentFile>();
  const files = readRecentFiles().map((file) => {
    const next = movedRecentFile(file, from, to, root);
    if (next !== file) moved.add(next);
    return next;
  });
  // An older entry of the new name is of a file that is no longer there.
  const taken = new Set([...moved].map(absolutePath));
  const kept = files.filter((file) => moved.has(file) || !taken.has(absolutePath(file)));
  localStorage.setItem(STORAGE_KEY, JSON.stringify(kept));
  return kept;
}

/** The file or folder at this absolute path is gone. */
function removeRecentFilesAt(path: string): RecentFile[] {
  const files = readRecentFiles().filter((file) => !isWithin(absolutePath(file), path));
  localStorage.setItem(STORAGE_KEY, JSON.stringify(files));
  return files;
}

function clearRecentFiles(): void {
  localStorage.removeItem(STORAGE_KEY);
  localStorage.removeItem(LEGACY_STORAGE_KEY);
}

export {
  type RecentFile,
  RecentFileListSchema,
  absolutePath as recentFilePath,
  addRecentFile,
  clearRecentFiles,
  getRecentFiles,
  isWithin as isPathWithin,
  moveRecentFiles,
  movedRecentFile,
  removeRecentFile,
  removeRecentFilesAt,
};
