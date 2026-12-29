// The unsaved text of a page that ended by itself (src-tauri/src/page_rule.rs,
// every system): which text that is, and how the page that comes back shows
// it again. Nothing here writes a file. `unsaved-keeper.ts` sends the copy.

import { createEffect, createSignal, flush } from "solid-js";
import { fileKind } from "@markdraw/core/utils.ts";
import { sceneIntoFile } from "@markdraw/diagram/scene.ts";
import type { AppState } from "@markdraw/ui/composables/create-app-state.ts";
import type { PaneStore } from "@markdraw/ui/composables/create-pane-store.ts";
import type { TabState } from "@markdraw/ui/composables/create-tab-store.ts";
import { parseDrawing, type createDrawingFiles } from "../components/drawing-files.ts";
import { invoke } from "./chaos-invoke.ts";
import { fileInFolder } from "./close-unsaved-tabs.ts";
import type { AutosaveTarget } from "./file-autosave.ts";
import { openCopiesWhere, type OpenCopy } from "./save-failure.ts";
import { SCRATCH_ROOT_ID, reserveScratchName } from "./scratch.ts";
import { createUnsavedKeeper, hasKeptMark, type KeptTab, type Place, type UnsavedItem } from "./unsaved-keeper.ts";

/** What `unsaved_text_read` answers; null where nothing brings a page back. */
interface Kept {
  page: number;
  cameBack: boolean;
  tabs: KeptTab[];
}

export interface UnsavedBackDeps {
  state: Pick<AppState, "paneManager">;
  /** The place of a folder, open or closed since the start (folder.ts). */
  rootPathOf: (rootId: string) => string | undefined;
  isRootOpen: (rootId: string) => boolean;
  adoptClosedRoot: (rootId: string, path: string) => void;
  /** Compares the file with the tabs that have its unsaved text, and asks when it
   *  is not the text they were typed over (folder.ts). */
  lookAtReturned: (path: string) => Promise<void>;
  activateTab: (pane: PaneStore, tabId: string) => unknown;
  drafts: {
    /** A file already has the draft as it is. Reads signals. */
    isOnDisk: (pane: PaneStore, tab: TabState) => boolean;
    /** The scene of a drawing that is a draft; undefined for a text. */
    sceneOf: (tab: TabState) => object | undefined;
    setScene: (path: string, scene: string) => void;
    /** The place of a new draft with what was in the file `name`. */
    recoveredPath: (name: string) => string;
  };
  drawings: Pick<ReturnType<typeof createDrawingFiles>, "waiting" | "giveBack" | "isDrawnHere">;
  onDrawingError: (path: string, message: string) => void;
}

export function createUnsavedBack(deps: UnsavedBackDeps) {
  const { state, drafts, drawings } = deps;
  const panes = () => state.paneManager.panes();
  const keeper = createUnsavedKeeper();
  let waiting: KeptTab[] = [];
  // Read right after it changes, so it is no signal itself; this one tells that it did.
  const [version, setVersion] = createSignal(0);
  function setWaiting(tabs: KeptTab[]): void {
    waiting = tabs;
    setVersion((value) => value + 1);
  }

  function placeOf(kind: Place["kind"], pane: PaneStore, tab: TabState): Place {
    const active = pane.tabs.activeTabId() === tab.id;
    return {
      kind,
      pane: panes().indexOf(pane),
      index: pane.tabs.tabs().findIndex(({ id }) => id === tab.id),
      active,
      mode: active ? pane.editorMode() : tab.editorMode,
      tabId: tab.id,
      rootId: tab.rootId,
      rootPath: kind === "draft" ? "" : deps.rootPathOf(tab.rootId) ?? tab.rootId,
      path: tab.filePath,
      name: tab.fileName,
      held: tab.held ?? false,
    };
  }

  /** Where a drawing that lost its tab opens again: the end of the first pane. */
  function placeWithNoTab(path: string): Place | undefined {
    const file = fileInFolder(path, deps.isRootOpen) ?? fileInFolder(path, (rootId) => deps.rootPathOf(rootId) === rootId);
    if (!file) return undefined;
    return {
      kind: "drawing", pane: 0, index: panes()[0]!.tabs.tabs().length, active: false, mode: "preview",
      tabId: file.id, rootId: file.rootId, rootPath: file.rootId, path: file.filePath, name: file.fileName, held: false,
    };
  }

  const isDraft = (tab: TabState) => tab.rootId === SCRATCH_ROOT_ID;

  function unsavedNow() {
    const copies = openCopiesWhere(panes(), () => true);
    const items = copies.filter((copy) => !copy.inTransition).flatMap(({ pane, tab, text, saved, unsaved }): UnsavedItem[] => {
      const item = { owner: pane, id: tab.id };
      if (!isDraft(tab)) {
        return unsaved ? [{ ...item, place: placeOf("file", pane, tab), stamp: [text, saved], length: text.length + saved.length, content: () => ({ text, base: saved }) }] : [];
      }
      if (drafts.isOnDisk(pane, tab)) return [];
      const scene = drafts.sceneOf(tab);
      return [{
        ...item,
        place: placeOf("draft", pane, tab),
        stamp: scene ? [scene] : [text, saved],
        length: scene ? undefined : text.length + saved.length,
        content: () => (scene ? { text: JSON.stringify(scene), base: "" } : { text, base: saved }),
      }];
    });
    // Also the tabs that were not read yet: the drawing is not in the tab.
    const tabs = panes().flatMap((pane) => pane.tabs.tabs().map((tab) => ({ pane, tab })));
    for (const change of drawings.waiting()) {
      const { path, to, scene, seen } = change;
      const shown = tabs.find(({ tab }) => [path, to].includes(`${deps.rootPathOf(tab.rootId)}/${tab.filePath}`));
      const place = shown ? placeOf("drawing", shown.pane, shown.tab) : placeWithNoTab(to ?? path);
      if (!place) continue;
      items.push({
        owner: drawings,
        id: path,
        place,
        stamp: [scene, seen],
        length: scene.length + seen.length,
        content: () => ({ text: scene, base: seen }),
      });
    }
    return { items, between: copies.filter((copy) => copy.inTransition) };
  }

  // The next file that is opened would take the place of a temporary tab, in any
  // pane, and the drawing would be left with none. An ordinary save fixes nothing:
  // the assistant's work leaves a tab temporary (MRK-282).
  createEffect(() => {
    const paths = new Set(drawings.waiting().filter(({ late }) => late).flatMap(({ path, to }) => [path, to ?? path]));
    if (paths.size === 0) return [];
    return panes().flatMap((pane) => pane.tabs.tabs()
      .filter((tab) => !tab.isPinned && paths.has(`${deps.rootPathOf(tab.rootId)}/${tab.filePath}`))
      .map(({ id }) => ({ pane, id })));
  }, (temporary) => {
    for (const { pane, id } of temporary) pane.tabs.pinTab(id);
  });

  // A text that came back is only for the person to write (`asItCame`), until it is on
  // the disk once, from here or from another tab of the file. From then on it is a text
  // like the others: an undo that brings it back over the same file is a change to save.
  createEffect(() => {
    const copies = openCopiesWhere(panes(), () => true).filter((copy) => !copy.inTransition);
    const fileOf = ({ tab }: OpenCopy) => `${deps.rootPathOf(tab.rootId) ?? tab.rootId}/${tab.filePath}`;
    return copies.filter((copy) => {
      const { cameBack } = copy.tab as TabState;
      // A held tab has the text of somebody else as the saved one: nobody saved this.
      return cameBack && !copy.held && (copy.saved !== cameBack.base
        || copies.some((other) => other !== copy && other.saved === cameBack.text && fileOf(other) === fileOf(copy)));
    }).map(({ pane, tab }) => ({ pane, id: tab.id }));
  }, (written) => {
    for (const { pane, id } of written) pane.tabs.updateTabContent(id, { cameBack: undefined });
  });

  createEffect(unsavedNow, ({ items, between }) => {
    keeper.update(items, (item) => between.some(({ pane, tab }) => pane === item.owner && tab.id === item.id));
  });

  // Asked at once: the folders are read meanwhile.
  const kept = invoke<Kept | null | undefined>("unsaved_text_read").then((answer) => {
    if (!answer) return null;
    // The storage was cleared since: what the page before had is not for this one.
    const isOurs = answer.cameBack || hasKeptMark();
    setWaiting(isOurs ? answer.tabs : []);
    // A draft the person makes before these are open gets another name.
    for (const { place } of waiting) if (place.kind === "draft") reserveScratchName(place.path);
    keeper.start(answer.page, waiting, !isOurs && answer.tabs.length > 0);
    return answer;
  }, () => {
    // The app opens as if nothing was kept.
    console.error("Failed to read the unsaved text of the page that ended");
    return null;
  });

  /** The tab for a text: the one that the saved session opened and nobody read
   *  yet, or one with no text of its own. Else a new one, in its old place. */
  function tabFor(pane: PaneStore, { place }: KeptTab, taken: ReadonlySet<string>): { id: string; isNew: boolean } {
    const free = openCopiesOrUnread(pane).filter(({ tab, unsaved }) =>
      tab.rootId === place.rootId && tab.filePath === place.path && !unsaved && !tab.held && !taken.has(tab.id));
    const found = free.find(({ tab }) => tab.id === place.tabId) ?? free[0];
    if (found) return { id: found.tab.id, isNew: false };
    const id = pane.tabs.openTab({ kind: "file", name: place.name, path: place.path }, place.rootId, { background: true });
    flush();
    const order = pane.tabs.tabs().map((tab) => tab.id).filter((other) => other !== id);
    order.splice(place.index, 0, id);
    pane.tabs.reorderTabs(order);
    return { id, isNew: true };
  }

  /** The drawing as a draft, when the person drew in its file since: theirs stays
   *  there, and this one opens apart. */
  function apartIfDrawnOver(kept: KeptTab): KeptTab {
    const { place, content } = kept;
    if (place.kind !== "drawing" || !deps.isRootOpen(place.rootId) || !drawings.isDrawnHere(`${place.rootPath}/${place.path}`)) return kept;
    const drawing = parseDrawing(content.text);
    if ("problem" in drawing) return kept;
    let path: string;
    do path = drafts.recoveredPath(place.name);
    while (waiting.some((other) => other.place.path === path));
    // The page does not tell the grid, nor the fields of another program: they come from
    // the file that it was drawn over, as in a save.
    const text = "problem" in parseDrawing(content.base) ? JSON.stringify(drawing.scene) : sceneIntoFile(content.base, drawing.scene);
    return {
      ...kept,
      place: { ...place, kind: "draft", rootId: SCRATCH_ROOT_ID, rootPath: "", path },
      content: { text, base: "" },
    };
  }

  function openCopiesOrUnread(pane: PaneStore): { tab: TabState; unsaved: boolean }[] {
    return pane.tabs.tabs().map((tab) => ({
      tab,
      unsaved: openCopiesWhere([pane], ({ id }) => id === tab.id)[0]?.unsaved ?? false,
    }));
  }

  function fill(pane: PaneStore, tabId: string, { place, content }: KeptTab): void {
    const { text, base } = content;
    const cameBack = { text, base };
    // The preview is made when the tab is shown (tab-actions.ts).
    pane.tabs.updateTabContent(tabId, {
      editorContent: text, savedContent: base, html: "", frontmatter: null, editorMode: place.mode,
      needsLoad: false, diskChange: undefined, cameBack, ...(place.held ? { held: true } : {}),
    });
    pane.tabs.pinTab(tabId);
    if (pane.tabs.activeTabId() !== tabId) return;
    pane.setEditorContent(text);
    pane.setSavedContent(base);
    pane.setHtml("");
    pane.setFrontmatter(null);
    pane.setEditorMode(place.mode);
    pane.setLoading(false);
  }

  /** Puts every text that waits in its tab. Resolves, once each file was compared
   *  with its text, to how many of them are unsaved. */
  async function open(isAsked: boolean): Promise<number> {
    // What the folders that just opened restored.
    flush();
    const looks = new Set<string>();
    const checks: Promise<unknown>[] = [];
    const opened: { pane: PaneStore; id: string; active: boolean }[] = [];
    const taken = new Map<PaneStore, Set<string>>();
    const later: KeptTab[] = [];
    for (const tab of [...waiting].sort((a, b) => a.place.index - b.place.index).map(apartIfDrawnOver)) {
      const { key, place, content } = tab;
      const file = `${place.rootPath}/${place.path}`;
      const isDrawing = place.kind === "drawing";
      const isDrawnDraft = place.kind === "draft" && fileKind(place.name) === "excalidraw";
      if (isDrawing && !deps.isRootOpen(place.rootId)) {
        // Its canvas needs the folder. The text stays in the list.
        later.push(tab);
        continue;
      }
      const pane = panes()[Math.min(place.pane, panes().length - 1)]!;
      const used = taken.get(pane) ?? new Set();
      taken.set(pane, used);
      if (place.kind !== "draft" && !deps.isRootOpen(place.rootId)) deps.adoptClosedRoot(place.rootId, place.rootPath);
      if (isDrawnDraft) drafts.setScene(place.path, content.text);
      if (isDrawing) checks.push(drawings.giveBack(file, content.text, content.base, deps.onDrawingError));
      const { id, isNew } = tabFor(pane, tab, used);
      used.add(id);
      // The next file that is opened would take the place of a temporary tab.
      if (isDrawing) pane.tabs.pinTab(id);
      else {
        // A canvas starts from its scene, and its tab has no text.
        fill(pane, id, isDrawnDraft ? { ...tab, content: { text: "", base: "" } } : tab);
      }
      if (place.kind === "file") looks.add(file);
      keeper.adopt(key, isDrawing ? drawings : pane, isDrawing ? file : id);
      if (isNew || isAsked) opened.push({ pane, id, active: place.active });
      flush();
    }
    setWaiting(later);
    for (const pane of new Set(opened.map((each) => each.pane))) {
      const mine = opened.filter((each) => each.pane === pane);
      const shown = mine.find(({ active }) => active) ?? (isAsked ? mine[0] : undefined);
      // The saved session chooses among its own tabs, and so did the person.
      if (shown && (isAsked || pane.tabs.activeTabId() === null)) void deps.activateTab(pane, shown.id);
    }
    flush();
    await Promise.all([...checks, ...[...looks].map(deps.lookAtReturned)]);
    flush();
    return unsavedNow().items.length;
  }

  return {
    kept,
    /** How many texts wait for the person to open them. */
    count: () => waiting.length,
    /** Those texts, for the question of leaving the app (quit.ts). Reads signals. */
    waiting() {
      version();
      return waiting.map(({ key, place, content }) => ({
        id: JSON.stringify([key, content.text]),
        file: place.kind === "draft" ? null : {
          rootId: place.rootId,
          rootName: place.rootPath.slice(place.rootPath.lastIndexOf("/") + 1),
          filePath: place.path,
          fileName: place.name,
          path: `${place.rootPath}/${place.path}`,
          content: content.text,
        },
      }));
    },
    open,
    /** The tab has a text or a drawing that came back, still unsaved. */
    cameBack(pane: PaneStore, tab: TabState): boolean {
      // One that was just moved is not in the pane until the next flush.
      if (tab.cameBack) return openCopiesWhere([pane], ({ id }) => id === tab.id)[0]?.unsaved ?? true;
      const file = `${deps.rootPathOf(tab.rootId)}/${tab.filePath}`;
      return drawings.waiting().some(({ path, cameBack }) => cameBack && path === file);
    },
    /** A text that came back is not written by itself, until the person changes it
     *  or saves it. */
    keepsFromAutosave({ pane, tabId }: AutosaveTarget): boolean {
      return openCopiesWhere([pane], (tab) => tab.id === tabId)[0]?.asItCame ?? false;
    },
  };
}
