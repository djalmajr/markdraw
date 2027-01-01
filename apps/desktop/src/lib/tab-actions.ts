import { createEffect, flush, untrack } from "solid-js";
import { makeTabId, type TabState } from "@markdraw/core/tabs.ts";
import { getIncludePaths } from "@markdraw/core/asciidoc.ts";
import { getMarkdownIncludePaths } from "@markdraw/core/markdown.ts";
import { hasTextBuffer, isMdFile, isSupportedFile } from "@markdraw/core/utils.ts";
import type { FSEntry } from "@markdraw/core/types.ts";
import type { AppState } from "@markdraw/ui/composables/create-app-state.ts";
import { documentRootId, type PaneStore } from "@markdraw/ui/composables/create-pane-store.ts";
import { tabDisplayName } from "@markdraw/ui/composables/create-tab-store.ts";
import { clearWhenGone, isOnDisk, type createFileLoader } from "./file-loader.ts";
import { openCopiesWhere } from "./save-failure.ts";
import { SCRATCH_ROOT_ID, scratchPath } from "./scratch.ts";

interface TabActionDeps {
  state: Pick<AppState, "paneManager" | "findEntryByPath" | "roots" | "transferReader" | "rekeyReader" | "carryEdit" | "pushNavHistory" | "moveNavHistory" | "withoutNavHistory" | "rebindReader" | "autoRefresh" | "flushEditorHistory" | "rekeyEditorHistory" | "transferEditorHistory">
    // Tests give a partial state, without the recent files.
    & Partial<Pick<AppState, "debouncedConvert" | "handleFileKept" | "handleRecentFileFailed" | "handleRecentFileShown">>;
  rootPaths: () => ReadonlyMap<string, string>;
  syncWatcher: ReturnType<typeof createFileLoader>["syncWatcher"];
  loadTabContent: ReturnType<typeof createFileLoader>["loadTabContent"];
  loadFileContent: ReturnType<typeof createFileLoader>["loadFileContent"];
  /** The tab has unsaved work of a page that ended (unsaved-back.ts). */
  cameBack?: (pane: PaneStore, tab: TabState) => boolean;
}

export function createTabActions({
  state, rootPaths, syncWatcher, loadTabContent, loadFileContent, cameBack = () => false,
}: TabActionDeps) {
  const manager = state.paneManager;
  // Identity a renamed tab keeps (root -> path -> entry) while the tree still
  // shows the layout from before the rename. Each entry remembers the tree
  // object that was current when it was recorded. Tree reads that began before
  // the operation are rejected by the folder, so the first tree published for
  // the root afterwards is the one that confirms the operation: from then on
  // the tree alone decides what exists, and a file removed later is not
  // revived by this fallback. A closed or reopened root has no such tree.
  interface PendingEntry { entry: FSEntry; tree: FSEntry[] | undefined }
  const pendingEntries = new Map<string, Map<string, PendingEntry>>();
  let draftCounter = 0;

  function currentTree(rootId: string) {
    return state.roots().get(rootId)?.entries;
  }

  function pendingEntry(rootId: string, path: string) {
    const pending = pendingEntries.get(rootId)?.get(path);
    if (!pending) return null;
    const tree = currentTree(rootId);
    if (tree && tree === pending.tree) return pending.entry;
    releasePending(rootId, path);
    return null;
  }

  function releasePending(rootId: string, path: string) {
    const roots = pendingEntries.get(rootId);
    if (!roots?.delete(path)) return;
    if (roots.size === 0) pendingEntries.delete(rootId);
  }

  // Drop every record the tree has already confirmed or lost with its root.
  function pruneConfirmed() {
    for (const [rootId, paths] of Array.from(pendingEntries)) {
      for (const path of Array.from(paths.keys())) pendingEntry(rootId, path);
    }
  }

  /** The place of a draft with what was in the file `fileName`. */
  function recoveredPath(fileName: string): string {
    const dot = fileName.lastIndexOf(".");
    const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
    const ext = dot > 0 ? fileName.slice(dot) : "";
    // The path (and so the id) stays language-independent and carries the
    // recovery number; `fileName` keeps the base name. The visible suffix is
    // derived from both, in the language in use, by `tabDisplayName`.
    let path: string;
    // One that came back from an earlier page can have the number.
    do path = scratchPath(`${stem} (recovered ${++draftCounter})${ext}`);
    while (manager.panes().some((pane) => pane.tabs.findTabByFile(path, SCRATCH_ROOT_ID)));
    return path;
  }

  // The edits of a destination tab displaced by a move keep no link to the
  // file that now holds the moved content: a draft in memory, saved only by
  // an explicit save-as. A tab with no edits has nothing to keep.
  function displacedAsDraft(stale: TabState): TabState | null {
    if (stale.needsLoad || stale.editorContent === stale.savedContent) return null;
    const path = recoveredPath(stale.fileName);
    return {
      ...stale,
      id: makeTabId(SCRATCH_ROOT_ID, path),
      rootId: SCRATCH_ROOT_ID,
      filePath: path,
      savedContent: "",
      needsLoad: false,
      includePaths: [],
    };
  }

  // A tab reopened from the history onto an id a live tab now holds keeps its
  // edits as such a draft, in every pane.
  createEffect(manager.panes, (panes) => {
    for (const pane of panes) pane.tabs.setReopenResolver(displacedAsDraft);
  });

  // Focus changes republish the target for the newly focused pane. Only the
  // focused pane is a dependency: loaders and selection handlers already call
  // syncWatcher when they open a valid file, so the values read here are
  // current snapshots, not causes for a second publication.
  createEffect(manager.activePane, (pane) => untrack(() => {
    const tab = pane.tabs.getActiveTab();
    if (pane.loading() || tab?.needsLoad) {
      syncWatcher(null);
      return;
    }
    const entry = pane.selectedFile();
    const rootId = documentRootId(pane);
    const includes = tab && tab.filePath === entry?.path && tab.rootId === rootId
      ? tab.includePaths
      : [];
    syncWatcher(entry, rootId ? rootPaths().get(rootId) : undefined, includes);
  }));

  // A state change outside a loader/handler (a scratch tab, a removed root,
  // a loading or unloaded tab) must stop a watcher still aimed at the old
  // file. These reads belong in the compute so the effect reacts to them;
  // returning to a valid target is published by the focus effect or loader.
  createEffect(
    () => {
      const pane = manager.activePane();
      const tab = pane.tabs.getActiveTab();
      const entry = pane.selectedFile();
      const rootId = documentRootId(pane);
      const rootPath = rootId ? rootPaths().get(rootId) : undefined;
      return pane.loading() || !!tab?.needsLoad || !entry || !rootPath;
    },
    (invalid) => {
      if (invalid) syncWatcher(null);
    },
  );

  function isTabClean(pane: PaneStore, tab: TabState) {
    const isCurrent = pane.tabs.activeTabId() === tab.id
      && pane.selectedFile()?.path === tab.filePath
      && documentRootId(pane) === tab.rootId;
    return isCurrent ? pane.editorContent() === pane.savedContent() : tab.editorContent === tab.savedContent;
  }

  /** The preview of a text that came back with its tab, and was never converted. */
  function convertReturned(pane: PaneStore, tab: TabState): void {
    if (tab.html || tab.needsLoad || !isSupportedFile(tab.filePath) || !cameBack(pane, tab)) return;
    queueMicrotask(() => {
      // The conversion is of the tab on the screen: publish it first.
      flush();
      if (pane.tabs.activeTabId() !== tab.id || pane.html()) return;
      state.rebindReader(pane, tab.rootId, tab.filePath);
      state.debouncedConvert?.(pane.editorContent(), tab.filePath, async () => null, pane);
    });
  }

  function selectTab(pane: PaneStore, tab: TabState | null, focused = pane === manager.activePane(), pushHistory = false) {
    let entry = tab?.rootId === SCRATCH_ROOT_ID
      ? { path: tab.filePath, name: tabDisplayName(tab), kind: "file" as const }
      : tab?.filePath ? state.findEntryByPath(tab.filePath, tab.rootId) : null;
    /** The folder of a file that no tree lists: only the disk tells if it is there. */
    let unlistedIn: string | undefined;
    if (tab?.filePath && tab.rootId !== SCRATCH_ROOT_ID) {
      // The tree recognises the destination: the fallback has done its job.
      if (entry) releasePending(tab.rootId, tab.filePath);
      else entry = pendingEntry(tab.rootId, tab.filePath);
      // Its folder is closed, and the text of the tab is still here (MRK-278). Or
      // its text came back, and the file went away meanwhile.
      if (!entry && !tab.needsLoad && (!rootPaths().has(tab.rootId) || cameBack(pane, tab))) {
        entry = { path: tab.filePath, name: tab.fileName, kind: "file" };
      }
      if (!entry) {
        unlistedIn = rootPaths().get(tab.rootId);
        if (unlistedIn) entry = { path: tab.filePath, name: tab.fileName, kind: "file" };
      }
    }
    const reload = !!tab?.diskChange && !tab.needsLoad && isTabClean(pane, tab);
    pane.setSelectedFile(entry);
    pane.setSelectedRootId(entry && tab ? tab.rootId : null);

    const rootPath = entry && tab ? rootPaths().get(tab.rootId) : undefined;
    if (unlistedIn && tab && entry) return selectUnlisted(pane, tab, entry, unlistedIn, { focused, pushHistory, reload });
    if (tab && (tab.needsLoad || reload) && entry && rootPath) {
      if (focused) syncWatcher(null);
      return loadTabContent(pane, entry, tab, pushHistory, reload);
    }
    if (tab?.filePath && tab.rootId !== SCRATCH_ROOT_ID) {
      // No read starts here. A drawing, an image and a PDF tell what became of them.
      if (!entry) state.handleRecentFileFailed?.(tab.rootId, tab.filePath);
      else if (rootPath && hasTextBuffer(entry.path)) state.handleRecentFileShown?.(tab.rootId, tab.filePath);
    }
    if (tab?.needsLoad && (tab.rootId === SCRATCH_ROOT_ID || !tab.filePath)) {
      pane.tabs.updateTabContent(tab.id, { needsLoad: false });
    }
    pane.setLoading(false);
    if (tab && entry) convertReturned(pane, tab);
    if (focused) syncWatcher(entry, rootPath, tab?.includePaths);
    if (pushHistory && entry && tab) state.pushNavHistory({ entry, rootId: tab.rootId, paneId: pane.paneId });
  }

  /** Shows a tab whose file no tree lists. Its text is here, and stays on the screen
   *  while the disk is asked; one that must be read waits for the answer. */
  async function selectUnlisted(
    pane: PaneStore, tab: TabState, entry: FSEntry, rootPath: string,
    { focused, pushHistory, reload }: { focused: boolean; pushHistory: boolean; reload: boolean },
  ) {
    const isRead = tab.needsLoad || reload;
    pane.setLoading(isRead);
    if (isRead) {
      if (focused) syncWatcher(null);
    } else {
      if (focused) syncWatcher(entry, rootPath, tab.includePaths);
    }
    const isGone = await clearWhenGone(pane, entry, {
      rootId: tab.rootId, rootPath,
      isListed: () => !!state.findEntryByPath(tab.filePath, tab.rootId),
      // What was typed or saved while the disk was asked, and the text of a closed folder.
      keeps: () => !rootPaths().has(tab.rootId)
        || (!tab.needsLoad && (pane.editorContent() !== tab.editorContent || pane.savedContent() !== tab.savedContent)),
    });
    if (isGone) {
      state.handleRecentFileFailed?.(tab.rootId, tab.filePath);
      pane.setSelectedRootId(null);
      pane.setLoading(false);
      return;
    }
    if (pane.selectedFile() !== entry) {
      // The person went elsewhere meanwhile, or closed the folder.
      if (!pane.selectedFile()) pane.setLoading(false);
      return;
    }
    if (isRead && rootPaths().has(tab.rootId)) return loadTabContent(pane, entry, tab, pushHistory, reload);
    pane.setLoading(false);
    if (pushHistory) state.pushNavHistory({ entry, rootId: tab.rootId, paneId: pane.paneId });
    if (hasTextBuffer(entry.path)) state.handleRecentFileShown?.(tab.rootId, tab.filePath);
  }

  function activateTab(pane: PaneStore, tabId: string, pushHistory = false) {
    const tab = pane.tabs.getTab(tabId);
    if (!tab) return;
    pane.tabs.activateTab(tabId);
    return selectTab(pane, tab, pane === manager.activePane(), pushHistory);
  }

  function updateLoadedTabCache(pane: PaneStore, id: string) {
    if (pane.tabs.activeTabId() !== id || pane.tabs.getTab(id)?.needsLoad) return;
    pane.tabs.updateTabContent(id, {
      editorContent: pane.editorContent(),
      savedContent: pane.savedContent(),
      html: pane.html(),
      frontmatter: pane.frontmatter(),
    });
  }

  // Reuse a loaded preview through the same selection path as the tab bar.
  // Tabs without HTML still use the file loader, and local edits stay intact.
  async function showLoadedTab(pane: PaneStore, tab: TabState, entry: FSEntry, rootId: string, pushHistory: boolean) {
    if (!tab.html && !tab.diskChange && isTabClean(pane, tab)) {
      if (pane === manager.activePane()) await loadFileContent(entry, pushHistory, false, rootId);
      else await loadTabContent(pane, entry, { id: tab.id, rootId }, pushHistory);
      updateLoadedTabCache(pane, tab.id);
      return;
    }
    await selectTab(pane, pane.tabs.getTab(tab.id) ?? tab, undefined, pushHistory);
  }

  /** Opens a file in `pane`, by default the active one. */
  async function openFile(entry: FSEntry, rootId: string, pinned = false, pushHistory = true, pane: PaneStore = manager.activePane(), byPerson = true) {
    const store = pane.tabs;
    const existing = store.findTabByFile(entry.path, rootId);
    // Fixed by the person: asked for to stay, or opened in a tab of "+".
    if (byPerson && (pinned || store.getActiveTab()?.filePath === "")) state.handleFileKept?.(rootId, entry.path, true);
    if (pinned && existing) {
      store.pinTab(existing.id);
      if (existing.needsLoad) {
        // Not by its id: it can be a tab of this same event.
        store.activateTab(existing.id);
        await selectTab(pane, existing, undefined, pushHistory);
      } else {
        store.activateTab(existing.id);
        await showLoadedTab(pane, existing, entry, rootId, pushHistory);
      }
      return;
    }
    const id = pinned ? store.openTab(entry, rootId) : store.loadInActiveTab(entry, rootId);
    if (!existing) {
      store.markTabNeedsLoad(id);
      await loadTabContent(pane, entry, { id, rootId }, pushHistory);
      return;
    }
    if (existing.needsLoad) {
      await selectTab(pane, existing, undefined, pushHistory);
      return;
    }
    await showLoadedTab(pane, existing, entry, rootId, pushHistory);
  }

  /** Opens a file for the assistant: the person did not ask for it, also when the
   *  tab is a fixed one (the one of "+"). */
  function openForAssistant(entry: FSEntry, rootId: string) {
    return openFile(entry, rootId, false, true, manager.activePane(), false);
  }

  function closeTabs(pane: PaneStore, tabIds: readonly string[]) {
    pane.tabs.closeTabs(tabIds);
  }

  /** MRK-108: sweeps a root's tabs out of ONE pane — the direct-close path's
   *  hook (folder.ts onRootClosed): `pane` is the hint the close publishes
   *  with, and without one the active pane. The request flow's unsaved
   *  gesture does not come through here: it closes the snapshot roots' tabs
   *  in every current pane itself (folder.ts closeSnapshotRootTabs),
   *  synchronously with its final scan. */
  function closeRootTabs(rootId: string, pane: PaneStore = manager.activePane()) {
    // The document that takes their place is not one that the person chose.
    state.withoutNavHistory(() => pane.tabs.closeTabsByRoot(rootId));
  }

  /** The files of these tabs went to the Trash: the tabs close in every pane. A
   *  text that is not saved stays, with its notice (save-failure.ts). */
  function closeTrashedTabs(left: (tab: TabState) => boolean) {
    for (const pane of manager.panes()) {
      const unsaved = new Set(openCopiesWhere([pane], left).filter((copy) => copy.unsaved).map((copy) => copy.tab.id));
      closeTabs(pane, pane.tabs.tabs().filter((tab) => left(tab) && !unsaved.has(tab.id)).map((tab) => tab.id));
    }
  }

  /**
   * Point a tab at the file's new path after a rename or move. The active tab
   * re-aims the shared OS watcher when focused and restarts a pending read.
   * A move across workspaces replaces the root-bearing tab id.
   */
  /** A rename in the app is not a change of the document on the screen (MRK-202):
   *  the entries followed the file (moveNavHistory), and the history records
   *  nothing. */
  function renameOpenTab(pane: PaneStore, rootId: string, oldPath: string, entry: FSEntry, newRootId: string = rootId, tabId?: string) {
    state.withoutNavHistory(() => { renameOpenTabNow(pane, rootId, oldPath, entry, newRootId, tabId); });
  }

  function renameOpenTabNow(pane: PaneStore, rootId: string, oldPath: string, entry: FSEntry, newRootId: string = rootId, tabId?: string) {
    const activeTab = pane.tabs.getActiveTab();
    const tab = tabId ? pane.tabs.getTab(tabId) : activeTab?.rootId === rootId && activeTab.filePath === oldPath
      ? activeTab : pane.tabs.findTabByFile(oldPath, rootId);
    const active = tab?.id === activeTab?.id;
    if (!tab) return;
    // A watcher refresh keeps the previous HTML on screen, so it does not set
    // loading. Its clean, marked tab still needs to read from the new path.
    const reloadPending = active && !!tab.diskChange && !tab.needsLoad
      && (pane.loading() || (state.autoRefresh() && isTabClean(pane, tab)));
    const watch = (includePaths: string[]) => {
      if (pane === manager.activePane()) syncWatcher(entry, rootPaths().get(newRootId), includePaths);
    };
    pruneConfirmed();
    releasePending(rootId, oldPath);
    let pending = pendingEntries.get(newRootId);
    if (!pending) pendingEntries.set(newRootId, pending = new Map());
    pending.set(entry.path, { entry, tree: currentTree(newRootId) });
    const content = active && !tab.needsLoad ? pane.editorContent() : tab.editorContent;
    const folderOf = (path: string) => path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    const base = folderOf(entry.path);
    // A loaded document renamed where its includes resolve the same way (same
    // workspace, folder and format) keeps the dependencies its last accepted
    // conversion confirmed, nested includes included: the direct scan below
    // sees only the first layer and would stop the watcher on the rest.
    const sameResolution = newRootId === rootId && !tab.needsLoad
      && folderOf(oldPath) === base && isMdFile(oldPath) === isMdFile(entry.path);
    const includePaths = sameResolution
      ? tab.includePaths
      : isMdFile(entry.path)
        ? getMarkdownIncludePaths(content, base)
        : getIncludePaths(content, base);
    const invalidatePreview = !tab.needsLoad && !sameResolution
      && (tab.includePaths.length > 0 || includePaths.length > 0 || isMdFile(oldPath) !== isMdFile(entry.path));
    if (newRootId === rootId) {
      // The active tab's live buffer and history go into its entry BEFORE the
      // id changes: the rewrite below kills the old id, and the key-change
      // save that follows would be refused under a dead key (MRK-126 stage 2).
      state.flushEditorHistory(pane, tab.id);
      const renamedTab = pane.tabs.updateTabFile(tab.id, entry.path, entry.name, rootId, { includePaths }, displacedAsDraft);
      if (!renamedTab) return;
      if (invalidatePreview) {
        pane.tabs.updateTabContent(renamedTab.id, { diskChange: Symbol() });
      }
      // The loaded document keeps its include reader under the new path.
      if (!tab.needsLoad) state.rekeyReader(pane, rootId, oldPath, entry.path);
      // …and its undo history: the entry moves to the new id.
      state.rekeyEditorHistory(pane, tab.id, renamedTab.id);
      if (active) {
        pane.setSelectedFile(entry);
        pane.setSelectedRootId(rootId);
      }
      // An edit still waiting for its preview follows the new identity.
      state.carryEdit(
        { pane, tabId: tab.id, rootId, filePath: oldPath },
        { pane, tabId: renamedTab.id, rootId, filePath: entry.path },
      );
      if (active && (renamedTab.needsLoad || reloadPending)) {
        void loadTabContent(pane, entry, renamedTab, false, reloadPending);
        return;
      }
      if (active) watch(renamedTab.includePaths);
      return;
    }
    // Replace the root-bearing identity in place; closing it would select a
    // neighbour and could start that tab's pending load during this move.
    // The live buffer and history go into the entry BEFORE the id changes
    // (MRK-126 stage 2 — same reason as the same-root branch above).
    state.flushEditorHistory(pane, tab.id);
    const carried = active && !tab.needsLoad
      ? {
          editorContent: pane.editorContent(),
          savedContent: pane.savedContent(),
          html: reloadPending ? tab.html : pane.html(),
          frontmatter: pane.frontmatter(),
          editorMode: pane.editorMode(),
        }
      : {
          editorContent: tab.editorContent,
          savedContent: tab.savedContent,
          html: tab.html,
          frontmatter: tab.frontmatter,
          editorMode: tab.editorMode,
        };
    const renamedTab = pane.tabs.updateTabFile(tab.id, entry.path, entry.name, newRootId, { ...carried, includePaths }, displacedAsDraft);
    if (!renamedTab) return;
    if (invalidatePreview) pane.tabs.updateTabContent(renamedTab.id, { diskChange: Symbol() });
    // The reader the tab loaded with resolves against the old workspace: the
    // pending conversion must read the includes of the destination one.
    if (!tab.needsLoad) state.rebindReader(pane, newRootId, entry.path);
    // The undo history follows the tab to its new identity (MRK-126 stage 2).
    state.rekeyEditorHistory(pane, tab.id, renamedTab.id);
    state.carryEdit(
      { pane, tabId: tab.id, rootId, filePath: oldPath },
      { pane, tabId: renamedTab.id, rootId: newRootId, filePath: entry.path },
    );
    if (!active) return;
    const id = renamedTab.id;
    pane.setSelectedFile(entry);
    pane.setSelectedRootId(newRootId);
    if (tab.needsLoad || reloadPending) {
      void loadTabContent(pane, entry, { id, rootId: newRootId }, false, reloadPending);
      return;
    }
    // The pane keeps the working buffer across the identity replacement.
    pane.setEditorContent(carried.editorContent);
    pane.setSavedContent(carried.savedContent);
    pane.setHtml(carried.html);
    pane.setFrontmatter(carried.frontmatter);
    pane.setEditorMode(carried.editorMode);
    watch(includePaths);
  }

  function moveTab(tabId: string, fromPaneIndex: number) {
    const panes = manager.panes();
    const source = panes[fromPaneIndex];
    const tab = source?.tabs.getTab(tabId);
    if (!source || !tab) return;
    if (tab.rootId === SCRATCH_ROOT_ID) {
      // A draft has no tree and no folder: it moves with the name it shows,
      // still a draft that is not saved.
      moveTabOf(fromPaneIndex, tab, { kind: "file", name: tab.fileName, path: tab.filePath });
      return;
    }
    const listed = state.findEntryByPath(tab.filePath, tab.rootId);
    const rootPath = rootPaths().get(tab.rootId);
    if (!listed && tab.filePath && rootPath) {
      // Not in the tree is not deleted: the disk tells.
      void isOnDisk(rootPath, tab.filePath).then((exists) => {
        const now = source.tabs.getTab(tabId);
        const isSame = now?.filePath === tab.filePath && now.rootId === tab.rootId && rootPaths().has(tab.rootId);
        if (exists === false || !isSame) return;
        // The panes can have changed place meanwhile.
        const from = manager.panes().indexOf(source);
        if (from >= 0) moveTabOf(from, now, { kind: "file", name: tab.fileName, path: tab.filePath });
      });
      return;
    }
    if (listed?.kind === "file") {
      moveTabOf(fromPaneIndex, tab, listed);
    } else if (!listed && !rootPath && !tab.needsLoad && tab.filePath) {
      // The folder closed and the text is still here (MRK-278): it moves as
      // it is, under the name the tab shows. One without text waits for its
      // folder, as its selection does.
      moveTabOf(fromPaneIndex, tab, { kind: "file", name: tab.fileName, path: tab.filePath });
    }
  }

  function moveTabOf(fromPaneIndex: number, tab: NonNullable<ReturnType<PaneStore["tabs"]["getTab"]>>, entry: FSEntry) {
    const panes = manager.panes();
    const source = panes[fromPaneIndex]!;
    const tabId = tab.id;
    const targetIndex = fromPaneIndex === 0 ? 1 : 0;
    const existingTarget = panes[targetIndex];
    const target = existingTarget ?? manager.splitFromActive();
    if (!target) return;
    // The history follows the tab: the entries of its document in the source pane
    // go to the pane that has it now (MRK-202).
    state.moveNavHistory((entry) => entry.paneId === source.paneId
      && entry.rootId === tab.rootId && entry.path === tab.filePath ? { paneId: target.paneId } : undefined);

    // Only the active source tab owns the pane's live working buffer.
    const content = source.tabs.activeTabId() === tabId && !tab.needsLoad
      ? {
          editorContent: source.editorContent(),
          savedContent: source.savedContent(),
          html: source.html(),
          frontmatter: source.frontmatter(),
          editorMode: source.editorMode(),
        }
      : tab;
    const moved = {
      editorContent: content.editorContent,
      savedContent: content.savedContent,
      html: content.html,
      frontmatter: content.frontmatter,
      editorMode: content.editorMode,
      includePaths: tab.includePaths,
      needsLoad: tab.needsLoad,
      diskChange: tab.diskChange,
      held: tab.held,
      cameBack: tab.cameBack,
      ...source.tabs.placeOf(tabId),
    };

    // To move a fixed tab opens nothing; to move a temporary one fixes it.
    if (!tab.isPinned) state.handleFileKept?.(tab.rootId, tab.filePath);
    // A saved tab that the source keeps closed goes with it.
    const kept = source.keptClosed();
    if (kept) source.keepClosed({ ...kept, tabs: kept.tabs.filter((each) => each.rootId !== tab.rootId || each.filePath !== tab.filePath) });
    if (existingTarget) manager.setActivePane(targetIndex);

    // The other pane holds this file: one tab stays, by the same rule that
    // keeps a collapse from losing a text (MRK-330). The merge handler
    // (create-app-state.ts) moves the undo history, the reader and a pending
    // edit with the text that does travel.
    const existingTargetTab = target.tabs.findTabByFile(tab.filePath, tab.rootId);
    if (existingTargetTab) {
      const staying = manager.mergeTabInto(target, source, tab);
      // A move is not a close: the tab goes into the other pane, not into
      // the reopen history of this one (MRK-165).
      source.tabs.closeTabsWithoutReopen([tabId]);
      // The tab that stays is the one on the screen, with the keyboard.
      target.tabs.activateTab(staying);
      void selectTab(target, staying === existingTargetTab.id
        ? target.tabs.findTabByFile(tab.filePath, tab.rootId) ?? existingTargetTab
        : { ...tab, id: staying }, true);
      return;
    }

    const targetId = target.tabs.openTab(entry, tab.rootId);
    target.tabs.updateTabContent(targetId, moved);
    target.setEditorContent(moved.editorContent);
    target.setSavedContent(moved.savedContent);
    target.setHtml(moved.html);
    target.setFrontmatter(moved.frontmatter);
    target.setEditorMode(moved.editorMode);
    // The include reader (root and cache) goes with a loaded tab; an unloaded
    // one builds its own when it loads.
    if (!tab.needsLoad) state.transferReader(source, target, tab.rootId, tab.filePath);
    state.carryEdit(
      { pane: source, tabId, rootId: tab.rootId, filePath: tab.filePath },
      { pane: target, tabId: targetId, rootId: tab.rootId, filePath: tab.filePath },
    );
    // The moved tab keeps its undo history (MRK-126 stage 2): flush the live
    // view while the source tab is still live, then move the entry — the
    // source keeps none, and the close's prune finds nothing to drop.
    state.flushEditorHistory(source, tabId);
    state.transferEditorHistory(source, target, tabId, targetId);
    // A move is not a close: the tab goes into the other pane, not into
    // the reopen history of this one (MRK-165).
    source.tabs.closeTabsWithoutReopen([tabId]);
    void selectTab(target, { ...tab, id: targetId }, true);
  }

  return {
    selectTab, activateTab, openFile, openForAssistant, updateLoadedTabCache,
    closeTabs, closeRootTabs, closeTrashedTabs, renameOpenTab, moveTab, recoveredPath,
  };
}
