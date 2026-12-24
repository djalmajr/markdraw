// MRK-219: what the person sees when a document could not be saved.
//
// `createSaveFailures` keeps, per document (root and path), whether the last
// text is on the disk, and answers with the notice each pane shows above it.
// `saveTextAs` is the "save somewhere else" of the drafts and of the notice.

import { createEffect, createSignal } from "solid-js";
import type { TabState } from "@markdraw/core/tabs.ts";
import { fileKind } from "@markdraw/core/utils.ts";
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

/** The unsaved text `pane` holds of a document. Another pane may hold another
 *  text of it, which is never a substitute. */
export function unsavedCopy(pane: PaneStore, rootId: string, path: string): DocumentCopy | undefined {
  return openCopies([pane], rootId, path).find((copy) => copy.unsaved && !copy.inTransition);
}

/** One open tab and its document. Work that waits keeps one of these instead of
 *  the tab it started with: a rename changes the id and the place meanwhile. */
export interface TabRef {
  pane: PaneStore;
  tabId: string;
  rootId: string;
  path: string;
}

export const refOf = ({ pane, tab }: Pick<DocumentCopy, "pane" | "tab">): TabRef =>
  ({ pane, tabId: tab.id, rootId: tab.rootId, path: tab.filePath });

const isTab = (ref: TabRef, pane: PaneStore, tabId: string) => ref.pane === pane && ref.tabId === tabId;

/** The tab `tabId` of `pane` has another identity now. */
export function moveRefs(
  refs: Iterable<TabRef>,
  pane: PaneStore,
  tabId: string,
  to: Pick<TabRef, "tabId" | "rootId" | "path">,
): void {
  for (const ref of refs) if (isTab(ref, pane, tabId)) Object.assign(ref, to);
}

/** What a write of a document answered. */
export type SaveResult = "saved" | { error: unknown };

/** One write of a document, from its call to its answer. */
export interface SaveAttempt {
  saved: () => void;
  failed: (error: unknown) => void;
}

export interface SaveFailuresDeps {
  panes: () => readonly PaneStore[];
  rootPathOf: (rootId: string) => string | undefined;
  /** Saves the text `pane` holds of a document; null when there is none to save
   *  (folder.ts). */
  saveDocument: (rootId: string, path: string, pane: PaneStore) => Promise<SaveResult | null>;
  saveAs: SaveAsDeps;
}

/** The saves of one open copy of a document. Two panes can hold two texts of
 *  one file: each is on the disk or not by itself. */
interface CopyState {
  ref: TabRef;
  /** The attempts without an answer. */
  pending: Set<number>;
  /** The newest attempt with an answer, and whether it saved. */
  answered: number;
  saved: boolean;
  /** The refusal the notice tells, with the text the disk does not have. */
  failure: { id: number; error: unknown; text: string } | null;
  /** One object for the life of the state, so the buttons stay in place. */
  notice: DocumentNotice;
}

const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** Must be created under an owner: it forgets a failure when the text is not
 *  unsaved any more (closed, discarded, undone, or written by "Save and close"
 *  or by the exit). */
export function createSaveFailures(deps: SaveFailuresDeps) {
  const states = new Set<CopyState>();
  /** The tabs whose text waits for the answer of a dialog. */
  const asking = new Set<TabRef>();
  // The states change outside of any computation; this tells the readers.
  const [version, setVersion] = createSignal(0);
  const publish = () => setVersion((value) => value + 1);
  let attempts = 0;

  /** The place on the disk: a file open through a folder and through the parent
   *  of that folder has two names in the app. */
  const placeOf = ({ rootId, path }: Pick<TabRef, "rootId" | "path">) => `${deps.rootPathOf(rootId) ?? rootId}/${path}`;

  const stateAt = (pane: PaneStore, tabId: string) => [...states].find(({ ref }) => isTab(ref, pane, tabId));

  function stateOf(copy: DocumentCopy): CopyState {
    const known = stateAt(copy.pane, copy.tab.id);
    if (known) return known;
    const ref = refOf(copy);
    const state: CopyState = {
      ref, pending: new Set(), answered: 0, saved: false, failure: null,
      notice: {
        text: () => {
          version();
          return state.failure ? saveFailureText(baseName(ref.path), state.failure.error, deps.saveAs.platform) : "";
        },
        actions: [
          { label: () => m.save_failed_retry(), run: (pane) => { void deps.saveDocument(ref.rootId, ref.path, pane); } },
          { label: () => m.save_failed_copy(), run: (pane) => { void saveCopy(ref.rootId, ref.path, pane); } },
        ],
      },
    };
    states.add(state);
    return state;
  }

  /** "Save a copy…" of the notice in `pane`. The document stays as it is,
   *  unsaved, unless the person picks its own file: then this is the save that
   *  failed, again. The dialog can stay open while the document is renamed,
   *  saved or closed, so its place and its text are read after the answer. */
  async function saveCopy(rootId: string, path: string, pane: PaneStore): Promise<void> {
    const copy = unsavedCopy(pane, rootId, path);
    if (!copy) return;
    let { text } = copy;
    const ref = refOf(copy);
    asking.add(ref);
    const picked = await deps.saveAs.pick(copy.tab.fileName).finally(() => asking.delete(ref));
    if (!picked) return;
    const copies = openCopies(deps.panes(), ref.rootId, ref.path);
    const live = copies.find((open) => isTab(ref, open.pane, open.tab.id))
      // The tab went to the other pane.
      ?? copies.find((open) => open.text === text);
    if (live && isSamePath(picked, placeOf(ref), deps.saveAs.platform)) {
      const result = await deps.saveDocument(ref.rootId, ref.path, live.pane);
      if (result === "saved") return;
      if (result) {
        if (isRefused(result.error) || !showsNotice(ref)) {
          deps.saveAs.tell(saveFailureText(nameOf(picked), result.error, deps.saveAs.platform));
        }
        return;
      }
      // Nothing is unsaved: an older text must not replace the one it has.
      text = live.text;
    }
    // Also when the document is closed: the person chose this place for it.
    await writeTextTo(deps.saveAs, picked, text);
  }

  function tidy(): void {
    for (const state of states) if (!state.failure && state.pending.size === 0) states.delete(state);
  }

  /** Called before the write of `copy` starts. The answers can arrive in any
   *  order, and the notice tells about the last text of that copy: an older
   *  answer changes nothing, and a success hides the notice only when no newer
   *  write is on its way. */
  function begin(copy: DocumentCopy): SaveAttempt {
    const state = stateOf(copy);
    const { text } = copy;
    attempts += 1;
    const id = attempts;
    state.pending.add(id);
    const answer = (result: { error: unknown } | null | "refused") => {
      state.pending.delete(id);
      if (result !== "refused" && id > state.answered) {
        state.answered = id;
        state.saved = result === null;
        if (result) state.failure = { id, error: result.error, text };
      }
      if (result === null) {
        // Another copy with this very text: the disk has it now.
        for (const other of states) {
          if (other.failure && other.failure.id < id && other.failure.text === text
            && placeOf(other.ref) === placeOf(state.ref)) other.failure = null;
        }
      }
      const newerPending = [...state.pending].some((other) => other > state.answered);
      if (state.saved && !newerPending) state.failure = null;
      tidy();
      publish();
    };
    return {
      saved: () => answer(null),
      failed: (error) => answer(isRefused(error) ? "refused" : { error }),
    };
  }

  /** The document of a tab was renamed or moved, or a folder above it. */
  function moved(pane: PaneStore, tabId: string, to: Pick<TabRef, "tabId" | "rootId" | "path">): void {
    // A tab that already had the new identity is gone (tab-actions.ts keeps its
    // text as a draft).
    const displaced = to.tabId === tabId ? undefined : stateAt(pane, to.tabId);
    if (displaced) states.delete(displaced);
    moveRefs([...states].map(({ ref }) => ref), pane, tabId, to);
    moveRefs(asking, pane, tabId, to);
    if (states.size > 0 || displaced) publish();
  }

  /** The notice about the text `pane` shows. A pane whose own text is on the disk
   *  shows none, although the text of the other pane may have failed: "could not
   *  be saved" would be false there. */
  function noticeOf(pane: PaneStore): DocumentNotice | null {
    version();
    if (states.size === 0) return null;
    const tab = pane.tabs.getActiveTab();
    if (!tab || pane.selectedFile()?.path !== tab.filePath) return null;
    const own = stateAt(pane, tab.id);
    if (own?.failure) return own.notice;
    const text = pane.editorContent();
    if (text === pane.savedContent()) return null;
    return [...states].find(({ ref, failure }) =>
      failure?.text === text && ref.rootId === tab.rootId && ref.path === tab.filePath)?.notice ?? null;
  }

  const showsNotice = ({ rootId, path }: Pick<TabRef, "rootId" | "path">) => deps.panes().some((pane) => {
    const active = pane.tabs.getActiveTab();
    return active?.rootId === rootId && active.filePath === path && noticeOf(pane) !== null;
  });

  /** "Save and close" could not write `tab`, which stays open. Returns whether a
   *  pane shows the notice about it, so the caller says nothing more. */
  function reportClose(error: unknown, tab: Pick<UnsavedTab, "rootId" | "filePath" | "content">): boolean {
    if (isRefused(error) || isConflict(error)) return false;
    const unsaved = openCopies(deps.panes(), tab.rootId, tab.filePath).filter((copy) => copy.unsaved);
    const written = unsaved.filter((copy) => copy.text === tab.content);
    // None has that text when the person typed during the write.
    for (const copy of written.length > 0 ? written : unsaved) begin(copy).failed(error);
    return showsNotice({ rootId: tab.rootId, path: tab.filePath });
  }

  /** The open copy that still holds the text of a failure: the tab that failed,
   *  whatever was typed since, or a tab that got its text (the same tab in the
   *  other pane). */
  function holderOf({ ref, failure }: CopyState): OpenCopy | undefined {
    const copies = openCopies(deps.panes(), ref.rootId, ref.path).filter((copy) => copy.unsaved);
    return copies.find((copy) => isTab(ref, copy.pane, copy.tab.id))
      ?? copies.find((copy) => copy.text === failure?.text);
  }

  /** The failures whose tab is not the one they know. */
  const adrift = () => [...states].filter((state) => {
    if (!state.failure) return false;
    const holder = holderOf(state);
    return !holder || !isTab(state.ref, holder.pane, holder.tab.id);
  });

  function settle(): void {
    let changed = false;
    for (const state of adrift()) {
      const holder = holderOf(state);
      const known = holder && stateAt(holder.pane, holder.tab.id);
      // That tab is saving the same text: its answer decides, and settles this.
      if (known && !known.failure) continue;
      if (holder && !known) Object.assign(state.ref, refOf(holder));
      else state.failure = null;
      changed = true;
    }
    // Only a change is told: this runs again after each one.
    if (!changed) return;
    tidy();
    publish();
  }

  createEffect(
    () => (version(), adrift().length > 0),
    (some) => {
      // Not in the effect itself, which would change its own source.
      if (some) queueMicrotask(settle);
    },
  );

  return { begin, moved, noticeOf, reportClose };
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

const nameOf = (absolutePath: string) => baseName(absolutePath.replace(/\\/g, "/"));

/** Writes `text` to a place the person picked, or tells why it could not. */
async function writeTextTo(deps: SaveAsDeps, path: string, text: string): Promise<boolean> {
  try {
    await deps.write(path, text);
    return true;
  } catch (error) {
    console.error("Failed to save as:", error);
    deps.tell(saveFailureText(nameOf(path), error, deps.platform));
    return false;
  }
}

/** Asks for a place and writes `text` there. Returns the path, or null when
 *  nothing was written. */
export async function saveTextAs(deps: SaveAsDeps, text: string, defaultName: string): Promise<string | null> {
  const path = await deps.pick(defaultName);
  return path && await writeTextTo(deps, path, text) ? path : null;
}

export interface SaveDraftDeps {
  panes: () => readonly PaneStore[];
  textOf: (pane: PaneStore, tab: TabState) => string;
  /** Writes the text where the person chooses; false when nothing was written. */
  saveAs: (text: string, defaultName: string) => Promise<boolean>;
  /** The draft is on the disk as it is. */
  close: (pane: PaneStore, tab: TabState) => void;
}

/** Saves a draft as a file and closes its tab. The dialog and the write take
 *  time: a draft that changed meanwhile, or that is not in that pane any more,
 *  stays open. */
export async function saveDraft(deps: SaveDraftDeps, pane: PaneStore, tab: TabState): Promise<void> {
  const text = deps.textOf(pane, tab);
  if (!(await deps.saveAs(text, tab.fileName))) return;
  const live = deps.panes().includes(pane) ? pane.tabs.getTab(tab.id) : undefined;
  if (live?.filePath !== tab.filePath) return;
  // Not asked of a drawing: leaving its frame rewrites the view it stores.
  if (fileKind(tab.fileName) !== "excalidraw" && deps.textOf(pane, live) !== text) return;
  deps.close(pane, live);
}

/** Do the two absolute paths name one file? By name only. */
function isSamePath(a: string, b: string, platform: string): boolean {
  const plain = (path: string) => {
    const slashes = path.replace(/\\/g, "/");
    return platform.startsWith("Win") ? slashes.toLowerCase() : slashes;
  };
  return plain(a) === plain(b);
}
