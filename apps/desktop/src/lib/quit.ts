// Every way out of the app goes through here (MRK-160): the window's close
// button, "Quit" in the tray and in the native menu, the restart of an update,
// and the system itself on macOS and Windows (system-quit.ts). Each one writes what
// is safe to write, asks once about what would be lost, and only then ends the app.
// When the system no longer lets anybody ask, only the writes are left (`lastSave`).

import { createSignal } from "solid-js";
import type { TabState } from "@markdraw/core/tabs.ts";
import type { PaneStore } from "@markdraw/ui/composables/create-pane-store.ts";
import { drawingFiles, quitAfterSavingDrawings } from "../components/drawing-files.ts";
import { fileKey, type UnsavedTab } from "./close-unsaved-tabs.ts";
import { textForDisk } from "./file-line-ends.ts";
import type { DocumentDisk } from "./file-on-disk.ts";
import { writeFile } from "./fs.ts";
import { SCRATCH_ROOT_ID } from "./scratch.ts";

/** Same limit as the drawings, which are written at the same time. */
const TEXT_LIMIT_MS = 2_000;

/** What leaving now would lose. */
export interface Losses {
  /** A draft with content. */
  drafts: boolean;
  /** Files with text, or a drawing, that could not be written. */
  files: UnsavedTab[];
}

export interface QuitDeps {
  panes: () => readonly PaneStore[];
  activePane: () => PaneStore;
  /** The place of the last keystroke of a tab with unsaved text, among all of
   *  them; 0 when it is not known (file-autosave.ts). */
  editOrder?: (target: { pane: PaneStore; tabId: string }) => number;
  /** Whether a scratch tab of `pane` holds content worth keeping. */
  scratchHasContent: (pane: PaneStore, tab: TabState) => boolean;
  /** What is drawn in a scratch tab. Its text says nothing about that. */
  drawingOf?: (tab: TabState) => string | undefined;
  rootPathOf: (rootId: string) => string | undefined;
  rootNameOf: (rootId: string) => string;
  /** The texts of a page that ended which are in no tab yet: they are only in memory,
   *  and nothing here can write them (unsaved-back.ts). Reads signals. */
  waiting?: () => readonly { id: string; file: UnsavedTab | null }[];
  /** Holds the tabs whose text would replace what somebody else wrote: when the
   *  person stays, the notice is there (folder.ts `documentDisk`). */
  disk: DocumentDisk;
  /** The question about the losses; true when the person accepts them. */
  ask: (losses: Losses, reason: "quit" | "update") => Promise<boolean>;
  /** Another dialog is open: a new one would replace it unanswered. */
  isDialogOpen: () => boolean;
  showWindow: () => Promise<void>;
  /** The update is being installed: the app restarts by itself. */
  isInstalling: () => boolean;
  exit: (code: number) => Promise<void>;
  /** Save the chats that wait: the debounced messages (with the part of a
   *  reply being written) and the index, as closing a chat does. Waited for
   *  at most the same limit as the documents. */
  chats?: { flush: (limitMs: number) => Promise<void> };
}

/** Tells the system about the end it asked for: `working` while the app writes,
 *  `ready` when nothing would be lost, `keep` when there is something to ask. It
 *  resolves to whether the system still waited; after `ready`, it then ends the
 *  app. The words are the ones of `Said` in `system_quit.rs`. */
export type SystemAnswer = (said: "working" | "ready" | "keep") => Promise<boolean>;

/** One tab that holds the text of a file, or a draft. */
interface Copy {
  pane: PaneStore;
  tab: TabState;
  text: string;
  /** The text of the last load or save of this tab. */
  saved: string;
  active: boolean;
  /** The pane shows another file than its tab: the text may be of that one. */
  inTransition: boolean;
  /** The text must not replace the one on the disk (create-tab-store.ts). */
  held: boolean;
}

interface OpenFile {
  key: string;
  path: string | undefined;
  /** The copies with unsaved text. */
  dirty: Copy[];
}

const isDirty = (copy: Copy) => copy.text !== copy.saved;
/** Names one text of one file or draft. */
const textId = ({ tab, text }: Copy) => JSON.stringify([tab.rootId, tab.filePath, text]);

/** One text or drawing that leaving would lose. */
interface Loss {
  id: string;
  /** Null for a draft. */
  file: UnsavedTab | null;
  /** What was drawn, for the file of a drawing. */
  scene?: string;
}

/** The text to write to a file, or undefined when it is not known which one is
 *  right. `bases` are the texts the disk may hold for the write to be safe: a
 *  clean copy with other text needs no rule, since the disk decides. */
function chooseText({ dirty }: OpenFile, orderOf: (copy: Copy) => number): { text: string; from: Copy[]; bases: string[] } | undefined {
  if (dirty.some((copy) => copy.held)) return undefined;
  // The one with the last keystroke, whatever the person looks at (MRK-256).
  const last = dirty.reduce((a, b) => (orderOf(b) > orderOf(a) ? b : a));
  const newest = orderOf(last) > 0 ? last : dirty.find((copy) => copy.active);
  if (newest && !newest.inTransition) {
    // Another copy with the same text is saved by the same write.
    const from = dirty.filter((copy) => copy.text === newest.text && !copy.inTransition);
    return { text: newest.text, from, bases: [newest.saved] };
  }
  if (dirty.some((copy) => copy.inTransition)) return undefined;
  if (dirty.some((copy) => copy.text !== dirty[0]!.text)) return undefined;
  return { text: dirty[0]!.text, from: dirty, bases: dirty.map((copy) => copy.saved) };
}

export function createQuit(deps: QuitDeps) {
  /** From the first write to the exit, or to the answer that keeps the app. */
  let busy = false;
  /** Resolves when `busy` is over. */
  let pass = Promise.resolve();
  let asking = false;
  /** The system waits for the answer of the pass that is running. */
  let system: SystemAnswer | undefined;
  /** Writes that did not end yet, by file, also of an earlier Quit: a second
   *  one beside it could land first and be replaced by the older text. */
  const writing = new Map<string, Promise<unknown>>();
  /** Passes of `save` that are running. */
  let saving = 0;
  /** The texts the person accepted to lose, while the app may still end: not
   *  written until they change. */
  let refused = new Set<string>();
  // Neither of the two above is a signal; this tells the autosave (`mayAutosave`).
  const [version, setVersion] = createSignal(0);
  const publish = () => setVersion((value) => value + 1);

  function openCopies(): Copy[] {
    const activePane = deps.activePane();
    return deps.panes().flatMap((pane) => {
      const activeId = pane.tabs.activeTabId();
      // A tab that still needs its load holds no text.
      return pane.tabs.tabs().filter((tab) => tab.filePath && !tab.needsLoad).map((tab) => {
        const shown = tab.id === activeId;
        return {
          pane,
          tab,
          text: shown ? pane.editorContent() : tab.editorContent,
          saved: shown ? pane.savedContent() : tab.savedContent,
          active: shown && pane === activePane,
          inTransition: shown && pane.selectedFile()?.path !== tab.filePath,
          held: tab.held ?? false,
        };
      });
    });
  }

  function unsavedFiles(): OpenFile[] {
    const files = new Map<string, OpenFile>();
    for (const copy of openCopies().filter(isDirty)) {
      const { rootId, filePath } = copy.tab;
      if (rootId === SCRATCH_ROOT_ID) continue;
      const root = deps.rootPathOf(rootId);
      const path = root && `${root}/${filePath}`;
      // By its place on the disk: with a folder and its parent both open, two
      // tabs can hold one file.
      const key = path ?? fileKey(rootId, filePath);
      let file = files.get(key);
      if (!file) {
        file = { key, path, dirty: [] };
        files.set(key, file);
      }
      file.dirty.push(copy);
    }
    return [...files.values()];
  }

  const drafts = () => openCopies().filter(({ pane, tab }) =>
    tab.rootId === SCRATCH_ROOT_ID && deps.scratchHasContent(pane, tab));

  function markSaved({ pane, tab }: Copy, text: string): void {
    const live = pane.tabs.getTab(tab.id);
    if (live?.rootId !== tab.rootId || live.filePath !== tab.filePath) return;
    if (pane.tabs.activeTabId() === tab.id) pane.setSavedContent(text);
    else pane.tabs.updateTabContent(tab.id, { savedContent: text });
  }

  /** Writes one file, only when the disk still holds the text this text was
   *  typed over. The texts it judged go into `judged`. */
  async function writeOne({ key, path }: OpenFile, pass: { over: boolean }, judged: Set<string>): Promise<void> {
    const running = writing.get(key);
    if (running) {
      await running;
      return;
    }
    const found = path ? await deps.disk.read(path) : undefined;
    if (found && "error" in found) console.error(`Failed to read ${path} before leaving:`, found.error);
    // The person may have typed, or answered, during the read.
    if (pass.over || writing.has(key)) return;
    const file = unsavedFiles().find((other) => other.key === key);
    if (!file) return;
    for (const copy of file.dirty) judged.add(textId(copy));
    const choice = chooseText(file, ({ pane, tab }) => deps.editOrder?.({ pane, tabId: tab.id }) ?? 0);
    if (!path || !found) return;
    if (!("text" in found) || !choice || (found.text !== choice.text && !choice.bases.includes(found.text))) {
      deps.disk.holdBack(path, found);
      return;
    }
    const { text, from } = choice;
    if (found.text !== text) {
      const write = writeFile(path, textForDisk(path, text, found.raw));
      writing.set(key, write.catch(() => {}));
      try {
        await write;
      } catch (error) {
        console.error(`Failed to save ${path} before leaving:`, error);
        return;
      } finally {
        writing.delete(key);
      }
    }
    for (const copy of from) markSaved(copy, text);
    deps.disk.wrote(path, text);
  }

  async function writeText(pass: { over: boolean }, accepted: Set<string>): Promise<void> {
    const judged = new Set<string>();
    // Again while there is new text: the person can type during the writes.
    while (!pass.over) {
      const files = unsavedFiles().filter(({ dirty }) =>
        dirty.some((copy) => !accepted.has(textId(copy)) && !judged.has(textId(copy))));
      if (files.length === 0) return;
      await Promise.all(files.map((file) => writeOne(file, pass, judged)));
    }
  }

  /** Writes what is safe, for two seconds at most, and returns the texts that
   *  are still only in memory and that nobody accepted to lose. The caller keeps
   *  the messages about the drawings silent: the question names them. */
  async function save(accepted: Set<string>): Promise<Loss[]> {
    const pass = { over: false };
    saving += 1;
    publish();
    // The chats and the documents go at the same time, in the same limit:
    // waiting for the chats first would give the documents no time left.
    const chatSave = deps.chats
      ? deps.chats.flush(TEXT_LIMIT_MS).catch((error: unknown) =>
          console.error("Failed to save the chats before leaving:", error))
      : Promise.resolve();
    const limit = new Promise<void>((resolve) => setTimeout(resolve, TEXT_LIMIT_MS));
    const write = () => Promise.race([
      writeText(pass, accepted).catch((error: unknown) => console.error("Failed to save before leaving:", error)),
      limit,
    ]);
    const text = write();
    await quitAfterSavingDrawings(async () => {
      await text;
      // What the person typed, or drew, while the drawings were written.
      await write();
      if (drawingFiles.unsavedChanges().some(({ isNew }) => isNew)) {
        await Promise.race([drawingFiles.saveAll(TEXT_LIMIT_MS), limit]);
      }
    });
    await Promise.race([chatSave, limit]);
    pass.over = true;
    saving -= 1;
    publish();
    return [
      ...drafts().map((copy) => ({ id: JSON.stringify([textId(copy), deps.drawingOf?.(copy.tab)]), file: null })),
      ...unsavedFiles().flatMap(({ dirty }) => dirty).map((copy) => ({ id: textId(copy), file: fileOf(copy) })),
      ...lostDrawings(),
      ...(deps.waiting?.() ?? []),
    ].filter(({ id }) => !accepted.has(id));
  }

  const fileOf = ({ tab, text }: Copy): UnsavedTab => ({
    rootId: tab.rootId,
    rootName: deps.rootNameOf(tab.rootId),
    filePath: tab.filePath,
    fileName: tab.fileName,
    path: `${deps.rootPathOf(tab.rootId) ?? ""}/${tab.filePath}`,
    content: text,
  });

  /** The drawings that are not on the disk: somebody else changed the file, the disk
   *  refused them, or their write did not end. Their tab can be closed. */
  const lostDrawings = (): Loss[] => drawingFiles.unsavedChanges().map(({ path, content, scene }) => {
    const [parent = "", fileName = ""] = path.split("/").slice(-2);
    // By what the person drew: another save of the other program is no new loss.
    return { id: JSON.stringify([path, scene]), scene, file: { rootId: "", rootName: parent, filePath: path, fileName, path, content } };
  });

  /** The system does not wait for a person: it hears that the app stays, and the
   *  question comes after that. */
  function keepFromSystem(): void {
    void system?.("keep");
    system = undefined;
  }

  /** Returns what ends the pass that starts now. */
  function start(): () => void {
    const { promise, resolve } = Promise.withResolvers<void>();
    busy = true;
    pass = promise;
    return () => {
      busy = false;
      keepFromSystem();
      resolve();
    };
  }

  /** Everything is on the disk, or given up. */
  async function leave(): Promise<void> {
    const answer = system;
    system = undefined;
    if (!(await answer?.("ready"))) await deps.exit(0);
  }

  /** The window is shown first: the question must be seen. */
  async function show(): Promise<void> {
    await deps.showWindow().catch((error: unknown) => console.warn("Failed to show the window:", error));
  }

  /** `asked` gets the files that the question names. */
  async function mayLose(lost: Loss[], asked: Set<string>, reason: "quit" | "update"): Promise<boolean> {
    asking = true;
    const files = lost.flatMap(({ file }) => file ?? []);
    // Nothing else writes them until the answer.
    const over = deps.disk.asking(files.map(({ path }) => path));
    try {
      await show();
      if (deps.isDialogOpen()) return false;
      for (const { path } of files) asked.add(path);
      const accepted = await deps.ask({ drafts: lost.some(({ file }) => file === null), files }, reason);
      if (accepted) {
        for (const { id, file, scene } of lost) {
          refused.add(id);
          if (file && scene !== undefined) drawingFiles.refuse(file.path, scene);
        }
      }
      return accepted;
    } finally {
      asking = false;
      over();
    }
  }

  /** The app goes on: what the person accepted to lose is saved after all.
   *  `keepRefused` is for an update given up: the person accepted to lose
   *  those texts for the install, and they stay out until they change. */
  function stay(keepRefused = false): void {
    if (!keepRefused) refused = new Set();
    publish();
    // A write that the install cuts would leave half a file.
    if (!deps.isInstalling()) drawingFiles.resume();
  }

  /** True when everything is on disk, or the person accepts to lose the rest.
   *  Text that changed while the question was open is written, or asked about:
   *  the answer was not about it. */
  async function settle(accepted: Set<string>, reason: "quit" | "update"): Promise<boolean> {
    const asked = new Set<string>();
    const speak = drawingFiles.silence();
    try {
      for (;;) {
        const lost = await save(accepted);
        // The install may have started meanwhile: it does its own writes.
        if (deps.isInstalling()) return false;
        if (lost.length === 0) return true;
        keepFromSystem();
        if (!(await mayLose(lost, asked, reason)) || deps.isInstalling()) return false;
        for (const { id } of lost) accepted.add(id);
      }
    } finally {
      speak(asked);
    }
  }

  /** Before the install, with no question: what is not on the disk stops it, and
   *  its message says why. */
  async function saveBeforeInstall(accepted: Set<string>): Promise<boolean> {
    const speak = drawingFiles.silence();
    try {
      return (await save(accepted)).length === 0;
    } finally {
      speak();
    }
  }

  async function quit(): Promise<void> {
    if (deps.isInstalling()) return;
    if (busy) {
      if (asking) await show();
      return;
    }
    const end = start();
    try {
      if (await settle(new Set(), "quit")) await leave();
      else stay();
    } catch (error) {
      console.error("Failed to quit:", error);
      stay();
    } finally {
      end();
    }
  }

  /** The system asks the app to end, and waits two seconds at most
   *  (`system_quit.rs`). The same as `quit`, with one more to be told. It resolves
   *  when the person answered, or when there was nothing to ask. */
  async function systemQuit(answer: SystemAnswer): Promise<void> {
    // The install restarts the app; the open question is the one that answers.
    if (deps.isInstalling() || asking) {
      void answer("keep");
      if (!asking) return;
      await show();
      return pass;
    }
    void answer("working");
    system = answer;
    // A pass that already runs answers for this one too.
    if (!busy) await quit();
    else await pass;
  }

  /** The system ends the app after this, whatever it hears: only what is safe is
   *  written, and nothing is asked. Drafts stay out of the disk. */
  async function lastSave(answer: SystemAnswer): Promise<void> {
    // No message in the last moment of the window.
    drawingFiles.silence();
    try {
      // Also beside a pass that runs, or its question: it waits for a person.
      await save(new Set(refused));
    } catch (error) {
      console.error("Failed to save before the end:", error);
    }
    // The install gets all the time there is.
    if (!deps.isInstalling()) void answer("ready");
  }

  /** Whether the app would lose something if it ended now. Reads signals. */
  const isUnsaved = (): boolean =>
    drafts().length > 0 || openCopies().some((copy) => copy.tab.rootId !== SCRATCH_ROOT_ID && isDirty(copy))
      || drawingFiles.waiting().length > 0 || (deps.waiting?.() ?? []).length > 0;

  /** Starts an update, which ends in a restart: the question comes before the
   *  download. `install` gets what to run between the download and the install;
   *  a false there stops the update with nothing installed. */
  async function update(install: (beforeInstall: () => Promise<boolean>) => Promise<void>): Promise<void> {
    if (busy) return;
    const accepted = new Set<string>();
    const end = start();
    try {
      if (!(await settle(accepted, "update"))) {
        stay();
        return;
      }
      // The system ends the app: the update is offered again at the next start.
      if (system) {
        await leave();
        return;
      }
    } catch (error) {
      console.error("Failed to start the update:", error);
      stay();
      return;
    } finally {
      end();
    }
    // Text or a draft made during the download was in no question.
    let givenUp = false;
    try {
      await install(async () => {
        const ok = await saveBeforeInstall(accepted);
        if (!ok) givenUp = true;
        return ok;
      });
    } finally {
      // Not when the app restarts now. Only a given-up install keeps the
      // texts accepted to lose out: an update that fails saves them after
      // all, as a Quit that stays does.
      if (!deps.isInstalling()) stay(givenUp);
    }
  }

  /** The autosave stays out while the exit does its own writes, and leaves alone a
   *  text the person accepted to lose. */
  function mayAutosave({ pane, tabId }: { pane: PaneStore; tabId: string }): boolean {
    version();
    const copies = openCopies();
    // A text that changed is no longer the one of the answer, even if the
    // person types it again.
    const present = new Set(copies.map(textId));
    for (const id of refused) if (!present.has(id)) refused.delete(id);
    return saving === 0 && !copies.some((copy) => copy.pane === pane && copy.tab.id === tabId && refused.has(textId(copy)));
  }

  return { quit, systemQuit, lastSave, isUnsaved, update, mayAutosave };
}
