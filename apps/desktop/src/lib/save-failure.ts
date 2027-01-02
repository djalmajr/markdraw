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
import type { UnsavedTab } from "./close-unsaved-tabs.ts";
import { textForDisk } from "./file-line-ends.ts";
import { CHANGED_ELSEWHERE } from "./file-on-disk.ts";

type SaveFailureReason = "no-space" | "no-permission" | "missing" | "changed" | "no-answer" | "other";

/** What the save of a drawing that did not end in time is answered with. */
export const NO_ANSWER = "The disk did not answer";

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

/** The save was not tried: the disk has the text of somebody else. */
const isHeldBack = (error: unknown) => messageOf(error) === CHANGED_ELSEWHERE;

function saveFailureReason(error: unknown, platform: string): SaveFailureReason {
  if (isHeldBack(error)) return "changed";
  if (messageOf(error) === NO_ANSWER) return "no-answer";
  const code = /\(os error (\d+)\)/.exec(messageOf(error))?.[1];
  const codes = platform.startsWith("Win") ? WINDOWS_CODES : UNIX_CODES;
  return (code && codes[Number(code)]) || "other";
}

/** Why, for the person. */
export function saveFailureReasonText(error: unknown, platform: string): string {
  return reasonText(saveFailureReason(error, platform), error);
}

/** Why a folder the person chose did not open, or did not answer a refresh
 *  (MRK-397). The kinds are the ones of a save, and the words are of a
 *  reading: a folder that does not answer may be gone or may be on a disk or
 *  a network that is off, and the system tells both with the same codes. */
export function folderOpenFailureText(error: unknown, platform: string): string {
  const reason = saveFailureReason(error, platform);
  if (reason === "no-permission") return m.folder_open_no_permission();
  if (reason === "missing") return m.folder_open_missing();
  // A reading takes no space: the words are the ones of the system.
  return reasonText(reason === "no-space" ? "other" : reason, error);
}

/** Whether a path that the system refused to read is taken for a folder
 *  (MRK-397). A file in a folder that cannot be entered is refused for
 *  permission too, and nothing else can be asked about it: a name with an
 *  extension goes on as a file. */
export function isRefusedFolder(name: string, error: unknown, platform: string): boolean {
  return saveFailureReason(error, platform) === "no-permission" && !/[^.]\.[^.\s]+$/.test(name);
}

function reasonText(reason: SaveFailureReason, error: unknown): string {
  const reasons: Record<SaveFailureReason, () => string> = {
    "no-space": m.save_failed_no_space,
    "no-permission": m.save_failed_no_permission,
    missing: m.save_failed_missing,
    changed: m.save_failed_changed,
    "no-answer": m.save_failed_no_answer,
    other: () => m.save_failed_other({ message: messageOf(error).replace(/[.\s]+$/, "") }),
  };
  return reasons[reason]();
}

/** The whole message: which file, why, and that the text is not lost. */
export function saveFailureText(fileName: string, error: unknown, platform: string): string {
  return [m.save_failed({ name: fileName }), saveFailureReasonText(error, platform), m.save_failed_text_kept()].join(" ");
}

/** The app itself renamed, moved or deleted the file before this save: fs.ts and
 *  file_queue.rs answer with the same words. The tab has the new name, and the
 *  next save uses it. */
const isRefused = (error: unknown) => isGoneError(error);

/** `file_queue::GONE`, also as a plain string from `fs.ts`: the file is not
 *  in its place any more, or is another one. The same words for a rename,
 *  a move or a delete; the save notice keeps its own words. */
export const isGoneError = (error: unknown) =>
  messageOf(error) === "The file was renamed, moved or deleted before it was saved";

export const entryGoneText = (name: string): string => m.entry_gone({ name });

/** "Save and close" wrote nothing because two panes hold different texts of the
 *  file (close-unsaved-tabs.ts): the disk refused nothing. */
const isConflict = (error: unknown) => messageOf(error).endsWith("have different buffers");

/** One open tab and its document. The app can hold several unsaved texts of one
 *  document, also in one pane (a split that closed): only the tab names a text.
 *  Work that waits keeps one of these instead of the tab it started with: a
 *  rename changes the id and the place meanwhile. */
export interface TabRef {
  pane: PaneStore;
  tabId: string;
  rootId: string;
  path: string;
}

export const refOf = ({ pane, tab }: { pane: PaneStore; tab: TabState }): TabRef =>
  ({ pane, tabId: tab.id, rootId: tab.rootId, path: tab.filePath });

export const isTab = (ref: TabRef, pane: PaneStore, tabId: string) => ref.pane === pane && ref.tabId === tabId;

/** A tab with the text it holds now. */
export interface OpenCopy {
  pane: PaneStore;
  tab: TabState;
  text: string;
  saved: string;
  unsaved: boolean;
  /** Nothing writes this tab (create-tab-store.ts). */
  held: boolean;
  /** The text came back from a page that ended, and the person neither changed nor
   *  saved it: only they write it. */
  asItCame: boolean;
  /** The pane shows another file than its tab: the text may be of that one. */
  inTransition: boolean;
}

export function openCopiesWhere(panes: readonly PaneStore[], which: (tab: TabState) => boolean): OpenCopy[] {
  return panes.flatMap((pane) => {
    const activeId = pane.tabs.activeTabId();
    return pane.tabs.tabs()
      // A tab that still needs its load holds no text.
      .filter((tab) => tab.filePath && !tab.needsLoad && which(tab))
      .map((tab) => {
        const shown = tab.id === activeId;
        const text = shown ? pane.editorContent() : tab.editorContent;
        const saved = shown ? pane.savedContent() : tab.savedContent;
        return {
          pane,
          tab,
          text,
          saved,
          unsaved: text !== saved,
          held: tab.held ?? false,
          asItCame: !!tab.cameBack && text === tab.cameBack.text && saved === tab.cameBack.base,
          inTransition: shown && pane.selectedFile()?.path !== tab.filePath,
        };
      });
  });
}

const openCopies = (panes: readonly PaneStore[], { rootId, path }: Pick<TabRef, "rootId" | "path">) =>
  openCopiesWhere(panes, (tab) => tab.rootId === rootId && tab.filePath === path);

/** The tab of `ref`, whatever it holds now. When it is gone, a tab of the same
 *  document with `text`: it went to the other pane, which gives it a new id. */
export function copyOf(panes: readonly PaneStore[], ref: TabRef, text?: string): OpenCopy | undefined {
  const copies = openCopies(panes, ref);
  return copies.find((copy) => isTab(ref, copy.pane, copy.tab.id)) ?? copies.find((copy) => copy.text === text);
}

/** The tab `tabId` of `pane` has another identity now. */
export function moveRefs(
  refs: Iterable<TabRef>,
  pane: PaneStore,
  tabId: string,
  to: Pick<TabRef, "tabId" | "rootId" | "path">,
): void {
  for (const ref of refs) if (isTab(ref, pane, tabId)) Object.assign(ref, to);
}

/** A save without an answer after this time is told to the person. */
const SLOW_MS = 5_000;

/** What a write of a document answered. */
export type SaveResult = "saved" | { error: unknown };

/** One write of a document, from its call to its answer. */
export interface SaveAttempt {
  saved: () => void;
  /** `propagate: false` keeps the failure to this tab alone ("Save and close"
   *  writes one version; the other pane's text is not the one that failed). */
  failed: (error: unknown, opts?: { propagate?: boolean }) => void;
  /** Nothing was written after all, and there is nothing to say about it. */
  dropped: () => void;
}

export interface SaveFailuresDeps {
  panes: () => readonly PaneStore[];
  rootPathOf: (rootId: string) => string | undefined;
  /** Saves the text of one tab; null when it has none to save (folder.ts). */
  /** `caller`: "look" when nobody asked (folder.ts). */
  saveTab: (tab: TabRef, caller?: "look") => Promise<SaveResult | null>;
  /** The two choices of a held tab (folder.ts). */
  keepText: (tab: TabRef) => Promise<unknown>;
  useDiskText: (tab: TabRef) => Promise<unknown>;
  /** The person moved the file of the tab to the Trash (folder.ts). */
  isInTrash: (tab: TabRef) => boolean;
  /** The place of the last keystroke of a tab among all of them, 0 when it is not known (file-autosave.ts). */
  editOrder: (tab: Pick<TabRef, "pane" | "tabId">) => number;
  saveAs: SaveAsDeps;
}

/** The saves of one open copy of a document. Two panes can hold two texts of
 *  one file: each is on the disk or not by itself. */
interface CopyState {
  ref: TabRef;
  /** The attempts without an answer, each with the timer that finds it slow. */
  pending: Map<number, ReturnType<typeof setTimeout>>;
  /** An attempt without an answer takes longer than `SLOW_MS`. */
  slow: boolean;
  /** The newest attempt with an answer, and whether it saved. */
  answered: number;
  saved: boolean;
  /** The refusal the notice tells, with the text the disk does not have. `again`:
   *  that text was the last saved one, written once more because the disk was in
   *  doubt, so the tab does not count as unsaved. `propagate: false` keeps it
   *  to this tab alone. */
  failure: { id: number; error: unknown; text: string; again: boolean; propagate: boolean } | null;
  /** One object for the life of the state, so the buttons stay in place. */
  notice: DocumentNotice;
  /** The notice of another copy's failure, when this tab holds an older text
   *  of the same file. Built once, and read live: it goes when that copy's
   *  failure goes. */
  sharedNotice?: DocumentNotice;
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

  function stateOf(tab: TabRef): CopyState {
    const known = stateAt(tab.pane, tab.tabId);
    if (known) return known;
    const ref = { ...tab };
    const retry = { label: () => m.save_failed_retry(), run: () => { void deps.saveTab(ref); } };
    const keep = { label: () => m.save_changed_keep(), run: () => { void deps.keepText({ ...ref }); } };
    const useDisk = { label: () => m.save_changed_use_disk(), run: () => { void deps.useDiskText({ ...ref }); } };
    const copy = { label: () => m.save_failed_copy(), run: () => { void saveCopy({ ...ref }); } };
    const state: CopyState = {
      ref, pending: new Map(), slow: false, answered: 0, saved: false, failure: null,
      notice: {
        text: () => {
          version();
          if (state.failure) return saveFailureText(baseName(ref.path), state.failure.error, deps.saveAs.platform);
          return state.slow ? m.save_slow({ name: baseName(ref.path) }) : "";
        },
        // A save that still runs has nothing to try again.
        get actions() {
          version();
          if (!state.failure) return [copy];
          // Trying again would find the same text of somebody else.
          return ref.pane.tabs.getTab(ref.tabId)?.held ? [keep, useDisk, copy] : [retry, copy];
        },
      },
    };
    states.add(state);
    return state;
  }

  /** "Save a copy…" of the notice of a tab. The document stays as it is, unsaved,
   *  unless the person picks its own file: then this is the save that failed,
   *  again. The dialog can stay open while the document is renamed, saved,
   *  deleted or closed, so its place and its text are read after the answer. */
  async function saveCopy(ref: TabRef): Promise<void> {
    let text = copyOf(deps.panes(), ref)?.text;
    if (text === undefined) return;
    asking.add(ref);
    try {
      const picked = await deps.saveAs.pick(baseName(ref.path));
      if (!picked) return;
      const live = copyOf(deps.panes(), ref, text);
      // In transition, as after a delete, the pane holds no text of the document.
      if (live && !live.inTransition && isSamePath(picked, placeOf(ref), deps.saveAs.platform)) {
        Object.assign(ref, refOf(live));
        const result = await deps.saveTab(ref);
        if (result === "saved") return;
        if (result) {
          if (isRefused(result.error) || !isShown(ref)) {
            deps.saveAs.tell(saveFailureText(nameOf(picked), result.error, deps.saveAs.platform));
          }
          return;
        }
        // Nothing is unsaved: an older text must not replace the one it has. An
        // empty one is what a delete leaves in the tab.
        if (live.text !== "") text = live.text;
      }
      // Also when the document is closed: the person chose this place for it.
      await writeTextTo(deps.saveAs, picked, textForDisk(placeOf(ref), text));
    } finally {
      asking.delete(ref);
    }
  }

  function tidy(): void {
    for (const state of states) if (!state.failure && state.pending.size === 0) states.delete(state);
  }

  /** Called before the write of `text`, the one of `tab`, starts. The answers can arrive in any
   *  order, and the notice tells about the last text of that tab: an older
   *  answer changes nothing, and a success hides the notice only when no newer
   *  write is on its way. */
  function begin(tab: TabRef, text: string): SaveAttempt {
    const state = stateOf(tab);
    attempts += 1;
    const id = attempts;
    const again = copyOf(deps.panes(), tab)?.saved === text;
    state.pending.set(id, setTimeout(() => {
      state.slow = true;
      publish();
    }, SLOW_MS));
    const answer = (result: { error: unknown } | null | "refused", propagate = true) => {
      clearTimeout(state.pending.get(id));
      state.pending.delete(id);
      if (state.pending.size === 0) state.slow = false;
      if (result !== "refused" && id > state.answered) {
        state.answered = id;
        state.saved = result === null;
        if (result) state.failure = { id, error: result.error, text, again, propagate };
      }
      if (result === null) {
        // Another copy that still holds this very text: the disk has it now.
        for (const other of states) {
          if (other.failure && other.failure.id < id && other.failure.text === text
            && placeOf(other.ref) === placeOf(state.ref)
            && copyOf(deps.panes(), other.ref, text)?.text === text) other.failure = null;
        }
      }
      const newerPending = [...state.pending.keys()].some((other) => other > state.answered);
      if (state.saved && !newerPending) state.failure = null;
      tidy();
      publish();
    };
    return {
      saved: () => answer(null),
      failed: (error, opts) => answer(isRefused(error) ? "refused" : { error }, opts?.propagate ?? true),
      dropped: () => answer("refused"),
    };
  }

  /** What the notice of this tab said is over, without a save. */
  function clear(tab: TabRef): void {
    const state = stateAt(tab.pane, tab.tabId);
    if (!state) return;
    state.failure = null;
    tidy();
    publish();
  }

  /** The document of a tab was renamed or moved, or a folder above it. */
  function moved(pane: PaneStore, tabId: string, to: Pick<TabRef, "tabId" | "rootId" | "path">): void {
    // A tab that already had the new identity is gone (tab-actions.ts keeps its
    // text as a draft).
    const displaced = to.tabId === tabId ? undefined : stateAt(pane, to.tabId);
    if (displaced) states.delete(displaced);
    moveRefs([...states].map(({ ref }) => ref), pane, tabId, to);
    moveRefs(asking, pane, tabId, to);
    // A look running for the old name keeps holding the tab under its new one.
    const look = looking.get(lookKey({ pane, tabId, rootId: to.rootId, path: to.path }));
    if (look) {
      looking.delete(look.key);
      look.key = lookKey({ pane, tabId: to.tabId, rootId: to.rootId, path: to.path });
      looking.set(look.key, look);
    }
    if (states.size > 0 || displaced) publish();
  }

  // One object for each pane, so the buttons stay in place.
  const trashNotices = new WeakMap<PaneStore, DocumentNotice>();
  /** What is typed after the file went to the Trash is saved only when the person
   *  asks: the file must not come back by itself (MRK-235). */
  function trashNoticeOf(pane: PaneStore): DocumentNotice {
    const known = trashNotices.get(pane);
    if (known) return known;
    const run = (action: (ref: TabRef, held: boolean) => Promise<unknown>) => () => {
      const tab = pane.tabs.getActiveTab();
      if (tab) void action(refOf({ pane, tab }), tab.held ?? false);
    };
    const notice: DocumentNotice = {
      text: () => m.save_trashed({ name: pane.tabs.getActiveTab()?.fileName ?? "" }),
      actions: [
        { label: () => m.save_trashed_again(), run: run((ref, held) => (held ? deps.keepText(ref) : deps.saveTab(ref))) },
        { label: () => m.save_failed_copy(), run: run(saveCopy) },
      ],
    };
    trashNotices.set(pane, notice);
    return notice;
  }

  /** The tab `pane` shows, when it has text its file does not have. */
  function unsavedTab(pane: PaneStore): TabState | undefined {
    const tab = pane.tabs.getActiveTab();
    return tab?.filePath && !tab.needsLoad && pane.editorContent() !== pane.savedContent() && deps.rootPathOf(tab.rootId)
      ? tab : undefined;
  }

  /** The same, when the file is in the Trash. */
  function trashedTab(pane: PaneStore): TabState | undefined {
    const tab = unsavedTab(pane);
    return tab && deps.isInTrash(refOf({ pane, tab })) ? tab : undefined;
  }

  // The tree does not have a file that is gone, so a tab that is shown again finds
  // nothing to open (tab-actions.ts `selectTab`). Its text must be seen, and only a
  // text that is seen is saved.
  createEffect(
    () => deps.panes().filter((pane) => pane.selectedFile() === null && unsavedTab(pane)),
    (panes) => {
      if (panes.length === 0) return;
      queueMicrotask(() => {
        for (const pane of panes) {
          const tab = pane.selectedFile() === null ? unsavedTab(pane) : undefined;
          if (!tab) continue;
          pane.setSelectedFile({ kind: "file", name: tab.fileName, path: tab.filePath });
          pane.setSelectedRootId(tab.rootId);
        }
      });
    },
  );

  /** Another copy of the same file whose write failed, with a different text
   *  from `copy` and edited after it: the newer text of the two. Its failure is the older text's
   *  too — writing the older text would erase the newer one. */
  function newerFailureOf(state: CopyState | undefined, copy: OpenCopy): CopyState | undefined {
    return [...states].find((other) => {
      // "Changed" is the held decision of one tab, and a "Save and close"
      // failure is about the version it wrote: neither spreads.
      if (other === state || !other.failure || !other.failure.propagate
        || saveFailureReason(other.failure.error, deps.saveAs.platform) === "changed"
        || placeOf(other.ref) !== placeOf(refOf(copy))) return false;
      const sourceCopy = copyOf(deps.panes(), other.ref);
      return !!sourceCopy && sourceCopy.unsaved && sourceCopy.text !== copy.text && deps.editOrder(other.ref) > deps.editOrder(refOf(copy));
    });
  }

  /** The notice about the tab `pane` shows. Another tab with the same document
   *  has its own: "could not be saved" would be false over a text that is on the
   *  disk. An older text of a file whose newer text failed gets that failure
   *  too, but without "Try again": only "Save a copy…". It goes when the
   *  newer text is saved or its tab closes, which `newerFailureOf` sees. */
  function noticeOf(pane: PaneStore): DocumentNotice | null {
    version();
    const tabId = pane.tabs.activeTabId();
    const state = tabId === null ? undefined : stateAt(pane, tabId);
    const trashed = trashedTab(pane);
    if (trashed && pane.selectedFile()?.path === trashed.filePath) {
      // "Save it again" can fail too. That somebody changed the file, or that it
      // is not there, says nothing new.
      const reason = state?.failure && saveFailureReason(state.failure.error, deps.saveAs.platform);
      if (!reason || reason === "changed" || reason === "missing") return trashNoticeOf(pane);
    }
    if ((state?.failure || state?.slow) && pane.selectedFile()?.path === state.ref.path) return state.notice;
    const tab = tabId === null ? undefined : pane.tabs.getTab(tabId);
    if (!tab?.filePath || tab.needsLoad || pane.selectedFile()?.path !== tab.filePath) return null;
    const copy = copyOf(deps.panes(), refOf({ pane, tab }));
    if (!copy || !copy.unsaved || copy.held || !newerFailureOf(state, copy)) return null;
    const own = state ?? stateOf(refOf({ pane, tab }));
    own.sharedNotice ??= {
      text: () => {
        version();
        // `ref` follows a rename.
        const current = copyOf(deps.panes(), own.ref);
        const source = current && newerFailureOf(own, current);
        return source?.failure ? saveFailureText(baseName(own.ref.path), source.failure.error, deps.saveAs.platform) : "";
      },
      // Writing the older text would erase the newer one: no "Try again".
      actions: [{ label: () => m.save_failed_copy(), run: () => { void saveCopy({ ...own.ref }); } }],
    };
    return own.sharedNotice;
  }

  const isShown = ({ pane, tabId }: TabRef) =>
    deps.panes().includes(pane) && pane.tabs.activeTabId() === tabId && noticeOf(pane) !== null;

  /** "Save and close" could not write `tab`, which stays open. Returns whether a
   *  pane shows the notice about it, so the caller says nothing more. */
  function reportClose(error: unknown, tab: Pick<UnsavedTab, "rootId" | "filePath" | "content">): boolean {
    if (isRefused(error) || isConflict(error)) return false;
    const unsaved = openCopies(deps.panes(), { rootId: tab.rootId, path: tab.filePath }).filter((copy) => copy.unsaved);
    const written = unsaved.filter((copy) => copy.text === tab.content);
    // None has that text when the person typed during the write.
    const failed = written.length > 0 ? written : unsaved;
    for (const copy of failed) begin(refOf(copy), copy.text).failed(error, { propagate: false });
    return failed.some((copy) => isShown(refOf(copy)));
  }

  /** The tab that still holds the text of a failure: the one that failed,
   *  whatever was typed since, or one that has its text. */
  const holderOf = ({ ref, failure }: CopyState) => {
    const copy = copyOf(deps.panes(), ref, failure?.text);
    return copy?.unsaved || copy?.held || (failure?.again && copy?.text === failure.text) ? copy : undefined;
  };

  /** The failures whose tab is not the one they know. */
  const adrift = () => [...states].filter((state) => {
    if (!state.failure) return false;
    const holder = holderOf(state);
    return !holder || !isTab(state.ref, holder.pane, holder.tab.id);
  });

  function settle(): void {
    for (const state of adrift()) {
      const holder = holderOf(state);
      const known = holder && stateAt(holder.pane, holder.tab.id);
      if (holder && !known) {
        Object.assign(state.ref, refOf(holder));
      } else {
        // That tab may still be saving the text: its answer decides.
        if (known) known.failure ??= state.failure;
        state.failure = null;
      }
    }
    tidy();
    publish();
  }

  /** The held tabs that need a look at the disk: one with no unsaved text may be
   *  over, and one with no notice came here without it (from the other pane, or
   *  because the same text was saved in another tab). */
  const unsettled = () => deps.panes().flatMap((pane) => pane.tabs.tabs()
    .filter((tab) => tab.held && tab.filePath)
    .flatMap((tab) => {
      const ref = refOf({ pane, tab });
      const copy = copyOf([pane], ref);
      return copy && !copy.inTransition && (!copy.unsaved || !stateAt(pane, tab.id)?.failure) ? [{ ref, text: copy.text }] : [];
    }));

  // At most one look runs for each tab. Keyed by the tab's identity, never
  // by its text: two files can hold the same text, and a tab that takes
  // another name keeps its look (moved remaps the key). A look that never
  // ends holds only its own tab.
  const looking = new Map<string, { key: string; text: string }>();
  const lookKey = ({ pane, tabId }: TabRef) => `${pane.paneId}\u0000${tabId}`;
  function startLook(entry: { ref: TabRef; text: string }): void {
    const key = lookKey(entry.ref);
    if (looking.has(key)) return;
    const look = { key, text: entry.text };
    looking.set(key, look);
    const finish = () => {
      if (looking.get(look.key) !== look) return;
      looking.delete(look.key);
      // The state is the one of the last text typed: look again only when
      // the text changed while this look ran.
      const current = unsettled().find(({ ref }) => lookKey(ref) === look.key);
      if (current && current.text !== look.text) startLook(current);
    };
    void Promise.resolve(deps.saveTab(entry.ref, "look")).then(finish, finish);
  }

  let looked = "";
  createEffect(
    () => (version(), JSON.stringify(unsettled().map(({ ref, text }) => [ref.pane.paneId, ref.tabId, text]))),
    (tabs) => {
      // One look for each text. The effect runs again for the same tabs, also
      // because of the answer: with reads that fail it would never end.
      if (tabs === looked) return;
      looked = tabs;
      queueMicrotask(() => { for (const entry of unsettled()) startLook(entry); });
    },
  );

  createEffect(
    () => (version(), adrift().length > 0),
    (some) => {
      // Not in the effect itself, which would change its own source.
      if (some) queueMicrotask(settle);
    },
  );

  return { begin, clear, moved, noticeOf, reportClose };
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
  /** Writes the text where the person chooses and opens that file; false when
   *  nothing was written or the file did not open. "kept": it was written in a
   *  file the app does not show, and the person was told. */
  saveAs: (text: string, defaultName: string) => Promise<boolean | "kept">;
  /** A file has the text of the draft, which stays open: until it changes there
   *  is nothing to save. */
  keep: (tab: TabState, text: string) => void;
  /** The draft is on the disk as it is. */
  close: (pane: PaneStore, tab: TabState) => void;
}

/** Saves a draft as a file and closes its tab, once the file took its place.
 *  The dialog and the write take time: a draft that changed meanwhile, or that is
 *  not in that pane any more, stays open. */
export async function saveDraft(deps: SaveDraftDeps, pane: PaneStore, tab: TabState): Promise<void> {
  const text = deps.textOf(pane, tab);
  const saved = await deps.saveAs(text, tab.fileName);
  if (saved === "kept") deps.keep(tab, text);
  if (saved !== true) return;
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
