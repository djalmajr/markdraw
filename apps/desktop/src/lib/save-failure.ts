// MRK-219: what the person sees when a document could not be saved.
//
// `createSaveFailures` keeps, per document (root and path), whether the last
// text is on the disk, and answers with the notice each pane shows above it.
// `saveTextAs` is the "save somewhere else" of the drafts and of the notice.

import { createEffect, createSignal } from "solid-js";
import type { TabState } from "@markdraw/core/tabs.ts";
import * as m from "@markdraw/i18n";
import type { DocumentNotice } from "@markdraw/ui/components/pane-notice.tsx";
import type { PaneStore } from "@markdraw/ui/composables/create-pane-store.ts";
import { fileKey, type UnsavedTab } from "./close-unsaved-tabs.ts";

type SaveFailureReason = "no-space" | "no-permission" | "missing" | "other";

// The codes of the systems, as Rust writes them: "… (os error 28)". The text
// before the code is in the language of the system, and one number means
// different things on Windows and elsewhere.
const UNIX_CODES: Record<number, SaveFailureReason> = {
  1: "no-permission", // EPERM
  2: "missing", // ENOENT
  6: "missing", // ENXIO: the device is gone
  13: "no-permission", // EACCES
  19: "missing", // ENODEV
  20: "missing", // ENOTDIR: a folder of the path is a file now
  28: "no-space", // ENOSPC
  30: "no-permission", // EROFS
  69: "no-space", // EDQUOT on macOS
  70: "missing", // ESTALE on macOS: a network folder that changed
  116: "missing", // ESTALE on Linux
  122: "no-space", // EDQUOT on Linux
};
const WINDOWS_CODES: Record<number, SaveFailureReason> = {
  2: "missing", // ERROR_FILE_NOT_FOUND
  3: "missing", // ERROR_PATH_NOT_FOUND
  5: "no-permission", // ERROR_ACCESS_DENIED
  15: "missing", // ERROR_INVALID_DRIVE
  19: "no-permission", // ERROR_WRITE_PROTECT
  21: "missing", // ERROR_NOT_READY: the drive was taken out
  39: "no-space", // ERROR_HANDLE_DISK_FULL
  53: "missing", // ERROR_BAD_NETPATH
  55: "missing", // ERROR_DEV_NOT_EXIST
  67: "missing", // ERROR_BAD_NET_NAME
  112: "no-space", // ERROR_DISK_FULL
  1295: "no-space", // ERROR_DISK_QUOTA_EXCEEDED
};

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

function saveFailureReason(error: unknown, platform: string): SaveFailureReason {
  const code = /\(os error (\d+)\)/.exec(messageOf(error))?.[1];
  const codes = platform.startsWith("Win") ? WINDOWS_CODES : UNIX_CODES;
  return (code && codes[Number(code)]) || "other";
}

/** The whole message: which file, why, and that the text is not lost. */
export function saveFailureText(fileName: string, error: unknown, platform: string): string {
  const reasons: Record<SaveFailureReason, () => string> = {
    "no-space": m.save_failed_no_space,
    "no-permission": m.save_failed_no_permission,
    missing: m.save_failed_missing,
    other: () => m.save_failed_other({ message: messageOf(error).replace(/[.\s]+$/, "") }),
  };
  return [
    m.save_failed({ name: fileName }),
    reasons[saveFailureReason(error, platform)](),
    m.save_failed_text_kept(),
  ].join(" ");
}

/** The app itself renamed, moved or deleted the file before this save: fs.ts and
 *  file_queue.rs answer with the same words. The tab has the new name, and the
 *  next save uses it. */
const isRefused = (error: unknown) =>
  messageOf(error) === "The file was renamed, moved or deleted before it was saved";

/** "Save and close" wrote nothing because two panes hold different texts of the
 *  file (close-unsaved-tabs.ts): the disk refused nothing. */
const isConflict = (error: unknown) => messageOf(error).endsWith("have different buffers");

export interface DocumentCopy {
  pane: PaneStore;
  tab: TabState;
  text: string;
}

interface OpenCopy extends DocumentCopy {
  unsaved: boolean;
  /** The pane shows another file than its tab: the text may be of that one. */
  inTransition: boolean;
}

function openCopies(panes: readonly PaneStore[], rootId: string, path: string): OpenCopy[] {
  return panes.flatMap((pane) => {
    const activeId = pane.tabs.activeTabId();
    return pane.tabs.tabs()
      // A tab that still needs its load holds no text.
      .filter((tab) => tab.rootId === rootId && tab.filePath === path && !tab.needsLoad)
      .map((tab) => {
        const shown = tab.id === activeId;
        const text = shown ? pane.editorContent() : tab.editorContent;
        return {
          pane,
          tab,
          text,
          unsaved: text !== (shown ? pane.savedContent() : tab.savedContent),
          inTransition: shown && pane.selectedFile()?.path !== path,
        };
      });
  });
}

/** The unsaved text of a document: the one of `preferred` when it has one, else
 *  the one of another pane, where the same document may be open. */
export function unsavedCopy(
  panes: readonly PaneStore[],
  rootId: string,
  path: string,
  preferred?: PaneStore,
): DocumentCopy | undefined {
  const copies = openCopies(panes, rootId, path).filter((copy) => copy.unsaved && !copy.inTransition);
  return copies.find(({ pane }) => pane === preferred) ?? copies[0];
}

/** One write of a document, from its call to its answer. */
export interface SaveAttempt {
  saved: () => void;
  failed: (error: unknown) => void;
}

export interface SaveFailuresDeps {
  panes: () => readonly PaneStore[];
  rootPathOf: (rootId: string) => string | undefined;
  /** Saves a document again, from the notice in `pane` (folder.ts). */
  saveDocument: (rootId: string, path: string, pane: PaneStore) => Promise<void>;
  saveAs: SaveAsDeps;
}

interface DocumentRecord {
  rootId: string;
  path: string;
  /** The attempts without an answer. */
  pending: Set<number>;
  /** The newest attempt with an answer, and whether it saved. */
  answered: number;
  saved: boolean;
  failure: { error: unknown } | null;
  /** One object for the life of the record, so the buttons stay in place. */
  notice: DocumentNotice;
}

const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** Must be created under an owner: it forgets a failure when no open tab holds
 *  unsaved text of the document any more (closed, discarded, undone, or written
 *  by "Save and close" or by the exit). */
export function createSaveFailures(deps: SaveFailuresDeps) {
  const records = new Map<string, DocumentRecord>();
  // The records change outside of any computation; this tells the readers.
  const [version, setVersion] = createSignal(0);
  const publish = () => setVersion((value) => value + 1);
  let attempts = 0;

  function recordOf(rootId: string, path: string): DocumentRecord {
    const key = fileKey(rootId, path);
    const known = records.get(key);
    if (known) return known;
    const record: DocumentRecord = {
      rootId, path, pending: new Set(), answered: 0, saved: false, failure: null,
      notice: {
        text: () => {
          version();
          return record.failure ? saveFailureText(baseName(record.path), record.failure.error, deps.saveAs.platform) : "";
        },
        actions: [
          { label: () => m.save_failed_retry(), run: (pane) => { void deps.saveDocument(record.rootId, record.path, pane); } },
          { label: () => m.save_failed_copy(), run: (pane) => { void saveCopy(record.rootId, record.path, pane); } },
        ],
      },
    };
    records.set(key, record);
    return record;
  }

  /** The document stays as it is, unsaved, unless the person picks its own file:
   *  then this is the save that failed, again. */
  async function saveCopy(rootId: string, path: string, pane: PaneStore): Promise<void> {
    const copy = unsavedCopy(deps.panes(), rootId, path, pane);
    if (!copy) return;
    const own = `${deps.rootPathOf(rootId) ?? ""}/${path}`;
    await saveTextAs(deps.saveAs, copy.text, copy.tab.fileName, (picked) => {
      if (!isSamePath(picked, own, deps.saveAs.platform)) return false;
      void deps.saveDocument(rootId, path, pane);
      return true;
    });
  }

  function drop(record: DocumentRecord): void {
    const key = fileKey(record.rootId, record.path);
    if (records.get(key) === record) records.delete(key);
  }

  /** Called before the write starts. The answers can arrive in any order, and
   *  the notice tells about the last text: an older answer changes nothing, and
   *  a success hides the notice only when no newer write is on its way. */
  function begin(rootId: string, path: string): SaveAttempt {
    const record = recordOf(rootId, path);
    attempts += 1;
    const id = attempts;
    record.pending.add(id);
    const answer = (result: { error: unknown } | null | "refused") => {
      record.pending.delete(id);
      if (result !== "refused" && id > record.answered) {
        record.answered = id;
        record.saved = result === null;
        if (result) record.failure = result;
      }
      const newerPending = [...record.pending].some((other) => other > record.answered);
      if (record.saved && !newerPending) record.failure = null;
      if (!record.failure && record.pending.size === 0) drop(record);
      publish();
    };
    return {
      saved: () => answer(null),
      failed: (error) => answer(isRefused(error) ? "refused" : { error }),
    };
  }

  function forget(record: DocumentRecord): void {
    record.failure = null;
    if (record.pending.size === 0) drop(record);
    publish();
  }

  /** The document, or a folder above it, has another place now. */
  function rename(rootId: string, oldPath: string, newPath: string, newRootId = rootId): void {
    const moved = [...records.values()].filter((record) =>
      record.rootId === rootId && (record.path === oldPath || record.path.startsWith(`${oldPath}/`)));
    if (moved.length === 0) return;
    moved.forEach(drop);
    for (const record of moved) {
      record.rootId = newRootId;
      record.path = newPath + record.path.slice(oldPath.length);
      records.set(fileKey(record.rootId, record.path), record);
    }
    publish();
  }

  function noticeOf(rootId: string, path: string): DocumentNotice | null {
    version();
    const record = records.get(fileKey(rootId, path));
    return record?.failure ? record.notice : null;
  }

  /** "Save and close" could not write `tab`, which stays open. Returns whether a
   *  pane shows the notice about it, so the caller says nothing more. */
  function reportClose(error: unknown, tab: Pick<UnsavedTab, "rootId" | "filePath">): boolean {
    if (isRefused(error) || isConflict(error)) return false;
    begin(tab.rootId, tab.filePath).failed(error);
    return deps.panes().some((pane) => {
      const active = pane.tabs.getActiveTab();
      return active?.rootId === tab.rootId && active.filePath === tab.filePath
        && pane.selectedFile()?.path === tab.filePath;
    });
  }

  const settled = () => [...records.values()].filter((record) => record.failure
    && !openCopies(deps.panes(), record.rootId, record.path).some((copy) => copy.unsaved));

  createEffect(
    () => (version(), settled().length > 0),
    (some) => {
      // Not in the effect itself, which would change its own source.
      if (some) queueMicrotask(() => settled().forEach(forget));
    },
  );

  return { begin, rename, noticeOf, reportClose };
}

export type SaveFailures = ReturnType<typeof createSaveFailures>;

export interface SaveAsDeps {
  /** The system's dialog; null when the person cancels it. */
  pick: (defaultName: string) => Promise<string | null>;
  write: (path: string, text: string) => Promise<void>;
  /** Shows the message of a write that failed. */
  tell: (message: string) => void;
  /** `navigator.platform`: the codes of the errors depend on the system. */
  platform: string;
}

/** Asks for a place and writes `text` there. Returns the path, or null when
 *  nothing was written. `instead` may take over a place the person picked. */
export async function saveTextAs(
  deps: SaveAsDeps,
  text: string,
  defaultName: string,
  instead?: (path: string) => boolean,
): Promise<string | null> {
  const path = await deps.pick(defaultName);
  if (!path || instead?.(path)) return null;
  try {
    await deps.write(path, text);
    return path;
  } catch (error) {
    console.error("Failed to save as:", error);
    deps.tell(saveFailureText(baseName(path.replace(/\\/g, "/")), error, deps.platform));
    return null;
  }
}

/** Do the two absolute paths name one file? By name only. */
function isSamePath(a: string, b: string, platform: string): boolean {
  const plain = (path: string) => {
    const slashes = path.replace(/\\/g, "/");
    return platform.startsWith("Win") ? slashes.toLowerCase() : slashes;
  };
  return plain(a) === plain(b);
}
