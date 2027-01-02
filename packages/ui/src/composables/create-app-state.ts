import { createEffect, createMemo, createSignal, flush, onSettled, runWithOwner, untrack, type Setter } from "solid-js";
import { isListedInTree } from "@markdraw/core/file-type-visibility.ts";
import type { FSEntry, QualifiedPath, WorkspaceRoot } from "@markdraw/core/types.ts";
import { getIncludePaths } from "@markdraw/core/asciidoc.ts";
import { getMarkdownIncludePaths } from "@markdraw/core/markdown.ts";
import { makeTabId, parseTabId, type TabId } from "@markdraw/core/tabs.ts";
import { createPaneManager, type PaneManager } from "./create-pane-manager.ts";
import { documentRootId, type PaneStore } from "./create-pane-store.ts";
import { findInApp } from "../lib/app-elements.ts";
import { heldText } from "../lib/held-address.ts";
import { measurePaperWidths } from "../lib/paper-width.ts";
import type { EditorApi } from "../components/editor.tsx";
import {
  createEditorHistoryStore,
  type EditorHistory,
  type EditorHistoryEntry,
} from "./create-editor-history-store.ts";
import { createAiChatApprovals } from "./create-ai-chat-approvals.ts";
import { createAiChatSessions } from "./create-ai-chat-sessions.ts";
import type { ChatFileLocation, ChatTurn } from "./create-ai-chat-store.ts";
import { createAiInlineStore } from "./create-ai-inline-store.ts";
import { createAiRead, installAiDraftRegistry, type AiRead, type AiReadFile } from "./create-ai-drafts.ts";
import {
  type AiContextItem,
  type AiInlineReference,
  activeItemId,
  type AiOpenDocument,
  type FilePlace,
  isSameFile,
  buildContextPreamble,
  createAiFollow,
  dedupeTokenLabel,
} from "./ai-context.ts";
import { getChatSessionsIndex } from "@markdraw/core/ai-chat-sessions.ts";
import {
  getRightPanelTabsState,
  setRightPanelTabsState,
  type SpecialTabState,
} from "@markdraw/core/right-panel-tabs.ts";
import { getStoredAiMode, setStoredAiMode, type AIChatMode } from "@markdraw/core/ai-prefs.ts";
import { formatChatTranscript } from "../lib/chat-export.ts";
import { flushPendingMermaid } from "../lib/mermaid-flush.ts";
import type { AIProvider, AITool } from "@markdraw/ai/types.ts";
import type { CustomInstructions } from "@markdraw/ai/slash-commands.ts";
import type { ReadFiles } from "@markdraw/core/asciidoc.ts";
import type { ConvertOptions, ConvertResult } from "@markdraw/core/converter.ts";
import type { Frontmatter } from "@markdraw/core/frontmatter.ts";
import {
  applyCodeTheme,
} from "@markdraw/core/code-theme.ts";
import {
  computeReadingMetrics,
  computeReadingMetricsFromHtml,
  computeReadingMetricsFromPage,
  computeReadingMetricsFromSource,
  formatReadingTime,
  type ReadingMetrics,
} from "@markdraw/core/reading-metrics.ts";
import {
  getReaderMode,
  setReaderMode as persistReaderMode,
} from "@markdraw/core/reader-mode.ts";
import {
  type BacklinkIndex,
  findBacklinks,
} from "@markdraw/core/backlinks.ts";
import {
  type RecentFile,
  addRecentFile,
  clearRecentFiles,
  getRecentFiles,
  isPathWithin,
  moveRecentFiles,
  movedRecentFile,
  recentFilePath,
  removeRecentFile,
  removeRecentFilesAt,
} from "@markdraw/core/recent-files.ts";
import {
  type RecentFolder,
  addRecentFolder,
  clearRecentFolders,
  getRecentFolders,
  removeRecentFolder,
} from "@markdraw/core/recent-folders.ts";
import {
  type FontPrefs,
  FontFamilies,
  FontSizes,
  applyFontPrefs,
  getStoredFontPrefs,
  setStoredFontPrefs,
} from "@markdraw/core/font-prefs.ts";
import {
  type IndentMode,
  getStoredIndentMode,
  getStoredIndentSize,
  getStoredLineNumbers,
  getStoredShowInvisibles,
  getStoredSyncScroll,
  getStoredWrapText,
  setStoredIndentMode,
  setStoredIndentSize,
  setStoredLineNumbers,
  setStoredShowInvisibles,
  setStoredSyncScroll,
  setStoredWrapText,
} from "@markdraw/core/editor-prefs.ts";
import {
  getStoredRespectGitignore,
  getStoredShowAllDirs,
  getStoredShowAllFiles,
  getStoredShowHiddenEntries,
  setStoredRespectGitignore,
  setStoredShowAllDirs,
  setStoredShowAllFiles,
  setStoredShowHiddenEntries,
} from "@markdraw/core/file-tree-prefs.ts";
import {
  type CloseBehavior,
  getStoredCloseBehavior,
  getStoredShowTrayIcon,
  setStoredCloseBehavior,
  setStoredShowTrayIcon,
} from "@markdraw/core/window-prefs.ts";
import {
  type FavoriteFile,
  addFavorite,
  getFavorites,
  isFavorite,
  removeFavorite,
} from "@markdraw/core/favorites.ts";
import { fileKind, isHtmlFile, isMdFile, isSupportedFile, UNSUPPORTED_CONTENT } from "@markdraw/core/utils.ts";
import { extractTocFromHtml } from "../lib/html-fragment.ts";
import * as m from "@markdraw/i18n";
import type { DocumentNotice } from "../components/pane-notice.tsx";

export type ThemeMode = "system" | "light" | "dark";

/** An in-progress inline create in the file tree. `parentPath` is the
 *  workspace-relative directory the new entry goes into ("" = workspace root). */
export type CreatingAt = {
  parentPath: string;
  rootId: string;
  kind: "file" | "folder";
};

/** An entry placed on the tree clipboard via "Cut" (move) or "Copy"
 *  (duplicate), waiting for a "Paste" into a target directory. Scoped to a
 *  single root — pasting is only offered on directories of the same `rootId`.
 *  `mode` decides whether Paste moves the original or copies it. */
export type MoveClipboard = {
  entry: FSEntry;
  rootId: string;
  mode: "cut" | "copy";
};

/** A resolved file/folder reference attached to the chat as a context chip
 *  (@-mention and the file-tree "Add to chat" share this single path). For
 *  `kind: "folder"` the content is a subtree listing the host built from the
 *  workspace tree; otherwise it's the file's text. */
export interface AiMentionContext {
  /** The resolved text injected into the prompt (file content / folder listing). */
  content: string;
  kind?: "file" | "folder";
  /** Chip label — the file name, or "dir/" for a folder listing. */
  label: string;
  path?: string;
  rootId?: string;
  rootPath?: string;
  absolutePath?: string;
}

/** The document an edit conversion belongs to, as it is named when the edit
 *  runs (after a rename that is the new path, not the one it loaded under). */
export interface ConvertedDoc {
  filePath: string;
  rootId: string | null;
  tabId: string | null;
}

/** How one open document reads its includes: its workspace root and cache. */
export interface DocReader {
  readFile: (path: string) => Promise<string | null>;
  /** Batched read, one call per layer of nested includes. */
  readFiles?: ReadFiles;
  /** Called after an edit conversion of this document was published (to the
   *  pane, or to the snapshot of its background tab): the loader refreshes what
   *  the document depends on (watched includes). `consulted` is every path that
   *  accepted conversion asked the reader for, missing files included, and
   *  nothing the reader's cache holds from older versions of the text. */
  converted?: (pane: PaneStore, content: string, doc: ConvertedDoc, consulted: ReadonlySet<string>) => void;
}

/** One checklist entry of the live AI plan (model-maintained, user-steered). */
export interface AiPlanItem {
  done: boolean;
  text: string;
}

/** The live plan the model maintains via app__update_plan. */
export interface AiPlanState {
  items: AiPlanItem[];
}

/** Document identity captured at the moment a `#id` link is clicked. */
export interface FragmentSource {
  readonly id: string;
  readonly paneId: string;
  readonly tabId: string;
  readonly rootId: string;
  readonly path: string;
}

/** A file of an open folder. */
export interface FileToCopy {
  readonly rootId: string;
  readonly path: string;
  readonly name: string;
}

/** How long an export waits for what the document still needs. */
const EXPORT_WAIT_MS = 5000;
/** For the answer of a page that has nothing to wait for, also when no time is left. */
const MIN_ANSWER_MS = 100;

interface AppStateConfig {
  applyTheme: (mode: ThemeMode) => void;
  convertAdoc: (opts: ConvertOptions) => Promise<ConvertResult>;
  convertMarkdown: (opts: ConvertOptions) => Promise<ConvertResult>;
  getStoredTheme: () => ThemeMode;
  printPage?: () => void | Promise<void>;
  /** A `.html` file in the preview goes to the paper by its frame: the frame
   *  prints itself, or the host prints the page again with `pagePaper`. Without
   *  it, the file is printed as its source. */
  printsFrames?: boolean;
  /** The host prints the page of a `.html` file in a window of its own, where
   *  the frame cannot: `prepare` opens the address and says what its pictures
   *  did, `run` opens the dialog of the system and ends when the dialog ends,
   *  `cancel` gives up a paper that will not be printed. The desktop app gives
   *  it on a Mac, whose WebKit gives `window.print()` to a delegate that wry
   *  does not have (`print_page.rs`). */
  pagePaper?: {
    prepare(address: string, waitMs: number): Promise<"loaded" | "missing">;
    run(): Promise<void>;
    cancel(): Promise<void>;
  };
  /** Asks the person for a place and copies the file there. A host that shows PDFs
   *  gives it, and then a PDF is copied where another document is printed. */
  saveFileCopy?: (file: FileToCopy) => Promise<void>;
  /** When provided, the per-document signals on AppState (html,
   *  editorContent, …) proxy through this manager's active pane. The
   *  Phase 1 hosts pass an explicit instance; falling back to a fresh
   *  manager keeps standalone callers (tests, the storybook ext if
   *  any) working without any boilerplate. */
  paneManager?: PaneManager;
  /** What `pane` says above the text it shows (a save that failed), or null.
   *  Tracked: the host reads its own signals here. */
  documentNotice?: (pane: PaneStore) => DocumentNotice | null;
  /** Builds the active AI provider for chat/inline/diagram, or null when none
   *  is configured. The single DI seam every AI surface consumes. M1 hosts
   *  inject the MockProvider; DJA-11F swaps in a real engine. */
  createAIProvider?: () => AIProvider | null;
  /** Resolves the tools the chat may call this turn (MCP servers via the Rust
   *  manager + in-process app tools). Injected by the host so packages/ui stays
   *  free of Tauri. Resolved lazily per send. */
  getAITools?: () => AITool[] | Promise<AITool[]>;
  /** Custom instructions merged into the chat system prompt (omp#1 — e.g. the
   *  workspace's `.markdraw/instructions.md`). Read fresh per send. */
  getCustomInstructions?: () => CustomInstructions | undefined;
  /** Optional host-built skill instructions for the current chat turn. The host
   *  owns filesystem discovery; packages/ui only injects the returned text. */
  getSkillContext?: (request: {
    history: ChatTurn[];
    mode: AIChatMode;
    userMessage: string;
  }) => string | undefined;
  /** Persist a plan produced in Plan mode (the host writes it to
   *  `.markdraw/plans`). Called with the assistant's plan text. */
  onPlanComplete?: (content: string) => void;
  /** Where the path of a finished chat tool call is on the disk. `inApp`: the
   *  call was to a tool of the app itself. */
  locateChatFile?: (path: string, inApp: boolean) => ChatFileLocation | null;
  /** Open a file that a chat reply created or changed. */
  openChatFile?: (file: ChatFileLocation) => void;
  /** The text of a document on the disk, for a chat message that waited until
   *  the document was closed. Fails when the file is gone. `saved`: the person
   *  saved a draft there, so no open folder has to have it. */
  readChatDocument?: (file: { path: string; rootId?: string; saved?: true }) => Promise<string>;
  /** Export a chat transcript (the host shows a Save dialog + writes the file). */
  onExportChat?: (payload: { title: string; markdown: string }) => void;
  /** Display copy of the arguments of a tool that waits for Accept/Reject. */
  displayToolArgs?: (args: unknown) => unknown;
  /** The text of a selection for the chat, with no password or key of `document`,
   *  which has it. `at` is its offset there, when it is known. */
  scrubSelection?: (text: string, document: string, at?: number) => string;
}

export { FontFamilies, FontSizes };

/** The entry of `path`, or null. Only the folders on the way to it are entered: the
 *  tree can have hundreds of thousands of files (MRK-412). */
export function findEntryInTree(entries: readonly FSEntry[], path: string): FSEntry | null {
  for (const entry of entries) {
    if (entry.path === path) return entry;
    if (path[entry.path.length] === "/" && path.startsWith(entry.path)) return findEntryInTree(entry.children ?? [], path);
  }
  return null;
}

/** The unread folders on the way to `path`, outermost first. A path under
 *  one of them is not "gone": nobody has read what is inside. */
export function unreadAncestors(entries: FSEntry[], path: string): string[] {
  const parts = path.split("/");
  const out: string[] = [];
  let list = entries;
  for (let i = 0; i < parts.length - 1; i++) {
    const dir = list.find((e) => e.kind === "directory" && e.path === parts.slice(0, i + 1).join("/"));
    if (!dir) return out;
    if (dir.unread) out.push(dir.path);
    list = dir.children ?? [];
    if (list.length === 0 && dir.unread) return out;
  }
  return out;
}

export function isUnderUnread(entries: FSEntry[], path: string): boolean {
  return unreadAncestors(entries, path).length > 0;
}

/**
 * Walk the tree and produce a Set of paths that should be visible given the
 * current filter flags and search text.
 *
 * The search text matches each entry's NAME or its workspace-relative PATH
 * (MRK-98), so a query containing "/" ("media/sample.png") finds the file;
 * the ancestor folders of a match stay visible through the `childrenVisible`
 * propagation below, exactly as they do for name matches.
 *
 * Returning a Set instead of transforming the entries keeps every FSEntry
 * reference stable across toggles — Solid's `<For>` reuses the existing
 * `FileTreeItem` instances, and we just flip a `Show` per item. Without
 * this, toggling Show All Files unmounts/remounts every visible item plus
 * its Kobalte ContextMenu/DropdownMenu, which is what made the screen
 * freeze on large trees.
 */
export function computeVisiblePaths(
  entries: FSEntry[],
  showAllDirs: boolean,
  showAllFiles: boolean,
  search: string,
): Set<string> {
  const result = new Set<string>();
  const lowerSearch = search ? search.toLowerCase() : "";

  function walk(list: FSEntry[]): boolean {
    let anyVisible = false;
    for (const entry of list) {
      if (entry.kind === "directory") {
        const childrenVisible = entry.children ? walk(entry.children) : false;
        const lowerPath = entry.path.toLowerCase();
        const dirMatchesSearch =
          !lowerSearch ||
          entry.name.toLowerCase().includes(lowerSearch) ||
          lowerPath.includes(lowerSearch);
        // An unread folder has no children to match through: it shows only
        // by its own name (or by the plain Show All Dirs rule), never
        // because of what might be inside it. With no search, an unread
        // folder shows even with Show All Folders off — nobody knows if it
        // has a document inside, and hiding it would say "nothing there".
        // `.git` is the exception: it has none, and follows the option.
        const unreadAllowed = entry.unread && !!lowerSearch && dirMatchesSearch;
        const unreadVisible = entry.unread && entry.name !== ".git" && !lowerSearch;
        if ((showAllDirs || childrenVisible || unreadAllowed || unreadVisible)
          && (!lowerSearch || childrenVisible || dirMatchesSearch)) {
          result.add(entry.path);
          anyVisible = true;
        }
      } else {
        // MRK-96: the visible-type rule lives in the shared predicate so
        // Quick Open (app-shell.tsx `quickOpenFiles`) honours the same
        // "Show All Files" preference instead of re-listing extensions.
        const typeAllowed = isListedInTree(entry.name, showAllFiles);
        const lowerPath = entry.path.toLowerCase();
        const matchesSearch =
          !lowerSearch ||
          entry.name.toLowerCase().includes(lowerSearch) ||
          lowerPath.includes(lowerSearch);
        if (typeAllowed && matchesSearch) {
          result.add(entry.path);
          anyVisible = true;
        }
      }
    }
    return anyVisible;
  }

  walk(entries);
  return result;
}

/** One ordered right-panel strip tab (an open special pane or a chat session). */
export interface RightPanelTabModel {
  /** "toc" | "backlinks" | chat session id. */
  id: string;
  kind: "toc" | "backlinks" | "chat";
  /** Chat title (empty for specials — the strip derives their label). */
  title: string;
  streaming: boolean;
  /** A request of this chat waits for the decision of the person. */
  awaitingDecision: boolean;
  pinned: boolean;
  /** Sort key: special.openedAt or chat.createdAt (pinned float left first). */
  orderKey: number;
}

/** The pane has a tab whose text is in memory. With no workspace open that is a
 *  draft, or a file whose text was not saved when its workspace closed; a file
 *  tab reopened without its workspace has nothing to show. */
/** Where the document of a selection was, captured when its popover showed
 *  (MRK-410). `tabId` says whether that document is still open; `content` is
 *  the text its offsets and the secret scrub pointed at, so the lines and the
 *  scrubbing do not read the buffer of the pane that answers the click. */
export interface SelectionDoc {
  tabId: TabId | null;
  name: string | null;
  path: string | null;
  rootId: string | null;
  content: string;
}

export function holdsDocument(pane: PaneStore): boolean {
  return pane.tabs.tabs().some((tab) => tab.filePath && !tab.needsLoad);
}

/** The mode of the pane for the buttons of the toolbar, also while its file is read: a
 *  press on a mode then counts when the text arrives (MRK-444). */
export function toolbarPaneEditorMode(pane: PaneStore): "edit" | "split" | "preview" {
  const file = pane.selectedFile();
  const kind = file ? fileKind(file.name) : null;
  if (kind === "image" || kind === "pdf") return "preview";
  return kind === "other" && pane.html() !== UNSUPPORTED_CONTENT ? "edit" : pane.editorMode();
}

export function effectivePaneEditorMode(pane: PaneStore): "edit" | "split" | "preview" {
  const mode = toolbarPaneEditorMode(pane);
  // Keep the preview's loading/error display available without mounting an
  // editor on a restored tab whose working buffer has not been read yet.
  if (mode !== "preview" && pane.tabs.getActiveTab()?.needsLoad) return "preview";
  return mode;
}

export { isSameFile };

/** Remove the explicit files that are the active one, which is sent already.
 *  Without an active file that is sent, nothing is a duplicate. */
export function dedupeActivePath(
  items: readonly AiContextItem[],
  sentActive: FilePlace | undefined,
): AiContextItem[] {
  if (!sentActive) return [...items];
  return items.filter((item) => !(item.kind === "file" && isSameFile(item, sentActive)));
}

export interface SentActiveContext {
  label: string;
  path: string;
  content: string;
  fileKind: string;
  rootId?: string;
}

/** Build the context exactly as the chat sends it. The active item is present
 *  only for a non-empty text document; Excalidraw and empty documents stay
 *  label-only, and then the same file attached by the person is sent. Explicit
 *  items retain their order and pathless entries, while only the explicit
 *  files that are the active one, when it is sent, are removed. */
export function getSentContextItems(
  active: SentActiveContext | null | undefined,
  explicitItems: readonly AiContextItem[],
): AiContextItem[] {
  const items: AiContextItem[] = [];
  if (active && active.fileKind === "document" && active.content.trim()) {
    items.push({
      id: activeItemId(active.path),
      kind: "file",
      label: active.label,
      path: active.path,
      ...(active.rootId !== undefined ? { rootId: active.rootId } : {}),
      content: active.content,
    });
  }
  items.push(...dedupeActivePath(explicitItems, items[0]));
  return items;
}

/** Host side of the composer's inline references (a selection chip becomes an
 *  inline "@token" in the chat message). The mounted composer registers a
 *  consumer while it lives; the host hands each request to it directly, so no
 *  effect has to watch a request signal and clear it — that self-write is
 *  Solid's EFFECT_WRITES_OWN_SOURCE. A request made with no mounted composer
 *  (the chat tab was closed when the user hit ⌘I) waits in a pending slot and
 *  the next composer drains it. */
export interface AiInlineReferenceHost {
  /** Register the mounted composer's consumer; returns its unregister. The
   *  consumer answers whether it inserted the token (a detached panel says
   *  no and leaves the request pending for the visible one). */
  register(consumer: (reference: AiInlineReference) => boolean): () => void;
  /** Take the request that arrived while no composer was mounted, if any. */
  takePending(): AiInlineReference | null;
}

/** A place in the "Go back" history: a document and the pane it was shown in
 *  (MRK-202). Walking to it takes that pane in use. */
export interface NavPlace extends QualifiedPath {
  paneId: string;
}

export function createAppState(config: AppStateConfig) {
  // ── Pane manager (per-document signals proxy through here) ─────────────
  // Per the split-panes feature plan, every signal that describes
  // "the file being viewed" — html, editorContent, savedContent,
  // frontmatter, editorMode, selectedFile, selectedRootId, loading —
  // lives inside the PaneStore for whichever pane is currently active.
  // AppState exposes proxy getters/setters with the same names so
  // existing consumers (Editor, Preview, file-loader, navigation)
  // don't need to know about panes.
  const paneManager: PaneManager = config.paneManager ?? createPaneManager();

  // ── Core signals ────────────────────────────────────────────────────────

  const html = (): string => paneManager.activePane().html();
  const setHtml = ((value: unknown) =>
    (paneManager.activePane().setHtml as (v: unknown) => unknown)(value)) as Setter<string>;
  const frontmatter = (): Frontmatter | null => paneManager.activePane().frontmatter();
  const setFrontmatter = ((value: unknown) =>
    (paneManager.activePane().setFrontmatter as (v: unknown) => unknown)(value)) as Setter<Frontmatter | null>;
  // The tree row being renamed. Two open folders can hold the same relative
  // path, so the folder is part of it.
  const [editingPath, setEditingPath] = createSignal<QualifiedPath | null>(null);
  const [creatingAt, setCreatingAtSignal] = createSignal<CreatingAt | null>(null);
  /** The name field is a row of the file tree, so asking for one shows the
   *  sidebar. Reader mode hides it on purpose and stays as it is: the request
   *  ends there, and the person reads why. */
  function setCreatingAt(target: CreatingAt | null): void {
    if (target && readerMode()) {
      // Loaded here: this module also runs where components do not compile (the
      // Bun tests of the desktop app).
      const title = m.tree_create_reader_mode();
      void import("../components/ui/toast.tsx").then(({ showToast }) => {
        showToast({ title, variant: "warning", duration: 8000 });
      });
      setCreatingAtSignal(null);
      return;
    }
    if (target) setSidebarVisible(true);
    setCreatingAtSignal(target);
  }
  const [moveClipboard, setMoveClipboard] = createSignal<MoveClipboard | null>(null);
  const loading = (): boolean => paneManager.activePane().loading();
  const setLoading = ((value: unknown) =>
    (paneManager.activePane().setLoading as (v: unknown) => unknown)(value)) as Setter<boolean>;
  const [autoRefresh, setAutoRefresh] = createSignal(true);
  const [tocVisible, setTocVisible] = createSignal(true);
  const [tocLevels, setTocLevels] = createSignal(3);
  const [themeMode, setThemeMode] = createSignal<ThemeMode>(
    config.getStoredTheme(),
  );
  const [darkMode, setDarkMode] = createSignal(
    document.documentElement.classList.contains("dark"),
  );

  onSettled(() => {
    applyCodeTheme("github-light", false);
  });

  // ── Font preferences ────────────────────────────────────────────────────

  const [fontPrefs, setFontPrefs] = createSignal<FontPrefs>(
    getStoredFontPrefs(),
  );

  createEffect(
    () => fontPrefs(),
    (prefs) => {
      applyFontPrefs(prefs);
    },
  );

  // ── Recent files ────────────────────────────────────────────────────────

  const [recentFiles, setRecentFiles] = createSignal<RecentFile[]>(
    getRecentFiles(),
  );
  const [recentFolders, setRecentFolders] = createSignal<RecentFolder[]>(
    getRecentFolders(),
  );
  const [favorites, setFavorites] = createSignal<FavoriteFile[]>(
    getFavorites(),
  );

  // ── Editor state ────────────────────────────────────────────────────────

  const editorMode = createMemo(() => effectivePaneEditorMode(paneManager.activePane()));
  const toolbarEditorMode = createMemo(() => toolbarPaneEditorMode(paneManager.activePane()));
  const setEditorMode = ((value: unknown) =>
    (paneManager.activePane().setEditorMode as (v: unknown) => unknown)(value)) as Setter<"edit" | "split" | "preview">;
  const editorVisible = () => editorMode() !== "preview";
  const [showLineNumbers, setShowLineNumbers] = createSignal(getStoredLineNumbers());
  const [showInvisibles, setShowInvisibles] = createSignal(getStoredShowInvisibles());
  const [indentMode, setIndentMode] = createSignal<IndentMode>(getStoredIndentMode());
  const [indentSize, setIndentSize] = createSignal(getStoredIndentSize());
  // The find bars are of their pane (MRK-73): the open flag and the request
  // pulse live on the pane's `SearchState`. These accessors keep the historical
  // `AppState` surface and answer for the pane in use, which is what the menu,
  // the shortcut and one-pane hosts ask.
  const editorSearchOpen = () => paneManager.activePane().editorSearch.open();
  const setEditorSearchOpen: (value: boolean | ((prev: boolean) => boolean)) => void =
    (value) => paneManager.activePane().editorSearch.setOpen(value);
  const editorFindTrigger = () => paneManager.activePane().editorSearch.trigger();
  const setEditorFindTrigger: (value: number | ((prev: number) => number)) => void =
    (value) => {
      const search = paneManager.activePane().editorSearch;
      const next = typeof value === "function" ? value(search.trigger()) : value;
      search.setTrigger(next);
      search.setOpen(next > 0);
    };
  const [wrapText, setWrapText] = createSignal(getStoredWrapText());
  const [syncScroll, setSyncScroll] = createSignal(getStoredSyncScroll());
  const editorContent = (): string => paneManager.activePane().editorContent();
  const setEditorContent = ((value: unknown) =>
    (paneManager.activePane().setEditorContent as (v: unknown) => unknown)(value)) as Setter<string>;
  const savedContent = (): string => paneManager.activePane().savedContent();
  const setSavedContent = ((value: unknown) =>
    (paneManager.activePane().setSavedContent as (v: unknown) => unknown)(value)) as Setter<string>;

  // ── Workspace roots ─────────────────────────────────────────────────────

  const [roots, setRoots] = createSignal<Map<string, WorkspaceRoot>>(new Map());
  const [rootOrder, setRootOrder] = createSignal<string[]>([]);
  const selectedRootId = (): string | null => paneManager.activePane().selectedRootId();
  const setSelectedRootId = ((value: unknown) =>
    (paneManager.activePane().setSelectedRootId as (v: unknown) => unknown)(value)) as Setter<string | null>;
  const selectedFile = (): FSEntry | null => paneManager.activePane().selectedFile();
  const setSelectedFile = ((value: unknown) =>
    (paneManager.activePane().setSelectedFile as (v: unknown) => unknown)(value)) as Setter<FSEntry | null>;
  const DEFAULT_SIDEBAR_WIDTH = 280;
  const [sidebarWidth, setSidebarWidth] = createSignal(DEFAULT_SIDEBAR_WIDTH);
  const DEFAULT_TOC_WIDTH = 340;
  const [tocWidth, setTocWidth] = createSignal(DEFAULT_TOC_WIDTH);
  const [sidebarVisible, setSidebarVisible] = createSignal(true);
  const [showAllDirs, setShowAllDirs] = createSignal(getStoredShowAllDirs());
  const [showAllFiles, setShowAllFiles] = createSignal(getStoredShowAllFiles());
  const [showHiddenEntries, setShowHiddenEntries] = createSignal(getStoredShowHiddenEntries());
  // Persist via effects rather than in a handler: these setters are
  // toggled from several call sites (app-shell menu, command palette,
  // __DEV__ helpers), and an effect catches every one of them.
  createEffect(() => showAllDirs(), (value) => {
    setStoredShowAllDirs(value);
  });
  createEffect(() => showAllFiles(), (value) => {
    setStoredShowAllFiles(value);
  });
  createEffect(() => showHiddenEntries(), (value) => {
    setStoredShowHiddenEntries(value);
  });
  const [respectGitignore, setRespectGitignore] = createSignal(getStoredRespectGitignore());
  const [closeBehavior, setCloseBehavior] = createSignal<CloseBehavior>(getStoredCloseBehavior());
  const [showTrayIcon, setShowTrayIcon] = createSignal(getStoredShowTrayIcon());

  // Derived: list of all roots ordered by rootOrder
  const rootsList = () => {
    const order = rootOrder();
    const rootsMap = roots();
    const allRoots = Array.from(rootsMap.values());
    
    if (order.length === 0) return allRoots;
    
    // Create a map for O(1) lookup
    const orderMap = new Map(order.map((id, idx) => [id, idx]));
    
    return allRoots.sort((a, b) => {
      const idxA = orderMap.get(a.id) ?? Infinity;
      const idxB = orderMap.get(b.id) ?? Infinity;
      return idxA - idxB;
    });
  };

  // Derived: the root selected in the tree. The open document can live in
  // another one: see `documentRootName`.
  const activeRoot = (): WorkspaceRoot | null => {
    const id = selectedRootId();
    return id ? roots().get(id) ?? null : null;
  };

  // Backward-compat: tree of active root
  const tree = () => activeRoot()?.entries ?? [];

  // Backward-compat: name of active root
  const rootName = () => activeRoot()?.name ?? "";

  // Name of the folder the open document belongs to.
  const documentRootName = () => {
    const id = documentRootId(paneManager.activePane());
    return id ? roots().get(id)?.name ?? "" : "";
  };

  // ── Navigation state ────────────────────────────────────────────────────

  // Preview heading-target — set when the Workspace Symbol search
  // (or similar cross-file jumps) navigates to a specific heading.
  // Preview's afterSwap walks the rendered article's h1-h6 nodes
  // and scrolls the matching one into view, then the TOC scroll
  // tracker auto-updates the active highlight.
  const [pendingHeadingText, setPendingHeadingText] = createSignal<string | null>(null);
  const [pendingFragment, writePendingFragment] = createSignal<string | null>(
    null,
  );
  /** Pane that owns the pending fragment: only that pane delivers it to its
   *  Preview, and only that pane clears it. Callers without a pane keep the
   *  historical global behaviour. */
  const [pendingFragmentOwner, setPendingFragmentOwner] = createSignal<string | null>(null);
  function setPendingFragment(fragment: string | null, paneId?: string | null) {
    setPendingFragmentOwner(fragment === null ? null : (paneId ?? null));
    writePendingFragment(fragment);
  }
  type HtmlNavigation = { rootId: string; path: string; fragment: string };
  const [pendingHtmlNavigation, updatePendingHtmlNavigation] = createSignal<Record<string, HtmlNavigation>>({});
  const [appliedHtmlNavigation, updateAppliedHtmlNavigation] = createSignal<Record<string, HtmlNavigation>>({});
  function clearAppliedHtmlNavigation(paneId: string) {
    updateAppliedHtmlNavigation((current) => {
      const next = { ...current };
      delete next[paneId];
      return next;
    });
  }
  function setPendingHtmlNavigation(paneId: string, target: HtmlNavigation | null) {
    updatePendingHtmlNavigation((current) => {
      const next = { ...current };
      if (target) next[paneId] = target;
      else delete next[paneId];
      return next;
    });
    clearAppliedHtmlNavigation(paneId);
  }
  function consumePendingHtmlNavigation(paneId: string, target: HtmlNavigation) {
    updatePendingHtmlNavigation((current) => {
      if (current[paneId] !== target) return current;
      const next = { ...current };
      delete next[paneId];
      return next;
    });
    updateAppliedHtmlNavigation((current) => ({ ...current, [paneId]: target }));
  }
  const previewSearchOpen = () => paneManager.activePane().previewSearch.open();
  const setPreviewSearchOpen: (value: boolean | ((prev: boolean) => boolean)) => void =
    (value) => paneManager.activePane().previewSearch.setOpen(value);
  const previewFindTrigger = () => paneManager.activePane().previewSearch.trigger();
  const setPreviewFindTrigger: (value: number | ((prev: number) => number)) => void =
    (value) => {
      const search = paneManager.activePane().previewSearch;
      const next = typeof value === "function" ? value(search.trigger()) : value;
      search.setTrigger(next);
      search.setOpen(next > 0);
    };
  const [navStack, setNavStack] = createSignal<NavPlace[]>([]);
  const [navIndex, setNavIndex] = createSignal(-1);
  // Empty “+” tabs do not have a file entry of their own. Navigation uses
  // this accessor to choose the current entry without changing the real
  // history position; navIndex itself always remains the real position.
  const emptyTabActive = () => paneManager.activePane().tabs.getActiveTab()?.filePath === "";

  // ── Drag-and-drop ──────────────────────────────────────────────────────

  const [dragOver, setDragOver] = createSignal(false);

  // ── Derived signals ─────────────────────────────────────────────────────

  /** The entries that the host looked for on the disk and did not find, and the
   *  folders that were closed: nothing of them can open. */
  const [navGone, setNavGone] = createSignal<ReadonlySet<string>>(new Set());
  const [closedFolders, setClosedFolders] = createSignal<ReadonlySet<string>>(new Set());
  const navKey = ({ path, rootId }: QualifiedPath) => `${rootId}\0${path}`;

  /** Drafts live only in their tab: the entry of one that no pane holds again is
   *  passed over, as a file that is gone (MRK-202). The `scratch://` scheme marks
   *  them, the same way the tab store tells a draft from a file. */
  const holdsDraft = (entry: QualifiedPath) => entry.path.startsWith("scratch://")
    && paneManager.panes().every((pane) => !pane.tabs.tabs().some((tab) => tab.rootId === entry.rootId && tab.filePath === entry.path));

  /** The entries that "Go back" (-1) or "Go forward" (1) can lead to, by their
   *  place in the history, the nearest one first. What the app does not know to be
   *  gone is in the list. */
  function navTargets(step: -1 | 1): number[] {
    const stack = navStack();
    const current = navIndex();
    const here = stack[current];
    const pane = paneManager.activePane();
    const tab = pane.tabs.getActiveTab();
    // With a gap between them, two entries of one file can follow each other: the
    // one that is on the screen already leads nowhere. One of another pane leads
    // somewhere: walking there takes that pane in use (MRK-202).
    const isShown = (entry: NavPlace) => !!here && navKey(entry) === navKey(here)
      && entry.paneId === here.paneId && entry.paneId === pane.paneId
      && tab?.filePath === entry.path && tab.rootId === entry.rootId;
    const targets: number[] = [];
    for (let at = step < 0 && emptyTabActive() ? current : current + step; stack[at]; at += step) {
      const entry = stack[at]!;
      if (closedFolders().has(entry.rootId) || navGone().has(navKey(entry)) || isShown(entry)) continue;
      if (holdsDraft(entry)) continue;
      targets.push(at);
    }
    return targets;
  }
  const canGoBack = () => navTargets(-1).length > 0;
  const canGoForward = () => navTargets(1).length > 0;
  const hasFile = () => !!selectedFile();
  const [hasToc, setHasToc] = createSignal(false);
  // Preview owns the #toc DOM in Preview/split modes. Edit-only mode does
  // not mount Preview, so derive the same converter-produced block from the
  // active tab's HTML instead of leaving the previous tab's Outline in place.
  const editToc = createMemo<HTMLElement | null>(() => {
    if (editorMode() !== "edit") return null;
    const file = selectedFile();
    if (!file || fileKind(file.name) !== "document") return null;
    return extractTocFromHtml(html());
  });
  const isDirty = () => editorContent() !== savedContent();
  // Whether a file has an unsaved open tab in any pane. The active tab in
  // each pane reads its live buffer; the other tabs keep their snapshot.
  const isPathDirty = (path: string, rootId: string): boolean =>
    paneManager.panes().some((pane) => {
      const activeId = pane.tabs.activeTabId();
      return pane.tabs.tabs().some((tab) => {
        if (tab.rootId !== rootId || tab.filePath !== path) return false;
        return tab.id === activeId
          ? pane.editorContent() !== pane.savedContent()
          : tab.editorContent !== tab.savedContent;
      });
    });
  // Reader / Zen mode — collapses every chrome surface (toolbar,
  // sidebar, TOC, status bar) so only the rendered preview shows.
  // Restored from localStorage so a reload preserves the focus
  // session.
  const [readerMode, setReaderModeSignal] = createSignal<boolean>(getReaderMode());
  function setReaderMode(value: boolean | ((v: boolean) => boolean)): void {
    setReaderModeSignal((prev) => {
      const next = typeof value === "function" ? value(prev) : value;
      persistReaderMode(next);
      return next;
    });
  }
  // The name field of a new entry goes away with the file tree.
  createEffect(
    () => readerMode() || !sidebarVisible(),
    (treeHidden) => {
      if (treeHidden) setCreatingAtSignal(null);
    },
  );
  // Backlink index — host (desktop / extension) builds it by reading
  // every workspace file. AppState owns the signal so the right
  // gutter can read incoming-references for the active doc without
  // bothering with rebuild scheduling. Empty Map = "not built yet".
  const [backlinkIndex, setBacklinkIndex] = createSignal<BacklinkIndex>(new Map());
  const activeBacklinks = (): QualifiedPath[] => {
    const f = selectedFile();
    const rootId = documentRootId(paneManager.activePane());
    if (!f || rootId === null) return [];
    return findBacklinks({ path: f.path, rootId }, backlinkIndex());
  };
  /**
   * Whether the currently selected file can be previewed (markdown or
   * asciidoc). Other formats (json, txt, yaml, …) are edit-only.
   */
  /**
   * Which builtin view the selected file opens in. `document` rides the
   * editor/preview pipeline; `image`/`pdf` route to the media viewer
   * (PaneView swaps the whole content area); `other` is edit-only text.
   * Null when no file is selected.
   */
  const viewerKind = () => {
    const f = selectedFile();
    return f ? fileKind(f.name) : null;
  };

  /**
   * Capabilities that drive the edit/split/preview toggle (and the matching
   * command-palette entries — keep the three surfaces in sync). Three tiers:
   *   document (md/adoc)     → edit + preview (split allowed)
   *   html (.html/.htm)      → edit + sandboxed iframe preview (split allowed)
   *   image / pdf / svg      → preview only (the media viewer; not editable)
   *   other text (txt/json…) → edit only (no rendered preview)
   * With no file selected both are false (the toggle is disabled anyway).
   */
  /**
   * The loaded file is a binary the app can neither render nor edit (not an
   * image/PDF, not valid UTF-8 text). The file-loader marks this by writing
   * `UNSUPPORTED_CONTENT` into the pane's `html`; PaneView shows the
   * "unsupported format" notice and both capabilities below go false.
   */
  const isUnsupported = () => html() === UNSUPPORTED_CONTENT;

  const canEdit = () => {
    // Also while the file is read: a mode chosen then counts when the text arrives.
    if (isUnsupported()) return false;
    const k = viewerKind();
    return k === "document" || k === "html" || k === "other";
  };
  const canPreview = () => {
    if (isUnsupported()) return false;
    const k = viewerKind();
    return k === "document" || k === "html" || k === "image" || k === "pdf";
  };

  // ── System theme listener ───────────────────────────────────────────────

  onSettled(() => {
    const mql = window.matchMedia("(prefers-color-scheme: dark)");
    const handler = () => {
      if (config.getStoredTheme() === "system") {
        setDarkMode(document.documentElement.classList.contains("dark"));
      }
    };
    mql.addEventListener("change", handler);
    return () => mql.removeEventListener("change", handler);
  });

  // ── Handlers ────────────────────────────────────────────────────────────

  function handleThemeChange(mode: string) {
    setThemeMode(mode as ThemeMode);
    config.applyTheme(mode as ThemeMode);
    setDarkMode(document.documentElement.classList.contains("dark"));
  }

  function handleFontPrefsChange(partial: Partial<FontPrefs>) {
    const updated = { ...fontPrefs(), ...partial };
    setFontPrefs(updated);
    setStoredFontPrefs(updated);
  }

  function handleWrapTextChange(enabled: boolean) {
    setWrapText(enabled);
    setStoredWrapText(enabled);
  }

  function handleLineNumbersChange(enabled: boolean) {
    setShowLineNumbers(enabled);
    setStoredLineNumbers(enabled);
  }

  function handleShowInvisiblesChange(enabled: boolean) {
    setShowInvisibles(enabled);
    setStoredShowInvisibles(enabled);
  }

  function handleSyncScrollChange(enabled: boolean) {
    setSyncScroll(enabled);
    setStoredSyncScroll(enabled);
  }

  function handleIndentModeChange(mode: IndentMode) {
    setIndentMode(mode);
    setStoredIndentMode(mode);
  }

  function handleIndentSizeChange(size: number) {
    setIndentSize(size);
    setStoredIndentSize(size);
  }

  function handleRespectGitignoreChange(enabled: boolean) {
    setRespectGitignore(enabled);
    setStoredRespectGitignore(enabled);
  }

  function handleCloseBehaviorChange(value: CloseBehavior) {
    setCloseBehavior(value);
    setStoredCloseBehavior(value);
  }

  function handleShowTrayIconChange(value: boolean) {
    setShowTrayIcon(value);
    setStoredShowTrayIcon(value);
  }

  function triggerEditorFind() {
    paneManager.activePane().editorSearch.request();
  }

  function triggerPreviewFind() {
    paneManager.activePane().previewSearch.request();
  }

  // ── AI context (chips) ─────────────────────────────────────────────
  // Explicit context the user attaches to the chat (files via the tree menu /
  // drag-and-drop / @mention, or an editor selection). Hybrid model: the ACTIVE
  // document is shown as a chip but read by the `getActiveDoc` tool (not
  // injected — no double tokens); these items carry resolved content that IS
  // injected into the message sent to the model. Each conversation has its own
  // list, next to its draft (create-ai-drafts.ts).
  const aiDrafts = installAiDraftRegistry();
  /** The items of the conversation on the screen. */
  const aiContextItems = (): AiContextItem[] => aiDrafts.items(aiSessions.activeStore().sessionId);
  const [activeFileContextDismissed, setActiveFileContextDismissed] = createSignal(false);

  const hasOpenText = createMemo(() => /\S/.test(editorContent()));
  // The active-document chip (Markdown/AsciiDoc, plus Excalidraw — the chip is
  // label-only and the desktop read tool serves a scene outline for diagrams;
  // images/PDFs stay out since there's nothing textual to read). Re-appears
  // when the user switches files.
  const activeFileContext = createMemo<{ label: string; path: string; rootId?: string } | null>(() => {
    if (activeFileContextDismissed()) return null;
    const f = selectedFile();
    const k = f ? fileKind(f.name) : null;
    if (!f || (k !== "document" && k !== "excalidraw")) return null;
    // As in `getSentContextItems`: an empty document does not go with a message.
    if (k === "document" && !hasOpenText()) return null;
    const rootId = documentRootId(paneManager.activePane());
    return { label: f.name, path: f.path, ...(rootId !== null ? { rootId } : {}) };
  });
  // Re-show the active-file chip on a file switch. A new name or place of the
  // same document is no switch: taken out, it stays out.
  let documentOfChip: AiOpenDocument | null = null;
  createEffect(
    () => selectedFile()?.path,
    (path) =>
      untrack(() => {
        const before = documentOfChip;
        const rootId = documentRootId(paneManager.activePane());
        documentOfChip =
          path === undefined
            ? null
            : { label: "", path, ...(rootId !== null ? { rootId } : {}), moves: documentMoves.length };
        const isSame = before && documentOfChip && wholePath(placesNow(before).now) === wholePath(documentOfChip);
        if (!isSame) setActiveFileContextDismissed(false);
      }),
  );

  // The renames, moves and first saves of documents, in order: a message
  // follows the document it was sent with. A document is told by its whole
  // path, as the same file can be open through two folders. A `to` that is a
  // whole path too is of a file or a folder on the disk, open or not, and what
  // is in the folder goes with it.
  type DocumentPlace = { path: string; rootId?: string; saved?: true };
  const documentMoves: { from: string; to: DocumentPlace | string }[] = [];
  // Plain data behind a version signal: a send right after a rename must see it.
  const [documentMovesVersion, setDocumentMovesVersion] = createSignal(0);
  function addDocumentMove(from: string, to: DocumentPlace | string): void {
    documentMoves.push({ from, to });
    setDocumentMovesVersion((n) => n + 1);
  }
  const wholePath = ({ path, rootId }: FilePlace): string => (rootId ? `${rootId}/${path}` : path!);
  function noteDocumentMove(from: EditSite, to: EditSite): void {
    const place = (site: EditSite): DocumentPlace => ({
      path: site.filePath,
      ...(site.rootId !== null ? { rootId: site.rootId } : {}),
    });
    if (wholePath(place(from)) !== wholePath(place(to))) {
      addDocumentMove(wholePath(place(from)), place(to));
    }
  }
  /** The file or folder at `from` is now at `to`, both absolute paths. */
  function noteFileMoved(from: string, to: string): void {
    if (from === to) return;
    addDocumentMove(from, to);
    untrack(() => followClosedDocuments(from, to));
    const follow = createAiFollow((place) => placeAfter(place, { from, to }));
    const pending = pendingAiInlineReference;
    const item = pending && aiContextItems().find(({ id }) => id === pending.itemId);
    if (item) pendingAiInlineReference = { ...pending, itemId: follow(item).id };
    aiSessions.followMove(follow);
    aiDrafts.followMove(follow);
    for (const [read, owner] of readsWithoutChat) if (owner === null) read.follow(follow);
  }
  /** Where `place` is after a move, or undefined when the move is of another. */
  function placeAfter(place: DocumentPlace, { from, to }: (typeof documentMoves)[number]): DocumentPlace | undefined {
    const before = wholePath(place);
    if (typeof to !== "string") return before === from ? to : undefined;
    if (before !== from && !before.startsWith(`${from}/`)) return undefined;
    const whole = to + before.slice(from.length);
    // In its folder still, else in the innermost open one that has it.
    const folders = [...roots().keys()].sort((a, b) => b.length - a.length);
    const rootId =
      [...(place.rootId !== undefined ? [place.rootId] : []), ...folders].find((id) => whole.startsWith(`${id}/`)) ??
      whole.slice(0, whole.lastIndexOf("/"));
    return { ...place, rootId, path: whole.slice(rootId.length + 1) };
  }
  /** A draft was written to `file`, an absolute path. */
  function noteDraftSaved(draft: { filePath: string; rootId: string }, file: string): void {
    const whole = file.replace(/\\/g, "/");
    const slash = whole.lastIndexOf("/");
    addDocumentMove(wholePath({ path: draft.filePath, rootId: draft.rootId }), {
      rootId: whole.slice(0, slash),
      path: whole.slice(slash + 1),
      saved: true,
    });
  }
  /** Where the document of a message is now, and the draft it was saved from.
   *  That one stays open when the app does not show the file; a message sent
   *  from it after the save is about the draft (`isDraft`), as long as it is
   *  open. The name of a draft is not used again while the app runs. */
  function placesNow({ path, rootId, moves }: AiOpenDocument): { now: DocumentPlace; draft?: DocumentPlace; isDraft?: true } {
    let now: DocumentPlace = { path, ...(rootId !== undefined ? { rootId } : {}) };
    let draft: DocumentPlace | undefined;
    let isDraft = false;
    documentMovesVersion();
    documentMoves.forEach((move, i) => {
      const isSave = typeof move.to !== "string" && move.to.saved === true;
      if (i < moves && !draft && !isSave) return;
      // A draft that is open still can be saved once more.
      for (const from of [now, draft]) {
        const to = from && placeAfter(from, move);
        if (!to) continue;
        if (isSave) {
          draft = from;
          isDraft = i < moves;
        }
        now = to;
        return;
      }
    });
    return { now, ...(draft ? { draft } : {}), ...(isDraft ? { isDraft } : {}) };
  }

  /** The document that a message sent now goes with. A drawing has no text to
   *  send, so its chip is only shown. An empty document is told too: it can have a
   *  text when a message that waits leaves. */
  function openChatDocument(): AiOpenDocument | null {
    if (activeFileContextDismissed()) return null;
    const f = selectedFile();
    if (!f || fileKind(f.name) !== "document") return null;
    const rootId = documentRootId(paneManager.activePane());
    return { label: f.name, path: f.path, ...(rootId !== null ? { rootId } : {}), moves: documentMoves.length };
  }
  /** A draft of an earlier run of the app is gone, and another one can have its
   *  name now. */
  const isLostDraft = ({ path, stored }: AiOpenDocument): boolean => stored === true && path.startsWith("scratch://");
  const documentLabel = (document: AiOpenDocument, path: string): string =>
    path === document.path ? document.label : path.slice(path.lastIndexOf("/") + 1);
  /** Where the document of a message is now, to show it. */
  function chatDocumentPlace(document: AiOpenDocument): { label: string; path: string; rootId?: string } {
    const { now, draft, isDraft } = placesNow(document);
    const { path, rootId } = isDraft && draft ? draft : now;
    return { label: documentLabel(document, path), path, ...(rootId !== undefined ? { rootId } : {}) };
  }
  const documentItem = (document: AiOpenDocument, { path, rootId }: DocumentPlace, content: string): AiContextItem => ({
    id: activeItemId(path),
    kind: "file",
    label: documentLabel(document, path),
    path,
    ...(rootId !== undefined ? { rootId } : {}),
    content,
  });
  /** The document of a message with its text on the screen, in any pane or
   *  tab. Null when no tab has its text: it was closed, or not read yet. */
  function chatDocumentOnScreen(document: AiOpenDocument): AiContextItem | null {
    if (isLostDraft(document)) return null;
    const { now, draft, isDraft } = placesNow(document);
    for (const place of isDraft ? [draft, now] : [now, draft]) {
      const found = place && textOnScreen(wholePath(place));
      if (found) return documentItem(document, found, found.content);
    }
    return null;
  }
  function textOnScreen(whole: string): (DocumentPlace & { content: string }) | null {
    const active = paneManager.activePane();
    const panes = [active, ...paneManager.panes().filter((pane) => pane !== active)];
    for (const pane of panes) {
      const path = pane.selectedFile()?.path;
      const rootId = documentRootId(pane) ?? undefined;
      if (path === undefined || wholePath({ path, rootId }) !== whole) continue;
      if (pane.tabs.getActiveTab()?.needsLoad) continue;
      // While its first reading goes on, the pane has the text of nothing, or
      // of the document before it.
      if (pane.loading() && pane.editorContent() === pane.savedContent()) continue;
      return { path, ...(rootId !== undefined ? { rootId } : {}), content: pane.editorContent() };
    }
    for (const pane of panes) {
      const tab = pane.tabs
        .tabs()
        .find((one) => one.id !== pane.tabs.activeTabId() && wholePath({ path: one.filePath, rootId: one.rootId }) === whole);
      if (tab && !tab.needsLoad) return { path: tab.filePath, rootId: tab.rootId, content: tab.editorContent };
    }
    return null;
  }
  async function readChatDocument(document: AiOpenDocument): Promise<AiContextItem> {
    if (!config.readChatDocument) throw new Error("the host reads no document");
    if (isLostDraft(document)) throw new Error("the draft is gone");
    const { now } = placesNow(document);
    return documentItem(document, now, await config.readChatDocument(now));
  }

  /** What is sent with `items`: the open document as it is now, and them. The
   *  single projection shared by sending and the panel's document count. */
  function withActiveDocument(items: readonly AiContextItem[]): AiContextItem[] {
    const active = activeFileContext();
    const f = selectedFile();
    const rootId = documentRootId(paneManager.activePane());
    const activeForSend =
      active && f
        ? {
            ...active,
            content: editorContent(),
            fileKind: fileKind(f.name),
            ...(rootId !== null ? { rootId } : {}),
          }
        : null;
    return getSentContextItems(activeForSend, items);
  }

  /** Attach an item to a conversation: `chat`, for who began to read it while
   *  that one was on the screen, else the one on the screen now. With none, one
   *  opens for it. */
  function addAiContext(item: AiContextItem, chat?: string | null): void {
    let id = chat ?? aiSessions.activeId();
    if (id === null) {
      id = aiSessions.createSession();
      // Who fronts the chat next (focusAiComposer) must find this one.
      flush();
    }
    // A deleted conversation has no draft id: what was read for it is dropped.
    const draftId = aiSessions.draftIdOf(id);
    if (draftId !== undefined) aiDrafts.addItem(draftId, item);
  }
  /** The host begins to read `file` for the chat: the mark that it ends with
   *  the item, or with a failure. For the entry of a mention it is the read
   *  that the mention asked for; else a new one, of the chat on the screen. */
  function beginAiRead(wanted: AiReadFile, entry?: object): AiRead {
    const asked = entry && aiDrafts.readOf(entry);
    if (asked) return asked;
    // A selection is of the document on the screen.
    const file = wanted.kind === "selection" ? { ...placeOnScreen(), ...wanted } : wanted;
    const id = aiSessions.activeId();
    const draftId = id === null ? undefined : aiSessions.draftIdOf(id);
    if (draftId !== undefined) return aiDrafts.hostRead(draftId, file);
    // With no chat, it is of the first one that opens, and its messages wait
    // for it. None opens now: a read can end with nothing to attach.
    const read = createAiRead(file, (item) => {
      const owner = readsWithoutChat.get(read);
      if (owner) aiDrafts.attachItems(owner, [item]);
      else addAiContext(item);
      readsWithoutChat.delete(read);
    });
    readsWithoutChat.set(read, null);
    return read;
  }
  /** The reads that began with no chat, and the draft id of the one that opened
   *  since. */
  const readsWithoutChat = new Map<AiRead, string | null>();
  function adoptReads(chat: string): void {
    const draftId = aiSessions.draftIdOf(chat);
    for (const [read, owner] of readsWithoutChat) {
      if (owner === null && read.state() !== "reading") {
        // It ended, or it failed by its time: this chat is not opened for it.
        read.to = "nowhere";
        readsWithoutChat.delete(read);
      } else if (read.ended()) readsWithoutChat.delete(read);
      else if (owner === null && draftId !== undefined) {
        readsWithoutChat.set(read, draftId);
        aiDrafts.adoptRead(draftId, read);
      }
    }
  }
  function removeAiContext(id: string): void {
    aiDrafts.removeItem(aiSessions.activeStore().sessionId, id);
  }
  /** Reorder the context for a send: items whose ID is in `ids` (the
   *  composer's inline tokens — @-mentions and selection references — in
   *  textual order) move to the END in that order; everything else keeps its
   *  relative order, first. The context preamble (buildContextPreamble via
   *  getContext below) injects items in ARRAY order, so this is the order the
   *  model receives the references in. */
  function reorderAiContext(ids: string[]): void {
    aiDrafts.reorderItems(aiSessions.activeStore().sessionId, ids);
  }

  // Inline composer references: a selection chip becomes an inline "@token"
  // in the chat composer with the same per-message lifecycle as @-mentions.
  // Handed to the mounted composer explicitly (see AiInlineReferenceHost):
  // a signal the panel watched and then cleared in the same effect re-ran the
  // effect through its own write (EFFECT_WRITES_OWN_SOURCE).
  let aiInlineReferenceSeq = 0;
  /** Requested while no composer was mounted (chat tab closed) — drained by
   *  the next composer that mounts. */
  let pendingAiInlineReference: AiInlineReference | null = null;
  const aiInlineReferenceConsumers = new Set<(reference: AiInlineReference) => boolean>();
  const aiInlineReferenceHost: AiInlineReferenceHost = {
    register(consumer) {
      aiInlineReferenceConsumers.add(consumer);
      return () => {
        aiInlineReferenceConsumers.delete(consumer);
      };
    },
    takePending() {
      const pending = pendingAiInlineReference;
      pendingAiInlineReference = null;
      return pending;
    },
  };
  /** Ask the composer to insert an inline "@token" referencing `itemId`.
   *  `seq` is monotonic so two requests for the same item still read as two.
   *  A consumer that cannot take it (a detached instance) answers false, so
   *  the request stays pending for the connected composer. */
  function requestAiInlineReference(itemId: string, token: string): void {
    aiInlineReferenceSeq += 1;
    const reference: AiInlineReference = { itemId, seq: aiInlineReferenceSeq, token };
    for (const consumer of aiInlineReferenceConsumers) {
      if (consumer(reference)) return;
    }
    pendingAiInlineReference = reference;
  }
  function dismissActiveFileContext(): void {
    setActiveFileContextDismissed(true);
  }
  /** MRK-66: re-show the dismissed active-file chip. The file tree's
   *  selection path calls this when the clicked entry IS the selected file
   *  — the owner's decision (2026-12-16) makes a plain tree click on the
   *  already-open file the ONLY gesture that brings the chip back; symbol
   *  jumps, Find in Files, backlinks, wikilinks and history navigation do
   *  not. It runs BEFORE the load, which short-circuits on the same file
   *  (file-loader.ts), so the click leaves no other AppState trace. */
  function reshowActiveFileContext(): void {
    setActiveFileContextDismissed(false);
  }

  // Selection popover (Add to chat / Quick Edit) — the editor (CodeMirror
  // offsets) and the rendered preview (a DOM selection over `.doc-body`,
  // tagged `source: "preview"`) both emit the current selection + its screen
  // coords; the AppShell renders a small floating menu fed by whichever
  // source selected last. The pane showing the popover captures the document
  // the selection is of (MRK-410): the name, the lines, the folder and the
  // text around it are that document's, not the active pane's at click time.
  const [selectionPopover, setSelectionPopover] = createSignal<
    | { from: number; to: number; text: string; left: number; bottom: number; doc?: SelectionDoc }
    | { bottom: number; left: number; source: "preview"; text: string; doc?: SelectionDoc }
    | null
  >(null);

  /** The document that `pane` shows, for a text selected in it (MRK-410). */
  function selectionDocOf(pane: PaneStore): SelectionDoc {
    const file = pane.selectedFile();
    return {
      tabId: pane.tabs.getActiveTab()?.id ?? null,
      name: file?.name ?? null,
      path: file?.path ?? null,
      rootId: documentRootId(pane),
      content: pane.editorContent(),
    };
  }

  /** The document of a popover selection is still open, in some pane. */
  function selectionDocAlive(doc: SelectionDoc | undefined): boolean {
    if (!doc) return true; // no capture: the piece is of the screen (legacy host)
    if (doc.tabId === null) return false;
    return paneManager.panes().some((pane) => pane.tabs.getTab(doc.tabId!) !== undefined);
  }

  /** The place of the piece: the folder the selection's document was in, or
   *  the screen's when the selection came without a capture. A document that
   *  is gone places nothing, and its piece carries no name of another. */
  function selectionPlace(doc: SelectionDoc | undefined, alive: boolean): FilePlace {
    if (doc === undefined) return placeOnScreen();
    if (!alive || doc.path === null) return {};
    return { path: doc.path, ...(doc.rootId !== null ? { rootId: doc.rootId } : {}) };
  }

  /** Where the document on the screen is, for a text selected in it: with its
   *  folder the text follows a rename. */
  function placeOnScreen(): FilePlace {
    const path = selectedFile()?.path;
    const rootId = documentRootId(paneManager.activePane());
    return path === undefined ? {} : { path, ...(rootId !== null ? { rootId } : {}) };
  }

  /** Add an editor selection to the chat as a context chip (labelled
   *  file:lines) and request its inline composer token. `doc`: the document
   *  the selection was of, as the popover captured it (MRK-410); without a
   *  capture the selection is of the document on the screen. */
  function addSelectionToContext(
    sel: { from: number; to: number; text: string },
    doc?: SelectionDoc,
  ): void {
    if (!sel.text.trim()) return;
    const alive = selectionDocAlive(doc);
    const file = selectedFile();
    const fileName = doc ? (alive ? doc.name ?? "selection" : "selection") : file?.name ?? "selection";
    const content = doc?.content ?? editorContent();
    const lineOf = (off: number) => content.slice(0, Math.max(0, off)).split("\n").length;
    const path = doc ? (alive ? doc.path : null) : file?.path ?? null;
    const place = selectionPlace(doc, alive);
    // The folder too: two open folders can have the same path.
    const id = `selection:${place.rootId ?? ""}:${path ?? ""}:${sel.from}-${sel.to}`;
    const label = `${fileName}:${lineOf(sel.from)}-${lineOf(sel.to)}`;
    addAiContext({
      id,
      kind: "selection",
      label,
      ...place,
      content: config.scrubSelection?.(sel.text, content, sel.from) ?? sel.text,
    });
    requestAiInlineReference(id, label);
  }

  /** Add a rendered-preview (DOM) selection to the chat as a context chip and
   *  request its inline composer token. No editor offsets exist for the
   *  rendered article, so the label is a short token-friendly
   *  "<file>:sel"(-N) — the selected text itself lives in `content`. `doc`:
   *  the document the selection was of, as the popover captured it (MRK-410). */
  function addPreviewSelectionToContext(selected: string, doc?: SelectionDoc): void {
    const alive = selectionDocAlive(doc);
    const text = config.scrubSelection?.(selected, doc?.content ?? editorContent()) ?? selected;
    const flat = text.trim().replace(/\s+/g, " ");
    if (!flat) return;
    const place = selectionPlace(doc, alive);
    // The same words of another document are another piece.
    const id = `selection:preview:${place.rootId ?? ""}:${place.path ?? ""}:${flat.slice(0, 60)}:${text.length}`;
    // Re-adding the SAME selection keeps its existing label, so the requested
    // token matches the chip instead of deduping against itself.
    const existing = aiContextItems().find((item) => item.id === id);
    const name = doc ? (alive ? doc.name ?? "preview" : "preview") : selectedFile()?.name ?? "preview";
    const label = existing?.label ?? dedupeTokenLabel(`${name}:sel`, aiContextItems());
    addAiContext({
      id,
      kind: "selection",
      label,
      ...place,
      content: text,
    });
    requestAiInlineReference(id, label);
  }

  /** Attach a resolved file (or folder listing) to the chat as a context chip
   *  — the single canonical channel shared by the composer's @-mention and the
   *  file-tree "Add to chat". Deduped by id via addAiContext; the chip's ×
   *  (removeAiContext) drops the reference. `read` is the mark of
   *  `beginAiRead`; without one, `chat` is as in addAiContext. */
  function addFileMention(file: AiMentionContext, chat?: string | null, read?: AiRead): void {
    const kind = file.kind ?? "file";
    const item: AiContextItem = {
      id: `${kind === "folder" ? "folder" : "mention"}:${file.rootId ?? ""}:${file.path ?? ""}`,
      kind,
      label: file.label,
      content: file.content,
      // `!== undefined`, not truthiness: a workspace-root mention has path ""
      // and the chip must still carry it (the panel matches mention items by
      // path+rootId identity, since labels collide across roots).
      ...(file.path !== undefined ? { path: file.path } : {}),
      ...(file.rootId !== undefined ? { rootId: file.rootId } : {}),
      ...(file.rootPath !== undefined ? { rootPath: file.rootPath } : {}),
      ...(file.absolutePath !== undefined ? { absolutePath: file.absolutePath } : {}),
    };
    if (read) read.land(item);
    else addAiContext(item, chat);
  }

  // Chat mode: "build" (full tools, auto-run), "ask" (full tools, prompt for
  // every tool call), or "plan" (no tools — produce a plan saved to
  // .markdraw/plans).
  // Each conversation has its own; the last one chosen is for a new one.
  const [lastAiMode, setLastAiMode] = createSignal<AIChatMode>(getStoredAiMode());
  function aiMode(): AIChatMode {
    const id = aiSessions.activeId();
    return id === null ? lastAiMode() : aiSessions.modeOf(id);
  }
  function setAiMode(mode: AIChatMode): void {
    setLastAiMode(mode);
    setStoredAiMode(mode);
    const id = aiSessions.activeId();
    if (id !== null) aiSessions.setMode(id, mode);
  }
  const PLAN_SYSTEM_PROMPT =
    "You are in PLAN mode. Do NOT call tools or modify any files. Using the " +
    "attached context, produce a clear, structured implementation plan in " +
    "Markdown (goal, steps, files to touch, risks). The plan will be saved for " +
    "the user to execute later in Build mode. Output only the plan.";

  /** Build-mode base system prompt — none today (the tool set speaks for
   *  itself); typed so the custom-instructions merge below composes correctly
   *  the day a base is introduced. */
  function buildBaseSystemPrompt(): string | undefined {
    return undefined;
  }

  // ── AI live plan (omp#3) ────────────────────────────────────────────
  // The checklist the model maintains via app__update_plan and the user
  // steers by checking items off. Per-app-session ONLY — deliberately NOT
  // persisted: a plan is a working agreement for the current run of the app,
  // not durable state, so a restart starts clean (no stale checklist).
  const [aiPlan, setAiPlanSig] = createSignal<AiPlanState | null>(null);

  /** Replace the whole plan (host/tool writes). `null` clears it. */
  function setAiPlanItems(items: AiPlanItem[] | null): void {
    setAiPlanSig(
      items === null
        ? null
        : { items: items.map((item) => ({ done: item.done, text: item.text })) },
    );
  }
  /** Flip one item's done flag (user click). Out-of-range indices are ignored. */
  function toggleAiPlanItem(index: number): void {
    setAiPlanSig((prev) => {
      if (!prev || index < 0 || index >= prev.items.length) return prev;
      return {
        items: prev.items.map((item, i) =>
          i === index ? { done: !item.done, text: item.text } : item,
        ),
      };
    });
  }
  /** Drop the plan entirely (the card's × / end of the work). */
  function clearAiPlan(): void {
    setAiPlanSig(null);
  }

  // ── AI assistant ───────────────────────────────────────────────────
  // Multi-chat sidebar: a manager owning N chat-session stores (one per OPEN
  // tab) plus persistent history. The right-panel active tab is an ENCODED
  // string so a chat tab can carry its id: "toc" | "backlinks" | "chat:<id>".
  // Inline actions (DJA-13) and diagram-from-text (DJA-14) keep their own
  // ephemeral store. The provider is injected by the host.
  const aiApprovals = createAiChatApprovals({
    isOpen: (id) => aiSessions.storeFor(id) !== undefined,
    openFolders: () => roots().keys(),
    ...(config.displayToolArgs ? { displayArgs: config.displayToolArgs } : {}),
  });
  const aiSessions = createAiChatSessions({
    getProvider: () => config.createAIProvider?.() ?? null,
    lastMode: () => lastAiMode(),
    onSessionClosed: aiApprovals.conversationClosed,
    // `mode` below is the one of the turn, never `aiMode()`: the person can
    // change it, or look at another chat, while the reply goes on.
    // Plan mode runs tool-less and under a planning system prompt; Build mode
    // exposes the full host tool set over an (empty today) base prompt.
    // Custom instructions (omp#1) merge on top, branching explicitly on
    // instructions.mode so the semantics survive a future base prompt.
    system: (mode) => {
      const instructions = config.getCustomInstructions?.();
      if (mode === "plan") {
        // The plan prompt is functional — it encodes the tool-less planning
        // contract — so it is NEVER replaced: instructions append after a
        // blank line regardless of instructions.mode.
        if (!instructions) return PLAN_SYSTEM_PROMPT;
        return `${PLAN_SYSTEM_PROMPT}\n\n${instructions.text}`;
      }
      const base = buildBaseSystemPrompt();
      if (!instructions) return base;
      if (instructions.mode === "replace") return instructions.text;
      return base === undefined ? instructions.text : `${base}\n\n${instructions.text}`;
    },
    getTools: async (mode) => {
      if (mode === "plan") return [];
      const tools = config.getAITools ? await config.getAITools() : [];
      if (mode === "build") return tools;
      return tools.map((tool) => ({ ...tool, approval: "prompt" as const }));
    },
    getOpenDocument: openChatDocument,
    documentOnScreen: chatDocumentOnScreen,
    readDocument: readChatDocument,
    documentPlace: chatDocumentPlace,
    documentMoves: () => documentMoves.length,
    ...(config.locateChatFile ? { locateFile: config.locateChatFile } : {}),
    ...(config.openChatFile ? { openFile: config.openChatFile } : {}),
    onAssistantTurn: (content, mode) => {
      if (mode === "plan") config.onPlanComplete?.(content);
    },
    getContext: (request) => {
      // The items and the document are the ones of the message, never the ones
      // on the screen: a message that waited, or of another conversation, has
      // its own. An empty Markdown buffer or an Excalidraw scene adds no
      // document. With none told, it is the count of the next message
      // (`requestSize`), which takes the document that is open now.
      const { document } = request;
      const items =
        document === undefined
          ? withActiveDocument(request.items)
          : getSentContextItems(document && { ...document, path: document.path!, fileKind: "document" }, request.items);
      const attachedContext = buildContextPreamble(items);
      const skillContext = config.getSkillContext?.({
        history: request.history,
        mode: request.mode ?? aiMode(),
        userMessage: request.userMessage,
      });
      const preamble = [skillContext, attachedContext].filter(Boolean).join("\n\n") || undefined;
      const contextItems = items.map((item) => ({
        id: item.id,
        kind: item.kind,
        label: item.label,
        ...(item.path !== undefined ? { path: item.path } : {}),
        ...(item.rootId !== undefined ? { rootId: item.rootId } : {}),
        ...(item.rootPath !== undefined ? { rootPath: item.rootPath } : {}),
        ...(item.absolutePath !== undefined ? { absolutePath: item.absolutePath } : {}),
      }));
      if (!preamble && contextItems.length === 0) return undefined;
      return {
        ...(preamble ? { preamble } : {}),
        ...(contextItems.length ? { items: contextItems } : {}),
      };
    },
    // Engine-level approval: Build runs every call, Ask asks for every call.
    // Plan has no tools, so nothing should ask in it: refused.
    onApprovalRequest: async (req, { conversationId, mode }) =>
      mode === "build" || (mode === "ask" && aiApprovals.request(conversationId, req)),
  });
  createEffect(
    () => aiSessions.activeId(),
    (chat) => {
      if (chat !== null) adoptReads(chat);
    },
  );
  /** What the next message of the conversation on the screen would take. A memo
   *  makes the panel's prop reactive without a second copy of the rules. */
  const sentContextItems = createMemo<AiContextItem[]>(() => withActiveDocument(aiContextItems()));

  // Restore persisted chats (open tabs + active) on boot, while this owner is
  // live so each rebuilt session store nests under it. Detaching only these
  // init writes keeps them from being mistaken for writes from a component/
  // computation. Solid 2 commits signal writes on the next flush, so reading aiSessions
  // right here would still see its pre-hydrate (empty) state. hydrate reports the
  // live tabs and active id it built, so the boot tab uses those directly instead
  // of re-deriving the sessions manager's open/archived rule here.
  const persistedChats = getChatSessionsIndex() ?? { sessions: [], activeId: null as string | null };
  const { sessions: restoredChats, activeId: restoredActive } = runWithOwner(null, () =>
    aiSessions.hydrate(persistedChats),
  );

  // Inline overlay (DJA-13): floating ⌘I widget on the editor selection.
  const aiInline = createAiInlineStore({
    getProvider: () => config.createAIProvider?.() ?? null,
  });

  // ── Right-panel tabs (specials + chats) ────────────────────────────────────
  // The strip mixes "special" panes (Outline / References — always mounted,
  // opened on demand from the "…" menu) with chat tabs. `aiActiveTab` is the
  // single source of truth for the encoded active tab ("toc" | "backlinks" |
  // "chat:<id>" | ""); specials track open/pinned/openedAt here, chats carry
  // `isPinned` on their session meta. Order: pinned first, then by openedAt /
  // createdAt so the default boot chat stays leftmost.
  type SpecialKind = "toc" | "backlinks";
  const SPECIAL_KINDS: readonly SpecialKind[] = ["toc", "backlinks"];

  const persistedRp = getRightPanelTabsState();
  const [rpSpecials, setRpSpecials] = createSignal<Record<SpecialKind, SpecialTabState>>(
    persistedRp
      ? { toc: persistedRp.toc, backlinks: persistedRp.backlinks }
      : {
          toc: { open: false, pinned: false, openedAt: 0 },
          backlinks: { open: false, pinned: false, openedAt: 0 },
        },
  );

  // Manual drag-and-drop order of ENCODED tab ids. Mirrors the persisted
  // state like the specials do; tabs absent from this list (newly opened)
  // fall back to the orderKey sort, AFTER the manually-ordered ones.
  const [rpOrder, setRpOrder] = createSignal<string[]>(persistedRp?.order ?? []);

  const initialActiveTab = (() => {
    const want = persistedRp?.activeTab ?? "";
    if (want.startsWith("chat:")) {
      if (restoredChats.some((s) => s.id === want.slice(5))) return want;
    } else if (want === "toc" || want === "backlinks") {
      if (rpSpecials()[want].open) return want;
    }
    return restoredActive ? `chat:${restoredActive}` : "";
  })();
  const [aiActiveTab, setActiveTabSig] = createSignal<string>(initialActiveTab);
  const [aiComposerFocusTrigger, setAiComposerFocusTrigger] = createSignal(0);

  // AI-first default: the right panel always boots onto a usable chat. With no
  // open chats and no open specials, create one so the assistant is the first tab.
  // This is boot-time initialization, intentionally outside the component scope.
  runWithOwner(null, () => {
    if (restoredChats.length === 0 && !rpSpecials().toc.open && !rpSpecials().backlinks.open) {
      setActiveTabSig(`chat:${aiSessions.createSession()}`);
    } else if (initialActiveTab === "") {
      const firstChat = restoredChats[0];
      setActiveTabSig(firstChat ? `chat:${firstChat.id}` : rpSpecials().toc.open ? "toc" : "backlinks");
    }
  });

  // Persist the special-tab state + the encoded active tab (chats persist via
  // the sessions manager). Direct write — low frequency, localStorage is cheap.
  createEffect(
    () => ({
      specials: rpSpecials(),
      activeTab: aiActiveTab(),
      order: rpOrder(),
    }),
    ({ specials, activeTab, order }) => {
      setRightPanelTabsState({
        toc: specials.toc,
        backlinks: specials.backlinks,
        activeTab,
        order,
      });
    },
  );

  function patchSpecial(kind: SpecialKind, patch: Partial<SpecialTabState>): void {
    setRpSpecials((s) => ({ ...s, [kind]: { ...s[kind], ...patch } }));
  }

  const encodeTab = (t: { kind: string; id: string }): string =>
    t.kind === "chat" ? `chat:${t.id}` : t.id;

  /** The ordered strip model: open specials + open chats, pinned-first.
   *  Within each group (pinned / unpinned), tabs present in the manual
   *  drag-and-drop order sort by it; the rest (newly opened) keep the
   *  orderKey sort and land AFTER the manually-ordered ones. Stale ids in
   *  the manual list are ignored (no eager cleanup). */
  const rightPanelTabs = createMemo<RightPanelTabModel[]>(() => {
    const specials = rpSpecials();
    const out: RightPanelTabModel[] = [];
    for (const kind of SPECIAL_KINDS) {
      const st = specials[kind];
      if (st.open) out.push({ id: kind, kind, title: "", streaming: false, awaitingDecision: false, pinned: st.pinned, orderKey: st.openedAt });
    }
    for (const s of aiSessions.sessions()) {
      out.push({
        id: s.id,
        kind: "chat",
        title: s.title,
        streaming: aiSessions.storeFor(s.id)?.streaming() ?? false,
        awaitingDecision: aiApprovals.pendingFor(s.id) !== null,
        pinned: s.isPinned ?? false,
        orderKey: s.createdAt,
      });
    }
    const rank = new Map(rpOrder().map((id, index) => [id, index]));
    const sortGroup = (group: RightPanelTabModel[]): RightPanelTabModel[] => {
      const ranked = group
        .filter((t) => rank.has(encodeTab(t)))
        .sort((a, b) => (rank.get(encodeTab(a)) ?? 0) - (rank.get(encodeTab(b)) ?? 0));
      const rest = group
        .filter((t) => !rank.has(encodeTab(t)))
        .sort((a, b) => a.orderKey - b.orderKey);
      return [...ranked, ...rest];
    };
    return [...sortGroup(out.filter((t) => t.pinned)), ...sortGroup(out.filter((t) => !t.pinned))];
  });

  /** Activate a chat session and front its tab together. */
  function activateChatTab(id: string): void {
    aiSessions.activateSession(id);
    setActiveTabSig(`chat:${id}`);
  }

  /** Open a special pane as a strip tab (if needed) and activate it. */
  function openSpecial(kind: SpecialKind): void {
    if (!rpSpecials()[kind].open) patchSpecial(kind, { open: true, openedAt: Date.now() });
    setActiveTabSig(kind);
  }

  /** Route a right-panel tab selection. Chats activate their session; specials
   *  are opened/fronted; "" clears the active tab. */
  function setAiActiveTab(tab: string): void {
    if (tab.startsWith("chat:")) activateChatTab(tab.slice(5));
    else if (tab === "toc" || tab === "backlinks") openSpecial(tab);
    else setActiveTabSig(tab);
  }

  /** Create a chat, front it, and focus the composer (the `+` button). */
  function newChat(): string {
    const id = aiSessions.createSession();
    setActiveTabSig(`chat:${id}`);
    setAiComposerFocusTrigger((value) => value + 1);
    return id;
  }

  /** Reopen a chat from the history dropdown (un-archives if needed) and front it. */
  function openChatFromHistory(id: string): void {
    aiSessions.openFromHistory(id);
    setActiveTabSig(`chat:${id}`);
  }

  /** Front a chat and pulse the composer-focus trigger (⌘L). Creates a chat if
   *  none is open so ⌘L always lands in a usable composer. */
  function focusAiComposer(): void {
    const cur = aiActiveTab();
    let id = cur.startsWith("chat:") ? cur.slice(5) : aiSessions.activeId();
    if (!id) id = aiSessions.createSession();
    activateChatTab(id);
    setAiComposerFocusTrigger((value) => value + 1);
  }

  function tabPresent(tab: string): boolean {
    if (tab.startsWith("chat:")) return aiSessions.sessions().some((s) => s.id === tab.slice(5));
    if (tab === "toc" || tab === "backlinks") return rpSpecials()[tab].open;
    return false;
  }

  // Keep the encoded active tab valid after a close/archive/delete: prefer the
  // manager's neighbor chat, else any open chat, else an open special, else
  // none. Done imperatively so the tab updates synchronously with the action.
  function reconcileActiveTab(): void {
    // The caller just changed sessions/specials; Solid 2 commits those writes
    // on the next flush, so settle before deciding which tab is still present.
    flush();
    if (tabPresent(aiActiveTab())) return;
    const next = aiSessions.activeId();
    if (next && aiSessions.sessions().some((s) => s.id === next)) {
      setActiveTabSig(`chat:${next}`);
      return;
    }
    const firstChat = aiSessions.sessions()[0];
    if (firstChat) setActiveTabSig(`chat:${firstChat.id}`);
    else if (rpSpecials().toc.open) setActiveTabSig("toc");
    else if (rpSpecials().backlinks.open) setActiveTabSig("backlinks");
    else {
      // MRK-60/Q8: keep the boot invariant after a close — never leave the
      // panel without a usable chat. Closing or archiving the last chat tab
      // fronts a fresh one instead of an empty shell.
      setActiveTabSig(`chat:${aiSessions.createSession()}`);
    }
  }

  /** Close a chat tab (keeps it in history) and reconcile the active tab. */
  function closeChat(id: string): void {
    aiSessions.closeSession(id);
    reconcileActiveTab();
  }
  /** Archive a chat (Archived group in history) and reconcile the active tab. */
  function archiveChat(id: string): void {
    aiSessions.archiveSession(id);
    reconcileActiveTab();
  }
  /** Whether deleting a chat loses something: a message, or a draft that waits.
   *  The text in the field on the screen is not here: only the panel has it. */
  function chatHasContent(id: string): boolean {
    if (aiSessions.hasMessages(id)) return true;
    const draftId = aiSessions.draftIdOf(id);
    return draftId !== undefined && aiDrafts.has(draftId);
  }
  /** Permanently delete a chat and reconcile the active tab. */
  function deleteChat(id: string): void {
    aiSessions.deleteSession(id);
    reconcileActiveTab();
  }
  /** Rename a chat (overrides the auto-derived title). */
  function renameChat(id: string, title: string): void {
    aiSessions.renameSession(id, title);
  }
  /** Duplicate a chat (deep-independent fork) and front the copy. */
  function forkChat(id: string): void {
    const forkId = aiSessions.forkSession(id);
    if (forkId) setActiveTabSig(`chat:${forkId}`);
  }

  /** Close any right-panel tab by encoded id (special → hide its chip but keep
   *  the pane mounted; chat → close to history). */
  function closeRightPanelTab(encoded: string): void {
    if (encoded.startsWith("chat:")) {
      closeChat(encoded.slice(5));
    } else if (encoded === "toc" || encoded === "backlinks") {
      patchSpecial(encoded, { open: false });
      reconcileActiveTab();
    }
  }
  /** Close every unpinned tab except the given one. */
  function closeOtherRightPanelTabs(encoded: string): void {
    for (const t of rightPanelTabs()) {
      if (!t.pinned && encodeTab(t) !== encoded) closeRightPanelTab(encodeTab(t));
    }
  }
  /** Close every unpinned tab to the right of the given one. */
  function closeRightPanelTabsToRight(encoded: string): void {
    const tabs = rightPanelTabs();
    const idx = tabs.findIndex((t) => encodeTab(t) === encoded);
    if (idx < 0) return;
    for (const t of tabs.slice(idx + 1)) if (!t.pinned) closeRightPanelTab(encodeTab(t));
  }
  /** Close every unpinned tab. */
  function closeAllRightPanelTabs(): void {
    for (const t of rightPanelTabs()) if (!t.pinned) closeRightPanelTab(encodeTab(t));
  }

  /** Pin/unpin any right-panel tab by encoded id. */
  function togglePinRightPanelTab(encoded: string): void {
    if (encoded.startsWith("chat:")) {
      const id = encoded.slice(5);
      const m = aiSessions.sessions().find((s) => s.id === id);
      aiSessions.setPinned(id, !(m?.isPinned ?? false));
    } else if (encoded === "toc" || encoded === "backlinks") {
      patchSpecial(encoded, { pinned: !rpSpecials()[encoded].pinned });
    }
  }

  /** Drag-and-drop reorder: reposition `dragged` so it lands where `target`
   *  currently sits (insert-before when moving left, insert-after when moving
   *  right). Cross-group drops clamp to the group boundary — a pinned tab
   *  dragged onto an unpinned target lands at the END of the pinned group and
   *  vice-versa at the START of the unpinned group; pinned status NEVER
   *  changes from a drag. The full resulting sequence (encoded ids) replaces
   *  the manual order and persists. */
  function reorderRightPanelTab(draggedEncodedId: string, targetEncodedId: string): void {
    if (draggedEncodedId === targetEncodedId) return;
    const tabs = rightPanelTabs();
    const ids = tabs.map(encodeTab);
    const from = ids.indexOf(draggedEncodedId);
    const to = ids.indexOf(targetEncodedId);
    if (from < 0 || to < 0) return;
    const draggedPinned = tabs[from]?.pinned ?? false;
    const targetPinned = tabs[to]?.pinned ?? false;
    const next = ids.filter((id) => id !== draggedEncodedId);
    let insertAt: number;
    if (draggedPinned !== targetPinned) {
      // After removing the dragged id, the end of the pinned group and the
      // start of the unpinned group are the same boundary index.
      insertAt = tabs.filter((t) => t.pinned).length - (draggedPinned ? 1 : 0);
    } else {
      const targetIdx = next.indexOf(targetEncodedId);
      insertAt = from < to ? targetIdx + 1 : targetIdx;
    }
    next.splice(insertAt, 0, draggedEncodedId);
    setRpOrder(next);
  }

  /** Export a chat transcript (the host shows a Save dialog + writes the file).
   *  Includes the in-flight streaming turn so exporting mid-stream isn't lossy. */
  function exportChat(id: string): void {
    const store = aiSessions.storeFor(id);
    if (!store) return;
    const meta = aiSessions.allSessions().find((s) => s.id === id);
    const title = meta?.title?.trim() || "Chat";
    const base = store.messages();
    const tools = store.toolActivity();
    const turns =
      store.streaming() && (store.streamingText() || tools.length > 0)
        ? [
            ...base,
            {
              role: "assistant" as const,
              content: store.streamingText(),
              ...(tools.length ? { tools } : {}),
            },
          ]
        : base;
    config.onExportChat?.({ title, markdown: formatChatTranscript(title, turns) });
  }

  /** Selection popover → "Add to chat": chip the selection + front the chat.
   *  Preview-sourced selections (no editor offsets) get the snippet label. */
  function addSelectionContextFromPopover(): void {
    const info = selectionPopover();
    if (!info) return;
    if ("source" in info) addPreviewSelectionToContext(info.text, info.doc);
    else addSelectionToContext(info, info.doc);
    setSelectionPopover(null);
    focusAiComposer();
  }

  function handleClearRecentFiles() {
    clearRecentFiles();
    gestures.clear();
    setRecentFiles([]);
  }

  function handleClearRecentFolders() {
    clearRecentFolders();
    setRecentFolders([]);
  }

  function handleClearRecentHistory() {
    handleClearRecentFiles();
    handleClearRecentFolders();
  }

  function handleRemoveRecentFile(path: string, rootPath: string) {
    gestures.delete(`${rootPath}/${path}`);
    const updated = removeRecentFile(path, rootPath);
    setRecentFiles(updated);
  }

  /** The file or folder at `from` is now at `to`, in the open folder at `rootPath`. */
  function handleRecentFilesMoved(from: string, to: string, rootPath: string) {
    const root = { rootName: getRootFolderName(rootPath), rootPath };
    const moved = [...gestures].filter(([path]) => isPathWithin(path, from));
    // What was at the new name is no longer there.
    for (const path of [...gestures.keys()]) if (isPathWithin(path, from) || isPathWithin(path, to)) gestures.delete(path);
    for (const [, { file, at }] of moved) {
      const now = movedRecentFile(file, from, to, root);
      gestures.set(recentFilePath(now), { file: now, at });
    }
    const gone = [...notShown].filter((path) => isPathWithin(path, from));
    for (const path of [...notShown]) if (isPathWithin(path, from) || isPathWithin(path, to) || isPathWithin(to, path)) notShown.delete(path);
    for (const path of gone) notShown.add(to + path.slice(from.length));
    setRecentFiles(moveRecentFiles(from, to, root));
  }

  /** The file or folder at this absolute path went to the Trash. */
  function handleRecentFilesTrashed(path: string) {
    handleFileNotShown(path);
  }

  function handleRemoveRecentFolder(path: string) {
    const updated = removeRecentFolder(path);
    setRecentFolders(updated);
  }

  function handleToggleFavorite(file: FavoriteFile) {
    if (isFavorite(file.path, file.rootPath, favorites())) {
      setFavorites(removeFavorite(file.path, file.rootPath));
    } else {
      setFavorites(addFavorite(file));
    }
  }

  function getRootFolderName(path: string) {
    const normalizedPath = path.replace(/\\/g, "/");
    const parts = normalizedPath.split("/").filter(Boolean);
    return parts[parts.length - 1] ?? normalizedPath;
  }

  function pushRecentFolder(path: string) {
    const updated = addRecentFolder({
      name: getRootFolderName(path),
      path,
    });
    setRecentFolders(updated);
  }

  // ── Tree utility ────────────────────────────────────────────────────────

  function findEntryByPath(targetPath: string, rootId?: string): FSEntry | null {
    if (rootId) {
      const root = roots().get(rootId);
      return root ? findEntryInTree(root.entries, targetPath) : null;
    }
    // Search all roots
    for (const root of roots().values()) {
      const found = findEntryInTree(root.entries, targetPath);
      if (found) return found;
    }
    return null;
  }

  // ── Tab path rewrites ───────────────────────────────────────────────────

  /**
   * Point every tab whose file lives at (or under) `oldPath` at `newPath`
   * after a rename or move. Every pane is rewritten, background tabs
   * included: the tab content is the same file, only its location changed,
   * so nothing needs a reload — a tab whose first read is still pending picks
   * the new path when it runs. A tab whose rewritten path is already open in
   * the same pane keeps its old path, because `updateTabFile` refuses to
   * create a second tab with the same id (the tabs-are-unique invariant).
   */
  function rewriteTabPaths(rootId: string, oldPath: string, newPath: string): void {
    if (!oldPath || oldPath === newPath) return;
    noteFileMoved(wholePath({ rootId, path: oldPath }), wholePath({ rootId, path: newPath }));
    const prefix = `${oldPath}/`;
    for (const pane of paneManager.panes()) {
      // Snapshot the list: updateTabFile rebuilds it on every rewrite.
      for (const tab of pane.tabs.tabs()) {
        if (tab.rootId !== rootId || !tab.filePath) continue;
        if (tab.filePath !== oldPath && !tab.filePath.startsWith(prefix)) continue;
        // Flush the live view first when this tab is the one on screen: the
        // rewrite below kills the old id, and a save under a dead key would
        // be refused — the active tab's history would stay in the view and
        // the entry behind it stale.
        flushEditorHistory(pane, tab.id);
        const rewritten = tab.filePath === oldPath
          ? newPath
          : `${newPath}${tab.filePath.slice(oldPath.length)}`;
        const active = pane.tabs.activeTabId() === tab.id;
        const source = active && !tab.needsLoad ? pane.editorContent() : tab.editorContent;
        const base = rewritten.includes("/") ? rewritten.slice(0, rewritten.lastIndexOf("/")) : "";
        const includePaths = isMdFile(rewritten)
          ? getMarkdownIncludePaths(source, base)
          : getIncludePaths(source, base);
        const updated = pane.tabs.updateTabFile(tab.id, rewritten, rewritten.slice(rewritten.lastIndexOf("/") + 1), rootId, { includePaths });
        if (updated) {
          rekeyReader(pane, rootId, tab.filePath, rewritten);
          // The renamed-below tabs keep their undo history: the entry moves
          // to the new id (MRK-126 stage 2). The active one's live buffer
          // and history were flushed into it before the rewrite.
          rekeyEditorHistory(pane, tab.id, updated.id);
          carryEdit(
            { pane, tabId: tab.id, rootId, filePath: tab.filePath },
            { pane, tabId: updated.id, rootId, filePath: rewritten },
          );
        }
        const selected = pane.selectedFile();
        if (updated && active && selected?.path === tab.filePath && documentRootId(pane) === rootId) {
          pane.setSelectedFile({ ...selected, path: rewritten, name: updated.fileName });
        }
      }
    }
  }

  // ── Navigation history ──────────────────────────────────────────────────

  /** The history keeps the last places of this many moves (MRK-202). */
  const NAV_LIMIT = 200;

  interface PushNavHistoryParams {
    entry: FSEntry;
    rootId: string;
    /** The pane the document opens in: the entry walks back to it. The one in
     *  use when the host does not say. */
    paneId?: string;
  }

  interface PushRecentFileParams {
    entry: FSEntry;
    rootName: string;
    rootPath: string;
  }

  function pushNavHistory({ entry, rootId, paneId }: PushNavHistoryParams) {
    if (!entry.path) return;
    const pane = paneId ?? untrack(() => paneManager.activePane().paneId);
    // The entry of now, asked for again: "Go back" would lead to where the person
    // is, and what is ahead would be lost (MRK-70). The same document in another
    // pane is another entry, and two equal ones never follow each other (MRK-202).
    const current = navStack()[navIndex()];
    if (current && current.path === entry.path && current.rootId === rootId && current.paneId === pane) return;
    const place = { path: entry.path, rootId, paneId: pane };
    // The document that the person leaves enters too, when it was the app that
    // showed it: the one of the session, or a draft left by a folder that closed.
    const isLeftOut = shown && !samePlace(shown, current) && !samePlace(shown, place);
    enterHistory(...(isLeftOut ? [shown!] : []), place);
    // MRK-66: deliberately NO chip reset here. pushNavHistory runs for every
    // openFile(..., pushHistory=true) — Find in Files, the symbol palette,
    // backlinks, wikilinks — and the owner's decision (2026-12-16) re-shows
    // the dismissed active-file chip only on a plain tree click on the
    // already-open file (the app-shell onSelect wiring calls
    // reshowActiveFileContext). Re-clicking an open .excalidraw never gets
    // here anyway: the loader short-circuits on the same file.
  }

  /** Changes the app makes to what is on the screen while this runs do not enter
   *  the history (MRK-202): the activation of a tab that came back with the
   *  session, and a step of the walk, which moves through the history instead of
   *  growing it. It counts until the changes made now are published, in the turn
   *  they come in: to publish them here would show a change that is half made. */
  let recordedAway = 0;
  function withoutNavHistory<T>(run: () => T): T {
    recordedAway += 1;
    try {
      return run();
    } finally {
      queueMicrotask(() => { recordedAway -= 1; });
    }
  }

  /** The document in use: what the pane in focus shows, or nothing (an empty
   *  “+” tab has no document of its own). */
  const shownNow = (): NavPlace | null => {
    const pane = paneManager.activePane();
    const tab = pane.tabs.getActiveTab();
    return tab?.filePath ? { paneId: pane.paneId, rootId: tab.rootId, path: tab.filePath } : null;
  };
  const samePlace = (a: NavPlace | null | undefined, b: NavPlace | null | undefined) =>
    a == null ? b == null : !!b && navKey(a) === navKey(b) && a.paneId === b.paneId;

  /** Puts these places after the one of now, and takes away what was ahead. */
  function enterHistory(...places: NavPlace[]) {
    const stack = [...navStack().slice(0, navIndex() + 1), ...places].slice(-NAV_LIMIT);
    setNavStack(stack);
    setNavIndex(stack.length - 1);
  }

  // One place that sees the document in use change (MRK-202): a click on a tab,
  // Ctrl+Tab, a tab that closes and the one that takes its place, and the focus
  // that goes to the other pane all end here. What opens a file already pushed
  // the entry where it was opened, and finds it as the entry of now below.
  let shown: NavPlace | null = untrack(shownNow);
  function enterShown(doc: NavPlace | null) {
    const now = navStack()[navIndex()];
    if (!doc) {
      // To an empty tab: "Go back" leads to what was there.
      if (shown && !samePlace(now, shown)) enterHistory(shown);
    } else if (!samePlace(now, doc)) {
      pushNavHistory({
        entry: { kind: "file", name: doc.path.slice(doc.path.lastIndexOf("/") + 1), path: doc.path },
        rootId: doc.rootId,
        paneId: doc.paneId,
      });
    }
  }
  createEffect(shownNow, (doc) => {
    if (recordedAway === 0 && !samePlace(shown, doc)) untrack(() => enterShown(doc));
    shown = doc;
  });

  // The entries of a pane that closes go with its documents to the pane that
  // stays (MRK-202).
  let knownPanes: readonly PaneStore[] = untrack(paneManager.panes);
  createEffect(paneManager.panes, (panes) => {
    const live = new Set(panes);
    for (const pane of knownPanes) {
      const into = panes[0];
      if (!live.has(pane) && into) {
        untrack(() => moveNavHistory((entry) => entry.paneId === pane.paneId ? { paneId: into.paneId } : undefined));
      }
    }
    knownPanes = panes;
  });

  /** What the host found on the disk about entries of the history. */
  function noteNavEntries(found: readonly { entry: QualifiedPath; exists: boolean }[]) {
    setNavGone((gone) => {
      const next = new Set(gone);
      for (const { entry, exists } of found) {
        if (exists) next.delete(navKey(entry));
        else next.add(navKey(entry));
      }
      const isSame = next.size === gone.size && [...next].every((key) => gone.has(key));
      return isSame ? gone : next;
    });
  }

  /** Files were renamed or moved in the app, a tab went to the other pane: their
   *  entries go with them. `placeAfter` gives what changes about a place, or
   *  undefined for one that stayed; the pane of the entry is kept unless the
   *  caller names another. */
  function moveNavHistory(placeAfter: (entry: NavPlace) => Partial<NavPlace> | undefined) {
    const moved = navStack().map((entry) => {
      const place = placeAfter(entry);
      return place && { ...entry, ...place };
    });
    if (moved.every((place) => !place)) return;
    setNavStack((stack) => stack.map((entry, at) => moved[at] ?? entry));
    // An older file of the new name was gone, and this one is there.
    noteNavEntries(moved.flatMap((entry) => entry ? [{ entry, exists: true }] : []));
  }

  /** The document of the entry at `at` now lives in another pane: the entry goes
   *  to that pane without moving in the stack (MRK-202). */
  function rehomeNavEntry(at: number, paneId: string) {
    setNavStack((stack) => {
      const entry = stack[at];
      if (!entry || entry.paneId === paneId) return stack;
      const next = [...stack];
      next[at] = { ...entry, paneId };
      return next;
    });
  }

  // The recent files follow one rule: a file is in the list when the person asked
  // to keep it, and the last try to show it did not fail. Its place is the one of
  // the last time the person asked. To ask is to fix its tab, to edit it, to drop
  // it or to pick it in the list; the assistant asks for nothing. Both facts are
  // about the file, not about a tab: a tab may close, move or be merged.
  let gestureCount = 0;
  const gestures = new Map<string, { file: RecentFile; at: number }>(
    untrack(recentFiles).map((file, index) => [recentFilePath(file), { file, at: -1 - index }]),
  );
  // Files and folders that could not be shown, or that are gone.
  const notShown = new Set<string>();
  let assistantEdits = false;

  function listRecentFile(path: string) {
    const gesture = gestures.get(path);
    if (!gesture || [...notShown].some((gone) => isPathWithin(path, gone))) return;
    setRecentFiles(addRecentFile(gesture.file, (other) => (gestures.get(recentFilePath(other))?.at ?? 0) < gesture.at));
  }

  /** What was said of this file does not count any more. */
  function forgetFailure(path: string) {
    for (const gone of notShown) if (isPathWithin(path, gone)) notShown.delete(gone);
  }

  /** The person asked for this file, and it opens now. */
  function pushRecentFile(params: PushRecentFileParams) {
    forgetFailure(`${params.rootPath}/${params.entry.path}`);
    keepRecentFile(params);
  }

  function keepRecentFile({ entry, rootName, rootPath }: PushRecentFileParams) {
    const file = { name: entry.name, path: entry.path, rootName, rootPath };
    const path = recentFilePath(file);
    gestures.set(path, { file, at: ++gestureCount });
    // Each key typed in a file asks for it again.
    const first = untrack(recentFiles)[0];
    if (!first || recentFilePath(first) !== path) listRecentFile(path);
  }

  /** The person fixed or edited a tab of this file; `opens` when that opens the
   *  file too. A draft has no file. */
  function handleFileKept(rootId: string, path: string, opens = false) {
    if (!path || path.startsWith("scratch://") || assistantEdits) return;
    (opens ? pushRecentFile : keepRecentFile)({
      entry: { kind: "file", name: path.slice(path.lastIndexOf("/") + 1), path },
      rootName: untrack(roots).get(rootId)?.name ?? getRootFolderName(rootId),
      rootPath: rootId,
    });
  }

  /** Runs an edit of the assistant in the text editor: it is not one of the person. */
  function editForAssistant<T>(edit: () => T): T {
    assistantEdits = true;
    try {
      return edit();
    } finally {
      assistantEdits = false;
    }
  }

  function handleFileNotShown(path: string) {
    notShown.add(path);
    if (untrack(recentFiles).some((file) => isPathWithin(recentFilePath(file), path))) {
      setRecentFiles(removeRecentFilesAt(path));
    }
  }

  /** The file could not be read or shown, or it is gone. */
  function handleRecentFileFailed(rootId: string, path: string) {
    handleFileNotShown(`${rootId}/${path}`);
  }

  /** The file is on the screen: it goes back to its place, if it had left it. */
  function handleRecentFileShown(rootId: string, path: string) {
    const shown = `${rootId}/${path}`;
    forgetFailure(shown);
    if (!untrack(recentFiles).some((file) => recentFilePath(file) === shown)) listRecentFile(shown);
  }

  // ── Workspace root management ───────────────────────────────────────────

  function addRoot(root: WorkspaceRoot) {
    setRoots((prev) => {
      const next = new Map(prev);
      next.set(root.id, root);
      return next;
    });
    setClosedFolders((closed) => new Set([...closed].filter((id) => id !== root.id)));
    // Add to end of order if new
    setRootOrder((prev) => {
      if (prev.includes(root.id)) return prev;
      return [...prev, root.id];
    });
  }

  function removeRoot(rootId: string) {
    const last = Array.from(roots().keys()).every((id) => id === rootId);
    aiApprovals.folderClosed(rootId);
    setClosedFolders((closed) => new Set([...closed, rootId]));
    setRoots((prev) => {
      const next = new Map(prev);
      next.delete(rootId);
      return next;
    });
    // Remove from order
    setRootOrder((prev) => prev.filter((id) => id !== rootId));
    // A name field asked for in this folder has nowhere to open any more.
    if (creatingAt()?.rootId === rootId) setCreatingAt(null);
    // What was cut or copied here has no row any more, so no mark says it.
    if (moveClipboard()?.rootId === rootId) setMoveClipboard(null);
    forgetSearches(openDocuments(), rootId);
    for (const pane of paneManager.panes()) {
      const documentRoot = documentRootId(pane);
      if (documentRoot !== rootId) {
        // Only the tree pointed at the closed folder: the document, its edits
        // and its preview stay, and the selection goes back to its folder.
        if (pane.selectedRootId() === rootId) pane.setSelectedRootId(documentRoot);
        continue;
      }
      // Text typed while the close was being applied: the host keeps that tab
      // open (folder.ts `closeCleanRootTabs`), so its only copy stays too.
      const tab = pane.tabs.getActiveTab();
      if (tab?.filePath && !tab.needsLoad && pane.editorContent() !== pane.savedContent()) continue;
      pane.setSelectedFile(null);
      pane.setSelectedRootId(null);
      pane.setHtml("");
      pane.setFrontmatter(null);
      pane.setEditorContent("");
      pane.setSavedContent("");
      pane.setEditorMode("preview");
    }
    if (last) for (const pane of paneManager.panes()) leaveEmptyTab(pane);
  }

  /** The rule of the find bars: a search is of the document its term was typed
   *  over, and stays while that document is open or in an open folder. A folder
   *  that closes (`closed`) takes its own documents, also one whose tab stays. A
   *  search without a term is of no document: it stays while anything is open.
   *  Each bar is of its pane alone (MRK-73): it closes when that pane's search
   *  went with a document that does not stay, or, on a close, when that pane
   *  shows nothing that stays and has no term of its own. */
  function forgetSearches({ folders, tabs }: OpenDocuments, closed?: string) {
    const stays = (document: TabId | null) => {
      if (document === null) return folders.size > 0 || tabs.size > 0;
      const { rootId } = parseTabId(document);
      return rootId !== closed && (folders.has(rootId) || tabs.has(document));
    };
    for (const pane of paneManager.panes()) {
      for (const bar of ["editorSearch", "previewSearch"] as const) {
        const search = pane[bar];
        if (search.forget(stays)) { search.setOpen(false); continue; }
        if (search.query()) continue;
        const tab = pane.tabs.getActiveTab();
        if (closed !== undefined && !(tab?.filePath && stays(tab.id))) search.setOpen(false);
      }
    }
  }
  interface OpenDocuments { folders: ReadonlySet<string>; tabs: ReadonlySet<TabId> }
  /** The open folders, and the tabs that hold a document. */
  const openDocuments = (): OpenDocuments => ({
    folders: new Set(roots().keys()),
    tabs: new Set(paneManager.panes().flatMap((pane) => pane.tabs.tabs().filter((tab) => tab.filePath).map((tab) => tab.id))),
  });
  createEffect(openDocuments, (open) => untrack(() => forgetSearches(open)));

  /** The document of the tab `from` becomes the one of the tab `to`, and its
   *  searches follow it. Returns the way back, for when it did not: `shown` tells
   *  that the document of `from` goes on the screen again, at the result it had. */
  function followDocument(from: TabId, to: TabId): (shown?: boolean) => void {
    const moved = paneManager.panes().flatMap((pane) =>
      [pane.editorSearch, pane.previewSearch]
        .map((search) => ({ pane, search, before: search.place }))
        .filter(({ search }) => search.follow(from, to)));
    return (shown = false) => {
      for (const { pane, search, before } of moved) {
        if (search.document() !== to) continue;
        const { place } = search;
        search.follow(to, from);
        if (shown) search.place = before;
        // The result on the screen is of the document that is there.
        else if (pane.tabs.activeTabId() === to) search.place = place;
      }
    };
  }

  /** The searches of the documents without a tab follow a file or folder that
   *  moved. The others follow their tab (create-tab-store.ts `updateTabFile`). */
  function followClosedDocuments(from: string, to: string) {
    const { tabs } = openDocuments();
    for (const pane of paneManager.panes()) {
      for (const search of [pane.editorSearch, pane.previewSearch]) {
        for (const id of new Set([search.document(), search.place?.key])) {
          if (!id || tabs.has(id)) continue;
          const { rootId, filePath } = parseTabId(id);
          // A second tab of a file has a number after its path.
          const now = [filePath, filePath.replace(/#\d+$/, "")]
            .map((path) => placeAfter({ rootId, path }, { from, to })).find(Boolean);
          if (now) search.follow(id, makeTabId(now.rootId!, now.path!));
        }
      }
    }
  }

  /** The last folder closed with an empty "New Tab" in use: a document left in
   *  the pane, such as a draft, takes its place (MRK-276). */
  function leaveEmptyTab(pane: PaneStore) {
    if (pane.tabs.getActiveTab()?.filePath !== "" || !holdsDocument(pane)) return;
    withoutNavHistory(() => {
      pane.tabs.closeTabsWithoutReopen(pane.tabs.tabs().filter((tab) => !tab.filePath).map((tab) => tab.id));
      // The host closes the tabs of the folder next, in this same turn, and the
      // tab store reads its active tab as of the last flush.
      flush();
    });
  }

  function reorderRoots(newOrder: string[]) {
    // Filter to only include IDs that exist in roots
    const validIds = newOrder.filter((id) => roots().has(id));
    // Add any new roots not in the order
    for (const [id] of roots()) {
      if (!validIds.includes(id)) {
        validIds.push(id);
      }
    }
    const current = rootOrder();
    if (current.length === validIds.length && current.every((id, idx) => id === validIds[idx])) {
      return;
    }
    setRootOrder(validIds);
  }

  const [folderToShow, setFolderToShow] = createSignal<QualifiedPath | null>(null);

  /** Leads the person to a folder in the tree: `path` is "" for the open folder
   *  itself. False, with nothing changed, when the tree does not list it. The tree
   *  can be off the page, so it follows the request when it is there. */
  function showFolder({ rootId, path }: QualifiedPath): boolean {
    const root = roots().get(rootId);
    if (!root) return false;
    if (path) {
      const listed = computeVisiblePaths(root.entries, showAllDirs(), showAllFiles(), "");
      if (findEntryInTree(root.entries, path)?.kind !== "directory" || !listed.has(path)) {
        // Under an unread folder the tree has not read the way: reveal it
        // (the tree reads the folders on the way) instead of saying no.
        if (!isUnderUnread(root.entries, path)) return false;
      }
    }
    // Reader mode hides the side bar too.
    if (readerMode()) setReaderMode(false);
    setSidebarVisible(true);
    setFolderToShow({ rootId, path });
    return true;
  }

  /**
   * Reconcile new entries with existing ones to preserve object references
   * where possible. This prevents SolidJS from recreating FileTreeItem
   * components (and losing expanded state) on directory refresh.
   */
  function reconcileEntries(oldEntries: FSEntry[], newEntries: FSEntry[]): FSEntry[] {
    if (oldEntries === newEntries) return oldEntries;
    const oldMap = new Map(oldEntries.map((e) => [e.path, e]));
    let changed = oldEntries.length !== newEntries.length;

    const result = newEntries.map((newEntry) => {
      const old = oldMap.get(newEntry.path);
      if (!old) { changed = true; return newEntry; }
      if (old.kind !== newEntry.kind || old.name !== newEntry.name) { changed = true; return newEntry; }
      // An unread folder carries no children: a folder that goes back to
      // unread takes the new entry (its read children leave the page), and
      // one that is read again takes the new children. Both unread keeps
      // the old reference.
      if (newEntry.unread || old.unread) {
        if (newEntry.unread === old.unread) return old;
        changed = true;
        return newEntry;
      }
      // Reconcile children recursively for directories
      if (newEntry.kind === "directory" && newEntry.children && old.children) {
        const reconciledChildren = reconcileEntries(old.children, newEntry.children);
        if (reconciledChildren === old.children) return old;
        changed = true;
        return { ...old, children: reconciledChildren };
      }
      if (newEntry.kind === "directory" && !old.children && newEntry.children) { changed = true; return newEntry; }
      return old;
    });

    return changed ? result : oldEntries;
  }

  function updateRootEntries(rootId: string, entries: FSEntry[]) {
    setRoots((prev) => {
      const next = new Map(prev);
      const existing = next.get(rootId);
      if (!existing) return prev;
      const reconciled = reconcileEntries(existing.entries, entries);
      if (reconciled === existing.entries) return prev;
      next.set(rootId, { ...existing, entries: reconciled });
      return next;
    });
  }

  function toggleRootCollapsed(rootId: string) {
    setRoots((prev) => {
      const next = new Map(prev);
      const existing = next.get(rootId);
      if (existing) next.set(rootId, { ...existing, collapsed: !existing.collapsed });
      return next;
    });
  }

  // Backward-compat wrapper: set tree of active root
  function setTree(entries: FSEntry[]) {
    const id = selectedRootId();
    if (id) updateRootEntries(id, entries);
  }

  // Backward-compat wrapper: set name of active root
  function setRootName(name: string) {
    const id = selectedRootId();
    if (!id) return;
    setRoots((prev) => {
      const next = new Map(prev);
      const existing = next.get(id);
      if (existing) next.set(id, { ...existing, name });
      return next;
    });
  }

  // ── PDF export ──────────────────────────────────────────────────────────

  /** The PDF of the active pane: to export it is to copy its file. */
  function pdfToCopy(): FileToCopy | null {
    const file = selectedFile();
    const rootId = documentRootId(paneManager.activePane());
    if (!config.saveFileCopy || !file || !rootId || fileKind(file.name) !== "pdf") return null;
    return { rootId, path: file.path, name: file.name };
  }
  const exportSavesCopy = createMemo(() => pdfToCopy() !== null);

  type Pending = "text" | "images" | "diagrams" | "page";

  const paneElement = (pane: PaneStore) =>
    document.querySelector<HTMLElement>(`[data-pane-index="${paneManager.panes().indexOf(pane)}"]`);
  /** The pane shows a `.html` file as a page, in a frame of its own. With an address
   *  held back there is no page: its notice is printed, as the one of a document. */
  const showsPage = (pane: PaneStore) =>
    fileKind(pane.selectedFile()?.name ?? "") === "html" && effectivePaneEditorMode(pane) !== "edit"
    && !paneElement(pane)?.querySelector(".html-preview-held");

  /** What the paper would not have if `panes` were printed now. */
  function pendingOnPaper(panes: PaneStore[]): Set<Pending> {
    const pending = new Set<Pending>();
    for (const pane of panes) {
      if (pane.loading()) pending.add("text");
      const file = pane.selectedFile();
      const element = paneElement(pane);
      if (!file || effectivePaneEditorMode(pane) === "edit") continue;
      if (showsPage(pane)) {
        if (config.printsFrames && element && !element.querySelector(".html-preview-frame[data-ready]")) pending.add("page");
        continue;
      }
      if (editConverts.get(pane)?.has(editKey(pane.tabs.activeTabId(), documentRootId(pane), file.path))) pending.add("text");
      for (const image of imagesOf(element)) {
        // Off the screen, it would never load by itself.
        if (image.loading === "lazy") image.loading = "eager";
        if (!image.complete) pending.add("images");
      }
      const diagrams = element?.querySelectorAll('.doc-body .mermaid[data-mermaid-pending], .doc-body .kroki:not([data-processed="true"])');
      if (Array.from(diagrams ?? []).some((diagram) => diagram.textContent?.trim())) pending.add("diagrams");
    }
    return pending;
  }

  const imagesOf = (element: HTMLElement | null) =>
    Array.from(element?.querySelectorAll<HTMLImageElement>(".doc-body img[src], .media-image[src]") ?? []);

  /** What is not pending any more, and did not load. */
  async function failedOnPaper(panes: PaneStore[]): Promise<Set<Pending>> {
    const failed = new Set<Pending>();
    for (const pane of panes) {
      if (showsPage(pane) || effectivePaneEditorMode(pane) === "edit") continue;
      const element = paneElement(pane);
      if (element?.querySelector(".doc-body :is(.mermaid, .kroki) > .mermaid-error")) failed.add("diagrams");
      for (const image of imagesOf(element)) {
        // A drawing with no size of its own has no width either: `decode` tells.
        if (image.complete && image.naturalWidth === 0 && !(await image.decode().then(() => true, () => false))) failed.add("images");
      }
    }
    return failed;
  }

  /** Waits until what is on the screen is the whole document: the text of now,
   *  its images and its diagrams. Gives what is still missing at `deadline`.
   *  With nothing to wait for it takes no time. */
  async function untilReady(panesNow: () => PaneStore[], stopped: () => boolean, deadline: number): Promise<Set<Pending>> {
    let late = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeUp = new Promise<void>((resolve) => {
      timer = setTimeout(() => { late = true; resolve(); }, Math.max(0, deadline - performance.now()));
    });
    try {
      let html = panesNow().map((pane) => pane.html());
      for (;;) {
        await Promise.race([flushPendingMermaid(), timeUp]);
        // A page that is let load meanwhile goes to the paper alone.
        const panes = panesNow();
        const pending = pendingOnPaper(panes);
        // The preview gets a new text in an effect: with one that arrived while
        // the diagrams were drawn, what is on the page is still the old one.
        flush();
        const drawn = html;
        html = panes.map((pane) => pane.html());
        const changed = html.some((text, i) => text !== drawn[i]);
        if ((pending.size === 0 && !changed) || late || stopped()) return pending;
        await Promise.race([new Promise((resolve) => setTimeout(resolve, 50)), timeUp]);
        flush();
      }
    } finally {
      clearTimeout(timer);
    }
  }

  const paperTexts: HTMLElement[] = [];

  /** Puts beside the document, for the paper alone, what the page does not have:
   *  the whole text of each pane that shows only its editor, which keeps in the
   *  page only the lines near its view, and `source`, for the pane in use. It stays
   *  until the next export, because on some systems `printPage` answers before
   *  the paper is drawn. */
  function preparePaper(asked: PaneStore, source: string | null): void {
    for (const old of paperTexts.splice(0)) old.remove();
    for (const pane of paneManager.panes()) {
      const hasSource = pane === asked && source !== null;
      const element = paneElement(pane);
      // Only the visible part of these can go beside another document. The pane
      // in use can have changed since the export was asked for.
      const leftOut = pane !== asked && (showsPage(pane) || (!!element && !!findInApp(element, ".media-viewer-pdf")));
      element?.toggleAttribute("data-not-printed", leftOut);
      if (leftOut || (!hasSource && effectivePaneEditorMode(pane) !== "edit")) continue;
      const text = document.createElement("pre");
      text.className = "print-text";
      text.style.display = "none";
      text.textContent = hasSource ? source : pane.editorContent();
      element?.querySelector(hasSource ? ".preview-panel" : ".editor-container")?.append(text);
      paperTexts.push(text);
    }
  }

  /** The page of a `.html` file, which prints itself. */
  interface PrintingPage {
    /** Lets load the images that wait for the screen, and waits for all of them.
     *  With a `pagePaper`: the paper opens the page again, and this waits for it. */
    images(deadline: number, stopped: () => boolean): Promise<"loaded" | "missing" | "left">;
    /** False: the page is not there any more. With a `pagePaper`: the answer of
     *  the dialog, and it may take: the export is not over before the dialog is. */
    print(): boolean | Promise<boolean>;
    /** With a `pagePaper`: this paper was prepared and will not be printed. It
     *  is given up here, once, whoever leaves and whatever came before. */
    release?(): Promise<void>;
  }

  /** The page of a `.html` file, which prints itself: only the frame can start
   *  it, and what listens there is ours (`html_preview.rs`). Null when nobody
   *  answers, as in a page of the web that a link opened in the frame.
   *
   *  The page can change what our script does there, so nothing that it says is
   *  believed: the time is counted here, and the worst that an answer can do is
   *  to take the notice of the images away, or to put it there. With a
   *  `pagePaper`, the page is also asked where it is now: a link inside it can
   *  have led the frame to another page, and what is printed is what is on the
   *  screen. An answer of another scheme or host than the frame's is not the
   *  page the app loaded, and the frame's own address is used. */
  function printFrame(frame: HTMLIFrameElement): Promise<PrintingPage | null> {
    return new Promise((resolve) => {
      const { port1, port2 } = new MessageChannel();
      const timer = setTimeout(() => {
        port1.onmessage = null;
        port1.close();
        resolve(null);
      }, 500);
      // Another page came to the same frame: this port has nobody any more.
      let reloaded = false;
      const isGone = () => reloaded || !frame.isConnected;
      let hear: ((answer: unknown) => void) | undefined;
      const paper = config.pagePaper;
      // What the paper opens: the frame's address, or the one the page answered.
      let address = frame.src;
      // One `cancel` for this paper. Whoever comes after waits for its end: one that
      // came late would close the paper of the next round.
      let givenUp: Promise<void> | undefined;
      const giveUp = () => (givenUp ??= paper!.cancel().catch(() => {}));
      const page: PrintingPage = paper
        ? {
            images: (deadline, stopped) => new Promise((done, failed) => {
              let ended = false;
              const stop = () => {
                ended = true;
                clearInterval(look);
                clearTimeout(safety);
              };
              // The paper of a page that is gone, or of a document that is not
              // this one any more, is nobody's: it is given up before the answer.
              const look = setInterval(() => {
                if (!ended && (isGone() || stopped())) { stop(); void giveUp(); done("left"); }
              }, 50);
              const waiting = Math.max(MIN_ANSWER_MS, deadline - performance.now());
              // `prepare` answers by its own cap plus a grace: one that is lost
              // on the way is a paper that did not open.
              const safety = setTimeout(() => { stop(); void giveUp(); failed(new Error("the paper never answered")); }, waiting + 1_500);
              paper.prepare(address, waiting).then(
                (word) => { if (!ended) { stop(); done(word); } },
                () => { if (!ended) { stop(); void giveUp(); failed(new Error("the paper did not open")); } },
              );
            }),
            // The dialog of the system is the print: it answers when the dialog
            // ends, printed or cancelled, and with it the export. A cancelled
            // dialog is this same ending: the person gets nothing else.
            print: async () => {
              try {
                await paper.run();
                return true;
              } catch {
                return false;
              }
            },
            // Given up once, whoever leaves and whatever came before: after a
            // print it is this same call, and the paper is already gone.
            release: giveUp,
          }
        : {
            images: (deadline, stopped) => new Promise((done) => {
              const end = (result: "loaded" | "missing" | "left") => {
                clearTimeout(limit);
                clearInterval(look);
                hear = undefined;
                done(result);
              };
              const limit = setTimeout(() => end("missing"), Math.max(MIN_ANSWER_MS, deadline - performance.now()));
              const look = setInterval(() => { if (isGone() || stopped()) end("left"); }, 50);
              hear = (answer) => { if (answer === "loaded" || answer === "missing") end(answer); };
              port1.postMessage("images");
            }),
            print: () => {
              if (isGone()) return false;
              port1.onmessage = null;
              port1.postMessage("print");
              return true;
            },
          };
      // It prints only when it is told to: with the answer in hand, the source is
      // never printed too.
      port1.onmessage = () => {
        clearTimeout(timer);
        frame.addEventListener("load", () => { reloaded = true; }, { once: true });
        let fell: ReturnType<typeof setTimeout> | undefined;
        const settle = () => {
          clearTimeout(fell);
          port1.onmessage = ({ data }) => hear?.(data);
          resolve(page);
        };
        if (!paper) { settle(); return; }
        // The paper is of what is on the screen, and the frame may not be where
        // the app put it: the page answers where it is, with the part of the
        // address it shows. What it says counts only as an address of the same
        // scheme and host as the frame's: else the frame's own is used.
        port1.onmessage = ({ data }) => {
          try {
            const at = new URL(String(data));
            const from = new URL(frame.src);
            if (at.protocol === from.protocol && at.host === from.host) address = at.href;
          } catch { /* the page answers an address that is nobody's */ }
          settle();
        };
        port1.postMessage("where");
        // A page that keeps the answer is printed where the app put it.
        fell = setTimeout(settle, MIN_ANSWER_MS);
      };
      // Nothing in the message is a secret, and the frame can be anywhere. With a paper,
      // the answer names what is opened there: only a page of the same folder gets the
      // question, for a site that a link opened in the frame could name a file of it.
      const to = paper ? frame.src.replace(/^([^:]+:\/\/[^/?#]*).*$/s, "$1") : "*";
      frame.contentWindow!.postMessage("markdraw-print", to, [port2]);
    });
  }

  const PENDING_NAMES: Record<Pending, () => string> = {
    text: m.export_missing_text,
    images: m.export_missing_images,
    diagrams: m.export_missing_diagrams,
    page: m.export_missing_page,
  };

  /** Loaded here: this module also runs where components do not compile (the Bun
   *  tests of the desktop app). */
  const showExportToast = async (options: Parameters<typeof import("../components/ui/toast.tsx").showToast>[0]) => {
    (await import("../components/ui/toast.tsx")).showToast(options);
  };

  let exportingPdf = false;

  async function handleExportPdf(): Promise<void> {
    // The action is still there while its dialog is open.
    if (exportingPdf) return;
    exportingPdf = true;
    let waiting: ReturnType<typeof setTimeout> | undefined;
    let closeWaitingToast: (() => void) | undefined;
    let isWaiting = true;
    const waited = () => {
      isWaiting = false;
      clearTimeout(waiting);
      closeWaitingToast?.();
      closeWaitingToast = undefined;
    };
    let page: PrintingPage | null = null;
    try {
      // Read now: the pane can show another file before the dialog is answered.
      const pdf = pdfToCopy();
      if (pdf) {
        await config.saveFileCopy!(pdf);
        return;
      }
      const asked = paneManager.activePane();
      const tabId = asked.tabs.activeTabId();
      const name = asked.selectedFile()?.name ?? "";
      const gone = () => !paneManager.panes().includes(asked) || asked.tabs.activeTabId() !== tabId;
      const onPaper = () => showsPage(asked) && config.printsFrames
        ? [asked]
        : paneManager.panes().filter((pane) => pane === asked || !showsPage(pane));
      waiting = setTimeout(() => {
        // Loaded here for the same reason as in `showExportToast`.
        void import("@ui-sdk/solid/toast").then(({ toast }) => {
          if (!isWaiting) return;
          const id = toast.loading(m.export_waiting_title({ name }), { description: m.export_waiting_description() });
          closeWaitingToast = () => toast.dismiss(id);
        });
      }, 200);
      const frameOf = () =>
        showsPage(asked) && config.printsFrames ? paneElement(asked)?.querySelector<HTMLIFrameElement>("iframe.html-preview-frame") : null;
      const tellLeft = () =>
        showExportToast({ title: m.export_left_title(), description: m.export_left_description({ name }), variant: "warning", duration: 8000 });
      const deadline = performance.now() + EXPORT_WAIT_MS;
      let missing: Set<Pending>;
      // Again when the page is made again meanwhile: with a text typed during the
      // wait, or with an address that is held back now, when there is no page.
      for (;;) {
        // A paper from a round that was not printed is given up before another
        // is asked: one cancel for each paper that goes to no printer.
        await page?.release?.();
        page = null;
        missing = await untilReady(onPaper, gone, deadline);
        if (gone()) break;
        for (const what of await failedOnPaper(onPaper())) missing.add(what);
        const frame = frameOf();
        page = frame ? await printFrame(frame) : null;
        let images: "loaded" | "missing" | "left" | null = null;
        try {
          images = (await page?.images(deadline, gone)) ?? null;
        } catch {
          // The paper did not come: the source is printed, as for a page that
          // does not answer. What the paper left behind is given up below.
          page = null;
        }
        // A page that makes itself again without a pause does not hold the paper.
        if (images === "left" && !gone() && performance.now() < deadline) continue;
        if (images && images !== "loaded") missing.add("images");
        if (!images || gone()) break;
        // A text typed during that wait is not on the page yet.
        flush();
        const pending = pendingOnPaper(onPaper());
        if (pending.size > 0 && performance.now() < deadline) continue;
        for (const what of pending) missing.add(what);
        break;
      }
      waited();
      // Another document is there now, and nobody asked for it on paper.
      if (gone()) {
        await tellLeft();
        return;
      }
      if (missing.size > 0) {
        const what = Array.from(missing, (key) => PENDING_NAMES[key]()).join(", ");
        await showExportToast({ title: m.export_missing_title({ name }), description: m.export_missing_description({ what }), variant: "warning", duration: 15_000 });
        // A page that prints itself holds the screen: the notice is drawn first.
        if (showsPage(asked)) await new Promise((resolve) => setTimeout(resolve, 50));
        if (gone()) {
          await tellLeft();
          return;
        }
      }
      let source: string | null = null;
      if (showsPage(asked)) {
        // With a `pagePaper` this waits for the dialog: the export is not over
        // while it is on the screen, and no second one begins behind it.
        if (await page?.print()) return;
        // It was made again, or ended loading, while the notice was drawn. With a
        // paper, the one that failed is gone with it, and the source goes as the
        // one of a page that does not answer.
        const frame = page && !config.pagePaper ? frameOf() : null;
        const again = frame ? await printFrame(frame) : null;
        if (again && await again.print()) return;
        if (gone()) {
          await tellLeft();
          return;
        }
        const held = heldText(asked.editorContent());
        source = held ?? asked.editorContent();
        await showExportToast(held
          ? { title: m.export_missing_title({ name }), description: m.export_held_description(), variant: "warning", duration: 15_000 }
          : { title: m.export_source_title({ name }), description: m.export_source_description(), variant: "warning", duration: 15_000 });
      }
      preparePaper(asked, source);
      // The sheet is chosen in the dialog, so the measure only gives CSS the
      // natural widths; the print rules fit them to whatever paper comes out.
      measurePaperWidths(onPaper().map((pane) => paneElement(pane)).filter((el): el is HTMLElement => !!el));
      // The theme stays as it is: the light colours of the paper are rules of
      // the style sheet, which do not depend on when the paper is drawn.
      await config.printPage?.();
    } finally {
      // Every way out that did not print: the prepared paper is given up, once.
      await page?.release?.();
      waited();
      exportingPdf = false;
    }
  }

  // ── Sidebar resize ─────────────────────────────────────────────────────

  let resizing = false;
  let rafId = 0;

  function onResizeReset() {
    setSidebarWidth(DEFAULT_SIDEBAR_WIDTH);
  }

  function onResizeStart(e: MouseEvent, appRef?: HTMLElement) {
    e.preventDefault();
    resizing = true;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    appRef?.classList.add("resizing");

    const onMove = (ev: MouseEvent) => {
      if (!resizing) return;
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        setSidebarWidth(Math.max(180, Math.min(600, ev.clientX)));
      });
    };

    const onUp = () => {
      resizing = false;
      cancelAnimationFrame(rafId);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      appRef?.classList.remove("resizing");
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }

  // ── Right (TOC / AI) panel resize ──────────────────────────────────────
  // The panel sits on the RIGHT, so width grows as the cursor moves LEFT:
  // width = viewport width − cursor X.

  let tocResizing = false;
  let tocRafId = 0;

  function onTocResizeReset() {
    setTocWidth(DEFAULT_TOC_WIDTH);
  }

  function onTocResizeStart(e: MouseEvent, appRef?: HTMLElement) {
    e.preventDefault();
    tocResizing = true;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    appRef?.classList.add("resizing");

    const onMove = (ev: MouseEvent) => {
      if (!tocResizing) return;
      cancelAnimationFrame(tocRafId);
      tocRafId = requestAnimationFrame(() => {
        setTocWidth(Math.max(300, Math.min(700, window.innerWidth - ev.clientX)));
      });
    };

    const onUp = () => {
      tocResizing = false;
      cancelAnimationFrame(tocRafId);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      appRef?.classList.remove("resizing");
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }

  // ── Editor panel resize ────────────────────────────────────────────────

  const DEFAULT_EDITOR_WIDTH = 50;
  const [editorWidth, setEditorWidth] = createSignal(DEFAULT_EDITOR_WIDTH);

  let editorResizing = false;
  let editorRafId = 0;

  function onEditorResizeReset() {
    setEditorWidth(DEFAULT_EDITOR_WIDTH);
  }

  function onEditorResizeStart(e: MouseEvent, mainRef?: HTMLElement, appRef?: HTMLElement) {
    e.preventDefault();
    editorResizing = true;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    appRef?.classList.add("resizing");

    const onMove = (ev: MouseEvent) => {
      if (!editorResizing || !mainRef) return;
      cancelAnimationFrame(editorRafId);
      editorRafId = requestAnimationFrame(() => {
        const editorPanel = mainRef.querySelector<HTMLElement>(".editor-panel");
        const contentPanel = mainRef.querySelector<HTMLElement>(".content");
        if (!editorPanel || !contentPanel) return;
        const left = editorPanel.getBoundingClientRect().left;
        const right = contentPanel.getBoundingClientRect().right;
        const totalWidth = right - left;
        if (totalWidth <= 0) return;
        const pct = ((ev.clientX - left) / totalWidth) * 100;
        setEditorWidth(Math.max(20, Math.min(80, pct)));
      });
    };

    const onUp = () => {
      editorResizing = false;
      cancelAnimationFrame(editorRafId);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      appRef?.classList.remove("resizing");
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }

  // ── Conversion ─────────────────────────────────────────────────────────

  // Include reader (root and cache) per open document. Each load builds its own
  // reader; the preview conversion of an edit must use the one of the tab and
  // pane it converts, not whichever file loaded last (a single global reader
  // sent a second pane's edits through the first pane's root and cache).
  const docReaders = new WeakMap<PaneStore, Map<string, DocReader>>();
  const docKey = (rootId: string | null, filePath: string) => `${rootId ?? ""}\0${filePath}`;

  function registerReader(pane: PaneStore, rootId: string | null, filePath: string, reader: DocReader) {
    let readers = docReaders.get(pane);
    if (!readers) docReaders.set(pane, (readers = new Map()));
    const key = docKey(rootId, filePath);
    readers.delete(key); // re-insert: the last entry is the most recent
    readers.set(key, reader);
    // A closed tab must not keep its include cache alive.
    const shown = new Set(pane.tabs.tabs().map((tab) => docKey(tab.rootId, tab.filePath)));
    shown.add(key);
    for (const k of readers.keys()) if (!shown.has(k)) readers.delete(k);
  }

  function readerFor(pane: PaneStore, rootId: string | null, filePath: string): DocReader | undefined {
    const readers = docReaders.get(pane);
    if (!readers) return undefined;
    const exact = readers.get(docKey(rootId, filePath));
    if (exact) return exact;
    // The tab's file was renamed or moved after it loaded: the cache is keyed
    // by include path, so the last reader of the same root still resolves it.
    const prefix = `${rootId ?? ""}\0`;
    let sameRoot: DocReader | undefined;
    for (const [k, reader] of readers) if (k.startsWith(prefix)) sameRoot = reader;
    return sameRoot;
  }

  /** A tab moved to another pane keeps its reader (root and include cache):
   *  without it the first edit there would convert with no includes. */
  function transferReader(from: PaneStore, to: PaneStore, rootId: string | null, filePath: string) {
    const reader = readerFor(from, rootId, filePath);
    if (!reader || from === to) return;
    registerReader(to, rootId, filePath, reader);
    docReaders.get(from)?.delete(docKey(rootId, filePath));
  }

  /** A loaded file changed path inside its workspace: its reader follows, so
   *  edits keep the include cache and the lookup is by the path now in use. */
  function rekeyReader(pane: PaneStore, rootId: string | null, oldPath: string, newPath: string) {
    const readers = docReaders.get(pane);
    const reader = readers?.get(docKey(rootId, oldPath));
    if (!readers || !reader || oldPath === newPath) return;
    readers.delete(docKey(rootId, oldPath));
    registerReader(pane, rootId, newPath, reader);
  }

  // How the host builds the reader of a workspace (its root, a fresh include
  // cache). The loader installs it; a loaded tab moved to another workspace
  // asks for one because the reader it had resolves against the old root.
  let readerFactory: ((rootId: string) => DocReader | undefined) | null = null;
  function setReaderFactory(factory: ((rootId: string) => DocReader | undefined) | null) {
    readerFactory = factory;
  }

  /** A loaded file now lives in another workspace: give it a reader of that
   *  workspace (fresh cache, destination root) so its pending conversion and
   *  later edits resolve includes there. Without a factory nothing changes. */
  function rebindReader(pane: PaneStore, rootId: string, filePath: string) {
    const reader = readerFactory?.(rootId);
    if (reader) registerReader(pane, rootId, filePath, reader);
  }

  const isBlank = (text: string) => !/\S/.test(text);

  /** Only Markdown and AsciiDoc have a converter. Any other text, and a document
   *  with nothing in it, has no converted HTML. */
  async function convertWith(filePath: string, content: string, reader: DocReader): Promise<ConvertResult> {
    if (isBlank(content) || !isSupportedFile(filePath)) return { html: "", frontmatter: null };
    const convertOpts = { filePath, fileContent: content, readFile: reader.readFile, readFiles: reader.readFiles };
    return isMdFile(filePath) ? config.convertMarkdown(convertOpts) : config.convertAdoc(convertOpts);
  }

  // Edit conversions: per pane and document at most one conversion runs and one
  // waits (the newest). Every edit takes a generation; only a result of the
  // newest generation, for the document the pane still shows, is published.
  interface EditJob {
    gen: number;
    content: string;
    filePath: string;
    rootId: string | null;
    tabId: string | null;
    fallback: (p: string) => Promise<string | null>;
  }
  interface EditConvert {
    gen: number;
    timer: ReturnType<typeof setTimeout> | undefined;
    running: boolean;
    queued: EditJob | null;
    /** The newest edit, until its conversion was published, failed or dropped:
     *  what a rename or a pane move has to take along to the new identity. */
    pending: EditJob | null;
    /** The text of the newest edit. */
    last: string;
    /** Settles when the document has no conversion running or waiting. */
    idle: Promise<void> | null;
    settle: (() => void) | null;
  }
  const editConverts = new WeakMap<PaneStore, Map<string, EditConvert>>();
  // What each document's preview shows right now, per pane: the text its HTML
  // was converted from, or null when the screen holds an error (or nothing).
  // Every publication to the preview records itself here (an edit conversion,
  // the loader's refresh, the loader's error), and a rename or a pane move
  // carries the record along. The echo of an autosave is skipped only when the
  // record says the saved text is on screen: any other state converts again.
  const published = new WeakMap<PaneStore, Map<string, string | null>>();
  // Goes up when a record or a waiting conversion changes: the maps say nothing
  // by themselves to what is computed from them.
  const [previewRecords, setPreviewRecords] = createSignal(0);
  const previewRecordChanged = () => { setPreviewRecords((count) => count + 1); };
  const editKey = (tabId: string | null, rootId: string | null, filePath: string) =>
    `${tabId ?? ""}\0${docKey(rootId, filePath)}`;
  const publishedMap = (pane: PaneStore) => {
    let shown = published.get(pane);
    if (!shown) published.set(pane, (shown = new Map()));
    return shown;
  };
  // The record of a document that has no tab any more (closed, evicted from
  // the closed-tabs history, renamed away) is dropped with it: the text it keeps
  // is a whole document. A rename moves the entry first (`carryEdit`).
  const tabOfKey = (key: string) => key.slice(0, key.indexOf("\0"));
  const prunePublished = (pane: PaneStore, liveTabs: ReadonlySet<string>) => {
    const shown = published.get(pane);
    if (!shown) return;
    for (const key of Array.from(shown.keys())) {
      const tabId = tabOfKey(key);
      if (tabId !== "" && !liveTabs.has(tabId)) shown.delete(key);
    }
  };
  createEffect(
    () => paneManager.panes().map((pane) => [pane, new Set(pane.tabs.tabs().map((tab) => tab.id))] as const),
    (panes) => {
      for (const [pane, liveTabs] of panes) prunePublished(pane, liveTabs);
    },
  );

  // ── Per-tab undo history (MRK-126) ─────────────────────────────────────
  // Undo history belongs to a tab's document, not to the mounted CodeMirror
  // view: a tab switch or a pane teardown destroys the view, and a fresh one
  // starts with a fresh history. The store is pane-scoped (a history never
  // crosses panes or twins — two panes can hold the same file with
  // independent buffers) and keyed by tab id, the document identity per tab
  // instance. Entries die with their document, the same way the preview
  // records above do: a tab that left the live list (closed, a preview slot
  // recycled, a record renamed away — the rekey is stage 2) is pruned and
  // reopening starts fresh, and a pane that left the layout (collapse)
  // drops whole. `save` re-checks liveness, so a late save after a close
  // cannot re-seed. In-memory only: nothing persists across restarts.
  const editorHistoryStore = createEditorHistoryStore();

  function saveEditorHistory(pane: PaneStore, tabId: string, entry: EditorHistoryEntry) {
    editorHistoryStore.forPane(pane).save(tabId, entry);
  }

  function loadEditorHistory(pane: PaneStore, tabId: string) {
    return editorHistoryStore.forPane(pane).load(tabId);
  }

  function dropEditorHistory(pane: PaneStore, tabId: string) {
    editorHistoryStore.forPane(pane).drop(tabId);
  }

  /** The pane-bound handle the Editor of `pane` saves/restores through. */
  function editorHistoryFor(pane: PaneStore): EditorHistory {
    return editorHistoryStore.forPane(pane);
  }

  /** Hand the live view's document to the store under `expectedKey` — but
   *  only when the view actually holds that key's document (the Editor's
   *  own guard). Callers do this BEFORE a tab's id changes: the active
   *  tab's history lives in the live EditorView until a key change or an
   *  unmount saves it, and once the id changes the old key is dead and a
   *  save under it would be refused (stage 1's liveness gate). */
  function flushEditorHistory(pane: PaneStore, expectedKey: string) {
    (pane as PaneStore & { editorApi?: Pick<EditorApi, "flushHistory"> }).editorApi?.flushHistory(expectedKey);
  }

  /** A renamed tab keeps its undo history: the entry moves to the new id
   *  (the document did not change, only its identity). Pair it with
   *  `flushEditorHistory` BEFORE the id change when the tab is the active
   *  one — the flush puts the live buffer and history into the entry the
   *  rekey then moves. */
  function rekeyEditorHistory(pane: PaneStore, oldTabId: string, newTabId: string) {
    editorHistoryStore.rekeyPane(pane, oldTabId, newTabId);
  }

  /** A tab moved to the other pane keeps its undo history: the entry moves
   *  out of the source pane (which keeps no entry for it) into the target
   *  under the id the target store gave it. Pair it with
   *  `flushEditorHistory(source, oldTabId)` while the source tab is still
   *  live (before its close). */
  function transferEditorHistory(from: PaneStore, to: PaneStore, oldTabId: string, newTabId: string) {
    editorHistoryStore.transferPane(from, to, oldTabId, newTabId);
  }

  // The collapse moves the closing pane's tabs into the survivor (MRK-161).
  // The text travels in the pane signals and the tab records; this moves the
  // rest of the document, the same way a tab moved by hand does.
  paneManager.setTabMergeHandler(({ source, target, tab, targetId }) => {
    flushEditorHistory(source, tab.id);
    transferEditorHistory(source, target, tab.id, targetId);
    if (!tab.needsLoad) transferReader(source, target, tab.rootId, tab.filePath);
    carryEdit(
      { pane: source, tabId: tab.id, rootId: tab.rootId, filePath: tab.filePath },
      { pane: target, tabId: targetId, rootId: tab.rootId, filePath: tab.filePath },
    );
  });

  let knownHistoryPanes: readonly PaneStore[] = [];
  createEffect(
    // The getter reads each pane's live tab ids, so the effect re-runs when
    // a tab list changes (the prunePublished getter above does the same).
    () => paneManager.panes().map((pane) => [pane, new Set(pane.tabs.tabs().map((tab) => tab.id))] as const),
    (panes) => {
      const live = new Set(panes.map(([pane]) => pane));
      for (const pane of knownHistoryPanes) {
        if (!live.has(pane)) editorHistoryStore.dropPane(pane);
      }
      knownHistoryPanes = panes.map(([pane]) => pane);
      for (const [pane, liveTabs] of panes) {
        editorHistoryStore.prunePane(pane, liveTabs);
      }
    },
  );

  const stillShown = (pane: PaneStore, job: EditJob) =>
    pane.tabs.activeTabId() === job.tabId
    && pane.selectedFile()?.path === job.filePath
    && documentRootId(pane) === job.rootId;

  // The tab of a job that is no longer the one on screen but still exists as a
  // loaded background tab: its snapshot holds the text the job converted.
  const backgroundTab = (pane: PaneStore, job: EditJob) => {
    if (job.tabId === null || pane.tabs.activeTabId() === job.tabId) return undefined;
    const tab = pane.tabs.getTab(job.tabId);
    return tab && !tab.needsLoad && tab.filePath === job.filePath && tab.rootId === job.rootId
      ? tab
      : undefined;
  };

  /** Puts the result of the newest edit where its document is: the pane, or the
   *  snapshot of a tab in the background. */
  function publishEdit(pane: PaneStore, key: string, job: EditJob, result: ConvertResult, reader: DocReader | undefined, consulted: ReadonlySet<string>) {
    const tab = stillShown(pane, job) ? undefined : backgroundTab(pane, job);
    if (tab) {
      if (tab.editorContent !== job.content) return;
      pane.tabs.updateTabContent(tab.id, { html: result.html, frontmatter: result.frontmatter });
    } else {
      if (!stillShown(pane, job) || pane.editorContent() !== job.content) return;
      pane.setHtml(result.html);
      pane.setFrontmatter(result.frontmatter);
    }
    publishedMap(pane).set(key, job.content);
    reader?.converted?.(pane, job.content, { filePath: job.filePath, rootId: job.rootId, tabId: job.tabId }, consulted);
  }

  async function runEditConverts(pane: PaneStore, key: string, doc: EditConvert, first: EditJob) {
    doc.running = true;
    let job: EditJob | null = first;
    while (job) {
      const current: EditJob = job;
      // The tab closed or the pane moved to another file while this waited: a
      // tab that is still open in the background converts too, and its
      // snapshot (not the pane) takes the result, so coming back shows it.
      if (stillShown(pane, current) || backgroundTab(pane, current)) {
        try {
          const shared = readerFor(pane, current.rootId, current.filePath) ?? { readFile: current.fallback };
          // What this conversion asks the reader for (the cache behind it also
          // holds what older versions of the text read).
          const consulted = new Set<string>();
          const reader: DocReader = {
            readFile: (path) => {
              consulted.add(path);
              return shared.readFile(path);
            },
            readFiles: shared.readFiles
              ? (paths) => {
                  for (const path of paths) consulted.add(path);
                  return shared.readFiles!(paths);
                }
              : undefined,
            converted: shared.converted,
          };
          const result = await convertWith(current.filePath, current.content, reader);
          if (current.gen === doc.gen) publishEdit(pane, key, current, result, reader, consulted);
        } catch (e) {
          // The screen keeps what it showed: the record keeps saying so, and the
          // text that failed is not in it.
          console.error("Failed to convert editor content:", e);
        }
      }
      if (current.gen === doc.gen) {
        doc.pending = null;
        previewRecordChanged();
      }
      job = doc.queued;
      doc.queued = null;
    }
    doc.running = false;
    if (doc.timer === undefined) {
      editConverts.get(pane)?.delete(key);
      doc.settle?.();
    }
  }

  function scheduleEdit(
    pane: PaneStore,
    rootId: string | null,
    tabId: string | null,
    filePath: string,
    content: string,
    readFile: (p: string) => Promise<string | null>,
  ) {
    const key = editKey(tabId, rootId, filePath);
    let docs = editConverts.get(pane);
    if (!docs) editConverts.set(pane, (docs = new Map()));
    let doc = docs.get(key);
    if (!doc) {
      docs.set(key, (doc = { gen: 0, timer: undefined, running: false, queued: null, pending: null, last: "", idle: null, settle: null }));
    }
    const job: EditJob = { gen: ++doc.gen, content, filePath, rootId, tabId, fallback: readFile };
    doc.pending = job;
    doc.last = content;
    if (!doc.idle) doc.idle = new Promise<void>((resolve) => { doc.settle = resolve; });
    clearTimeout(doc.timer);
    // The waiting job is already outdated: drop it now, or it would start (and
    // hold the queue for a whole conversion) inside the newest debounce window.
    doc.queued = null;
    const target = doc;
    target.timer = setTimeout(() => {
      target.timer = undefined;
      if (target.running && isBlank(content)) {
        // Nothing to convert: the old text does not stay on screen until the
        // conversion that runs (of an older text, dropped when it ends) is done.
        publishEdit(pane, key, job, { html: "", frontmatter: null }, readerFor(pane, rootId, filePath), new Set());
        target.pending = null;
        previewRecordChanged();
      } else if (target.running) target.queued = job; // replaces an older waiting job
      else void runEditConverts(pane, key, target, job);
    }, 300);
  }

  function debouncedConvert(
    newContent: string,
    filePath: string,
    readFile: (p: string) => Promise<string | null>,
    editingPane?: PaneStore,
  ) {
    // The pane the edit was typed in — NOT necessarily the active one
    // (MRK-102): the Ctrl/Cmd+1/2 "Focus first/second pane" command
    // activates a pane without moving DOM focus, so the editor whose
    // onChange fires here can belong to a pane that the same dispatch's
    // staged setActivePane write has not published yet (browser build).
    // The editor passes its own pane; the active-pane fallback serves
    // callers without one.
    const pane = editingPane ?? paneManager.activePane();
    pane.setEditorContent(newContent);
    scheduleEdit(pane, documentRootId(pane), pane.tabs.activeTabId(), filePath, newContent, readFile);
  }

  interface EditSite {
    pane: PaneStore;
    tabId: string | null;
    rootId: string | null;
    filePath: string;
  }

  const folderOf = (filePath: string) => filePath.includes("/") ? filePath.slice(0, filePath.lastIndexOf("/")) : "";
  const sameResolution = (from: EditSite, to: EditSite) =>
    from.rootId === to.rootId
    && folderOf(from.filePath) === folderOf(to.filePath)
    && isMdFile(from.filePath) === isMdFile(to.filePath);

  /** The document was renamed or its tab moved to another pane while an edit
   *  still waited for its conversion (or ran): the job is bound to the old
   *  identity and would be dropped, leaving the preview on older text. Retire
   *  it and convert the same text again under the new identity, after the usual
   *  debounce, so the preview follows what the user typed. */
  function carryEdit(from: EditSite, to: EditSite) {
    noteDocumentMove(from, to);
    const oldKey = editKey(from.tabId, from.rootId, from.filePath);
    const newKey = editKey(to.tabId, to.rootId, to.filePath);
    if (from.pane === to.pane && oldKey === newKey) return;
    // The screen shows the same thing under the new identity, as long as the
    // includes resolve the same way: another workspace, folder or format means
    // the preview on screen may have been built from other files, so the record
    // is dropped and the next refresh converts again.
    const shown = publishedMap(from.pane);
    if (shown.has(oldKey)) {
      const record = shown.get(oldKey)!;
      shown.delete(oldKey);
      if (sameResolution(from, to)) publishedMap(to.pane).set(newKey, record);
    }
    const doc = editConverts.get(from.pane)?.get(oldKey);
    const job = doc?.pending;
    if (!doc || !job) return;
    doc.gen++; // a conversion still running for the old identity is dropped
    clearTimeout(doc.timer);
    doc.timer = undefined;
    doc.queued = null;
    doc.pending = null;
    if (!doc.running) {
      editConverts.get(from.pane)?.delete(oldKey);
      doc.settle?.();
    }
    scheduleEdit(to.pane, to.rootId, to.tabId, to.filePath, job.content, job.fallback);
  }

  /** True when the HTML on screen was converted from exactly `content`; an
   *  edit conversion of that text still running or waiting is waited for first
   *  (it is not converted twice). False for anything else (an error on screen,
   *  the HTML of another text, nothing published): the caller converts again. */
  async function previewReflects(pane: PaneStore, rootId: string | null, filePath: string, content: string): Promise<boolean> {
    const key = editKey(pane.tabs.activeTabId(), rootId, filePath);
    const doc = editConverts.get(pane)?.get(key);
    if (doc?.idle && doc.last === content) await doc.idle;
    return publishedMap(pane).get(key) === content;
  }

  /** How many documents of the pane have a record of what their preview shows. */
  const publishedPreviews = (pane: PaneStore) => published.get(pane)?.size ?? 0;

  /** The HTML converted from `content` reached the screen outside the edit
   *  path (the loader's refresh). */
  function notePreviewed(pane: PaneStore, rootId: string | null, filePath: string, content: string) {
    publishedMap(pane).set(editKey(pane.tabs.activeTabId(), rootId, filePath), content);
    previewRecordChanged();
  }

  /** The screen now holds an error, or nothing, instead of a preview (the
   *  loader published an error or cleared the pane for another file). A tab
   *  that was just opened is not the active one yet when the loader starts:
   *  the loader names it. */
  function notePreviewFailed(pane: PaneStore, rootId: string | null, filePath: string, tabId: string | null = pane.tabs.activeTabId()) {
    publishedMap(pane).set(editKey(tabId, rootId, filePath), null);
    previewRecordChanged();
  }

  // ── Word count ─────────────────────────────────────────────────────────
  // One source per kind of file, so the number of a text does not change when
  // its conversion ends. A Markdown or AsciiDoc document counts its converted
  // HTML (includes are expanded there): while an edit waits for its conversion
  // the last number stays, and with no HTML yet there is no number. A `.html`
  // file counts what its page shows, and any other text is counted as it is.
  const NO_WORDS: ReadingMetrics = { words: 0, readingTimeMs: 0 };
  // Apart from the text, so that a key typed does not count the HTML again.
  const convertedMetrics = createMemo<ReadingMetrics>(() => {
    const pane = paneManager.activePane();
    const file = pane.selectedFile();
    return file && isSupportedFile(file.path) ? computeReadingMetricsFromHtml(pane.html()) : NO_WORDS;
  });
  const readingMetrics = createMemo<ReadingMetrics>(() => {
    previewRecords();
    const pane = paneManager.activePane();
    const path = pane.selectedFile()?.path;
    const text = pane.editorContent();
    // Until the file is read, also when that failed, the text is the one of the
    // file before.
    if (path === undefined || pane.tabs.getActiveTab()?.needsLoad || isBlank(text)) return NO_WORDS;
    if (!isSupportedFile(path)) {
      return isHtmlFile(path) ? computeReadingMetricsFromPage(text) : computeReadingMetrics(text);
    }
    const key = editKey(pane.tabs.activeTabId(), documentRootId(pane), path);
    // The text of the HTML on screen; null for the notice of a failure.
    const shown = published.get(pane)?.get(key);
    const waiting = !!editConverts.get(pane)?.get(key)?.pending;
    const failed = !!pane.html() && shown === null;
    if (!failed) {
      if (pane.html() && (waiting || shown === undefined || shown === text)) return convertedMetrics();
      if (waiting || pane.loading() || shown === text) return NO_WORDS;
    }
    // The conversion failed: only the source tells how long the document is.
    return computeReadingMetricsFromSource(text, isMdFile(path) ? "markdown" : "asciidoc");
  });
  const readingTimeLabel = (): string => formatReadingTime(readingMetrics().readingTimeMs);

  async function convert(
    filePath: string,
    content: string,
    readFile: (p: string) => Promise<string | null>,
    readFiles?: ReadFiles,
  ): Promise<ConvertResult> {
    return await convertWith(filePath, content, { readFile, readFiles });
  }

  // ── State reset ────────────────────────────────────────────────────────

  function clearToc(ref?: HTMLElement) {
    if (ref) ref.textContent = "";
  }

  function resetState(tocPanelRef?: HTMLElement) {
    setSelectedFile(null);
    setSelectedRootId(null);
    setRoots(new Map());
    setRootOrder([]);
    setHtml("");
    setFrontmatter(null);
    setEditorContent("");
    setSavedContent("");
    for (const pane of paneManager.panes()) {
      pane.editorSearch.clear();
      pane.previewSearch.clear();
    }
    setEditorSearchOpen(false);
    setPreviewSearchOpen(false);
    setEditorMode("preview");
    clearToc(tocPanelRef);
    setNavStack([]);
    setNavIndex(-1);
  }

  // ── Return ──────────────────────────────────────────────────────────────

  return {
    // Pane manager — exposed so the layout (AppShell) can render
    // PaneView per pane and the host (app.tsx) can wire shortcuts
    // to splitFromActive / setActivePane.
    paneManager,

    documentNotice: (pane: PaneStore) => config.documentNotice?.(pane) ?? null,

    // AI assistant — multi-chat session manager + encoded right-panel tab
    beginAiRead,
    noteDraftSaved,
    noteFileMoved,
    aiSessions,
    aiApprovals,
    aiInline,
    aiMode,
    setAiMode,
    // AI live plan (per-app-session, not persisted)
    aiPlan,
    setAiPlanItems,
    toggleAiPlanItem,
    clearAiPlan,
    aiActiveTab,
    setAiActiveTab,
    activateChatTab,
    newChat,
    openChatFromHistory,
    closeChat,
    archiveChat,
    chatHasContent,
    deleteChat,
    renameChat,
    forkChat,
    exportChat,
    // Right-panel tab strip (specials + chats)
    rightPanelTabs,
    openSpecial,
    closeRightPanelTab,
    closeOtherRightPanelTabs,
    closeRightPanelTabsToRight,
    closeAllRightPanelTabs,
    togglePinRightPanelTab,
    reorderRightPanelTab,
    // AI context chips
    aiContextItems,
    activeFileContext,
    sentContextItems,
    addAiContext,
    removeAiContext,
    reorderAiContext,
    aiDrafts,
    aiInlineReferenceHost,
    requestAiInlineReference,
    dismissActiveFileContext,
    reshowActiveFileContext,
    addSelectionToContext,
    addPreviewSelectionToContext,
    selectionDocOf,
    addFileMention,
    selectionPopover,
    setSelectionPopover,
    addSelectionContextFromPopover,
    aiComposerFocusTrigger,
    setAiComposerFocusTrigger,
    focusAiComposer,

    // Signals (getter + setter)
    autoRefresh,
    darkMode,
    dragOver,
    editorContent,
    editorFindTrigger,
    editorMode,
    toolbarEditorMode,
    editorSearchOpen,
    editorVisible,
    editorWidth,
    fontPrefs,
    html,
    frontmatter,
    editingPath,
    creatingAt,
    moveClipboard,
    loading,
    navIndex,
    navStack,
    navTargets,
    emptyTabActive,
    pendingFragment,
    pendingFragmentOwner,
    pendingHtmlNavigation,
    appliedHtmlNavigation,
    pendingHeadingText,
    setPendingHeadingText,
    previewSearchOpen,
    previewFindTrigger,
    favorites,
    recentFiles,
    recentFolders,
    indentMode,
    indentSize,
    rootOrder,
    roots,
    rootsList,
    activeRoot,
    rootName,
    documentRootName,
    savedContent,
    selectedFile,
    selectedRootId,
    showInvisibles,
    showLineNumbers,
    syncScroll,
    showAllDirs,
    showAllFiles,
    showHiddenEntries,
    respectGitignore,
    closeBehavior,
    showTrayIcon,
    sidebarVisible,
    sidebarWidth,
    themeMode,
    tocVisible,
    tocWidth,
    tocLevels,
    tree,
    wrapText,
    setAutoRefresh,
    setDarkMode,
    setDragOver,
    setEditorContent,
    setEditorFindTrigger,
    setEditorMode,
    setEditorSearchOpen,
    setEditorWidth,
    setFontPrefs,
    setHasToc,
    setHtml,
    setFrontmatter,
    setEditingPath,
    setCreatingAt,
    setMoveClipboard,
    setLoading,
    setNavIndex,
    setNavStack,
    setPendingFragment,
    setPendingHtmlNavigation,
    consumePendingHtmlNavigation,
    clearAppliedHtmlNavigation,
    setPreviewSearchOpen,
    setPreviewFindTrigger,
    setRecentFiles,
    setRecentFolders,
    setIndentMode,
    setIndentSize,
    setRootName,
    setRootOrder,
    setRoots,
    setSavedContent,
    setSelectedFile,
    setSelectedRootId,
    setShowInvisibles,
    setShowLineNumbers,
    setSyncScroll,
    setShowAllDirs,
    setShowAllFiles,
    setShowHiddenEntries,
    setRespectGitignore,
    setCloseBehavior,
    setShowTrayIcon,
    setSidebarVisible,
    setSidebarWidth,
    setThemeMode,
    setTocVisible,
    setTocLevels,
    setTree,
    setWrapText,

    // Derived signals
    canGoBack,
    canGoForward,
    hasFile,
    hasToc,
    editToc,
    isDirty,
    isPathDirty,
    viewerKind,
    canEdit,
    canPreview,
    readingMetrics,
    readingTimeLabel,
    readerMode,
    setReaderMode,
    backlinkIndex,
    setBacklinkIndex,
    activeBacklinks,

    // Handlers
    addRoot,
    clearToc,
    convert,
    debouncedConvert,
    registerReader,
    transferReader,
    rekeyReader,
    rebindReader,
    setReaderFactory,
    carryEdit,
    saveEditorHistory,
    loadEditorHistory,
    dropEditorHistory,
    editorHistoryFor,
    flushEditorHistory,
    rekeyEditorHistory,
    transferEditorHistory,
    previewReflects,
    notePreviewed,
    notePreviewFailed,
    publishedPreviews,
    findEntryByPath,
    handleClearRecentFiles,
    handleClearRecentFolders,
    handleClearRecentHistory,
    handleToggleFavorite,
    handleExportPdf,
    exportSavesCopy,
    handleFontPrefsChange,
    handleIndentModeChange,
    handleIndentSizeChange,
    handleLineNumbersChange,
    editForAssistant,
    handleFileKept,
    handleRecentFileFailed,
    handleRecentFileShown,
    handleRecentFilesMoved,
    handleRecentFilesTrashed,
    handleRemoveRecentFile,
    handleRemoveRecentFolder,
    handleShowInvisiblesChange,
    handleSyncScrollChange,
    handleRespectGitignoreChange,
    handleCloseBehaviorChange,
    handleShowTrayIconChange,
    handleThemeChange,
    handleWrapTextChange,
    onEditorResizeReset,
    onEditorResizeStart,
    onResizeReset,
    onResizeStart,
    onTocResizeReset,
    onTocResizeStart,
    pushNavHistory,
    moveNavHistory,
    noteNavEntries,
    rehomeNavEntry,
    withoutNavHistory,
    folderToShow,
    showFolder,
    rewriteTabPaths,
    followDocument,
    pushRecentFile,
    pushRecentFolder,
    removeRoot,
    reorderRoots,
    resetState,
    triggerEditorFind,
    triggerPreviewFind,
    toggleRootCollapsed,
    updateRootEntries,

    // Constants (for AppShell convenience)
    FontFamilies,
    FontSizes,

    // Fallback reader for editor re-conversion when no document registered its
    // own (`registerReader`); the loader no longer assigns it, because one
    // global reader served whichever file loaded last, in whatever pane.
    _readFile: null as ((path: string) => Promise<string | null>) | null,
  };
}

export type AppState = ReturnType<typeof createAppState>;
