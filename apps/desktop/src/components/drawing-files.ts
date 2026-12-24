// Every read and write of an open `.excalidraw` file goes through here
// (MRK-185). The changes of a drawing outlive its canvas: a tab switch, a
// rename and the exit of the app all remove the canvas while a change may still
// wait for the disk. Changes are kept per path, so each one is written once, in
// order, and to the name the file has at that moment.
import { invoke } from "@tauri-apps/api/core";
import type { FSEntry } from "@markdraw/core/types.ts";
import type { Scene } from "./excalidraw-frame.tsx";
import { joinRelative } from "../lib/fs-paths.ts";

const WRITE_DELAY_MS = 400;
const RETRY_DELAY_MS = 400;
/** Longer than the 80 ms the drawing page waits before it reports a change. */
const PAGE_DELAY_MS = 120;
const QUIT_LIMIT_MS = 2_000;

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export type DrawingContent = { scene: Scene } | { problem: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Some programs write an empty map as an empty list. */
const isEmptyList = (value: unknown) => Array.isArray(value) && value.length === 0;

/** The scene in the text of a `.excalidraw` file, or why it is not a drawing.
 *  A file with no text is a new, blank drawing. */
export function parseDrawing(text: string): DrawingContent {
  if (text.trim() === "") return { scene: { appState: {}, elements: [], files: {} } };
  let json: unknown;
  try {
    json = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (error) {
    return { problem: messageOf(error) };
  }
  if (!isRecord(json)) return { problem: "the content is not a JSON object" };
  const { elements, type } = json;
  const appState = isEmptyList(json.appState) ? {} : json.appState;
  const files = isEmptyList(json.files) ? {} : json.files;
  // Excalidraw's own files may leave `elements` out, but then say their type.
  const list = elements == null && type === "excalidraw" ? [] : elements;
  // A null between the shapes holds nothing. A list of only nulls has no shapes.
  const shapes = Array.isArray(list) && list.some(isRecord) ? list.filter((shape) => shape !== null) : list;
  if (!Array.isArray(shapes) || !shapes.every(isRecord)) {
    return { problem: '"elements" is not a list of shapes' };
  }
  if (appState != null && !isRecord(appState)) return { problem: '"appState" is not an object' };
  if (files != null && !isRecord(files)) return { problem: '"files" is not an object' };
  return { scene: { appState: appState ?? {}, elements: shapes, files: files ?? {} } };
}

/** The file behind one canvas. It follows the file when it is renamed. */
export interface DrawingFile {
  /** The text of the file, or the change that is still on its way to it. */
  read: () => Promise<string>;
  /** Writes `content` after a short delay; a newer change replaces it. */
  change: (content: string) => void;
  /** Forgets a change that was not written yet. One that the disk refused stays
   *  in memory, but is not written by itself. */
  discard: () => void;
  /** The canvas is gone: writes what is pending at once. */
  close: () => void;
}

interface Change {
  path: string;
  content: string;
  /** Place of `content` among all the changes: a higher one is newer. */
  order: number;
  /** `content` was not handed to the disk yet. */
  dirty: boolean;
  failed: boolean;
  timer?: ReturnType<typeof setTimeout>;
  writing?: Promise<void>;
  onError: (path: string, message: string) => void;
}

/** A rename, move or delete that is running. */
interface Relocation {
  from: string;
  /** Null when the file is being deleted. */
  to: string | null;
  done: Promise<void>;
}

const isWithin = (path: string, parent: string) => path === parent || path.startsWith(`${parent}/`);

export function createDrawingFiles(disk: {
  read: (path: string) => Promise<string>;
  write: (path: string, content: string) => Promise<unknown>;
}) {
  const changes = new Map<string, Change>();
  const open = new Set<{ path: string }>();
  const relocations = new Set<Relocation>();
  let lastOrder = 0;

  const isCurrent = (change: Change) => changes.get(change.path) === change;
  // The new name waits too: a change under it may be older than the one that is
  // still under the old name, or newer.
  const relocationOf = (path: string) =>
    [...relocations].find(({ from, to }) => isWithin(path, from) || (to !== null && isWithin(path, to)));

  function forget(change: Change) {
    clearTimeout(change.timer);
    if (isCurrent(change)) changes.delete(change.path);
  }

  async function write(change: Change) {
    for (let retries = 1; ; retries -= 1) {
      change.dirty = false;
      try {
        await disk.write(change.path, change.content);
        change.failed = false;
        if (!change.dirty) forget(change);
        return;
      } catch (error) {
        // Retry once: the common cause on Windows is a short lock (antivirus or
        // OneDrive scanning a new file). Then tell the host.
        if (retries > 0) {
          await delay(RETRY_DELAY_MS);
          if (!isCurrent(change)) return;
          continue;
        }
        if (!isCurrent(change)) return;
        change.failed = true;
        const message = messageOf(error);
        console.error(`[excalidraw] failed to save ${change.path}: ${message}`);
        change.onError(change.path, message);
        return;
      }
    }
  }

  /** Writes `change` now, after the write that is already running. One write at
   *  a time per file: an older one can never land after a newer one. */
  async function writeNow(change: Change): Promise<void> {
    clearTimeout(change.timer);
    while (change.writing) await change.writing;
    if (!change.dirty || !isCurrent(change)) return;
    change.writing = write(change).finally(() => { change.writing = undefined; });
    await change.writing;
  }

  /** Like `writeNow`, but a file on its way to another name is written there. */
  async function save(change: Change): Promise<void> {
    for (let moving = relocationOf(change.path); moving; moving = relocationOf(change.path)) await moving.done;
    await writeNow(change);
  }

  function openFile(path: string, onError: Change["onError"]): DrawingFile {
    const file = { path };
    open.add(file);
    return {
      async read() {
        // A rename that carries a change writes it when it ends; until then the
        // new name still has the old drawing.
        const carrier = [...relocations].find(({ from, to }) =>
          to !== null && isWithin(file.path, to) && changes.has(from + file.path.slice(to.length)));
        await carrier?.done;
        return changes.get(file.path)?.content ?? disk.read(file.path);
      },
      change(content) {
        if (!open.has(file)) return;
        const order = ++lastOrder;
        let change = changes.get(file.path);
        if (!change) {
          change = { path: file.path, content, order, dirty: true, failed: false, onError };
          changes.set(file.path, change);
        }
        Object.assign(change, { content, order, dirty: true, onError });
        clearTimeout(change.timer);
        const pending = change;
        change.timer = setTimeout(() => void save(pending), WRITE_DELAY_MS);
      },
      discard() {
        const change = changes.get(file.path);
        if (!change) return;
        if (change.failed) change.dirty = false;
        else forget(change);
      },
      close() {
        if (!open.delete(file)) return;
        const change = changes.get(file.path);
        if (!change) return;
        if (change.failed) change.dirty = true;
        void save(change).then(() => {
          // Nobody is left to try again; the host was told about the failure.
          if (change.failed && ![...open].some(({ path }) => path === change.path)) forget(change);
        });
      },
    };
  }

  /**
   * Runs `action`, which renames, moves (`to`) or deletes (`to` null) the file
   * or folder at `from`. What is pending is written before it, and a change
   * made while it runs goes to the new name. After a delete nothing is written.
   */
  async function relocate<T>(from: string, to: string | null, action: () => Promise<T>): Promise<T> {
    const overlaps = (path: string | null) =>
      path !== null && [from, to].some((other) => other !== null && (isWithin(path, other) || isWithin(other, path)));
    for (;;) {
      const running = [...relocations].find((other) => overlaps(other.from) || overlaps(other.to));
      if (!running) break;
      await running.done;
    }
    let finish = () => {};
    const done = new Promise<void>((resolve) => { finish = resolve; });
    const relocation = { from, to, done };
    relocations.add(relocation);
    const affected = () => [...changes.values()].filter(({ path }) => isWithin(path, from));
    try {
      await Promise.all(affected().map(writeNow));
      const result = await action();
      for (const change of affected()) {
        forget(change);
        if (to === null) continue;
        change.path = to + change.path.slice(from.length);
        change.dirty = true;
        // Two canvases can change the file while it moves, one under each name.
        // The newer change stays.
        const other = changes.get(change.path);
        if (other && other.order > change.order) continue;
        changes.set(change.path, change);
      }
      for (const file of open) {
        if (!isWithin(file.path, from)) continue;
        if (to === null) open.delete(file);
        else file.path = to + file.path.slice(from.length);
      }
      return result;
    } finally {
      relocations.delete(relocation);
      const kept = [...changes.values()].filter(({ path }) => isWithin(path, to ?? from) || isWithin(path, from));
      for (const change of kept) void writeNow(change);
      finish();
    }
  }

  /** Writes every pending change, and waits for the ones being written, for at
   *  most `limitMs`. */
  async function saveAll(limitMs: number): Promise<void> {
    const work = async () => {
      if (open.size > 0) await delay(PAGE_DELAY_MS);
      await Promise.all([...changes.values()].map((change) => {
        if (change.failed) change.dirty = true;
        return save(change);
      }));
    };
    await Promise.race([work(), delay(limitMs)]);
  }

  /** Writes the pending change of one file, if there is one, also when its last
   *  write failed. */
  async function saveFile(path: string): Promise<void> {
    const change = changes.get(path);
    if (!change) return;
    if (change.failed) change.dirty = true;
    await save(change);
  }

  /** The change of a file that is not on disk yet, if there is one. */
  const unsaved = (path: string): string | undefined => changes.get(path)?.content;

  /** The host replaced the file: a change from before is not written any more. */
  function replaced(path: string): void {
    const change = changes.get(path);
    if (change) forget(change);
  }

  return { open: openFile, relocate, replaced, saveAll, saveFile, unsaved };
}

/** The files of the drawings open in this window. */
export const drawingFiles = createDrawingFiles({
  read: (path) => invoke<string>("read_file", { path }),
  write: (path, content) => invoke("write_file", { path, content }),
});

/** Ends the process with the last change of every drawing on disk. A write
 *  that hangs delays the exit by two seconds at most. */
export async function quitAfterSavingDrawings(exit: (code: number) => Promise<void>): Promise<void> {
  await drawingFiles.saveAll(QUIT_LIMIT_MS);
  await exit(0);
}

/** The rename, move and delete of the file tree, with the open drawings
 *  following the file (or folder) they act on. */
export function withOpenDrawings(deps: {
  rootPaths: () => Map<string, string>;
  folder: {
    handleRename: (entry: FSEntry, rootId: string, newName: string) => Promise<void>;
    handleMove: (entry: FSEntry, targetDirRel: string, rootId: string, targetRootId?: string) => Promise<void>;
    handleDelete: (entry: FSEntry, rootId: string) => Promise<void>;
  };
}) {
  const { folder } = deps;
  const absolute = (rootId: string, path: string) => `${deps.rootPaths().get(rootId)}/${path}`;
  return {
    rename(entry: FSEntry, rootId: string, newName: string): Promise<void> {
      const folderPath = entry.path.slice(0, entry.path.lastIndexOf("/") + 1);
      return drawingFiles.relocate(absolute(rootId, entry.path), absolute(rootId, folderPath + newName), () =>
        folder.handleRename(entry, rootId, newName));
    },
    move(entry: FSEntry, targetDirRel: string, rootId: string, targetRootId: string = rootId): Promise<void> {
      const target = absolute(targetRootId, joinRelative(targetDirRel, entry.name));
      return drawingFiles.relocate(absolute(rootId, entry.path), target, () =>
        folder.handleMove(entry, targetDirRel, rootId, targetRootId));
    },
    delete(entry: FSEntry, rootId: string): Promise<void> {
      return drawingFiles.relocate(absolute(rootId, entry.path), null, () => folder.handleDelete(entry, rootId));
    },
  };
}
