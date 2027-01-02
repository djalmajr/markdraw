import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import type { JSX } from "@solidjs/web";
import { findInApp } from "../lib/app-elements.ts";
import { DragDropProvider, DragOverlay } from "../lib/dnd/index.ts";
import type { MediaRoute } from "../lib/document-media.ts";
import type { FSEntry } from "@markdraw/core/types.ts";
import * as m from "@markdraw/i18n";
import { useLocale } from "@markdraw/i18n/solid";
import type { RecentFile } from "@markdraw/core/recent-files.ts";
import { flattenWorkspace, type IndexedFile } from "@markdraw/core/file-index.ts";
import { isListedInTree } from "@markdraw/core/file-type-visibility.ts";
import { fileKind } from "@markdraw/core/utils.ts";
import { holdsDocument, type AppState } from "../composables/create-app-state.ts";
import {
  createFileTreeExpansion,
  createFileTreeView,
  type FileTreeExpansion,
} from "../composables/create-file-tree-expansion.ts";
import { documentRootId, type PaneStore } from "../composables/create-pane-store.ts";
import type { FindInFilesJump } from "../composables/create-search-state.ts";
import type { TabStore } from "../composables/create-tab-store.ts";
import { AppProvider } from "../context/app-context.tsx";
import { Toolbar } from "./toolbar.tsx";
import { FileTree } from "./file-tree.tsx";
import { EmptyState } from "./empty-state.tsx";
import { Toaster } from "./ui/toast.tsx";
import { ConfirmDialog, confirm } from "./confirm-dialog.tsx";
import { AboutDialog } from "./about-dialog.tsx";
import { type DrawingEvents, PaneView, fromPaneDropDndId } from "./pane-view.tsx";
import type { EditorApi } from "./editor.tsx";
import { PaneSplitter } from "./pane-splitter.tsx";
import { fromTabDndId, tabTitle } from "./tab-bar.tsx";
import { TocPanel } from "./toc-panel.tsx";
import { fromRpTabDndId, restorePanelKeyboard } from "./right-panel-tabs.tsx";
import { BacklinksList, type BacklinkEntry } from "./backlinks-list.tsx";
import type { SlashCommandDef } from "@markdraw/ai/slash-commands.ts";
import { AiPanel, type AiMentionEntry, type AiSkillEntry } from "./ai-panel.tsx";
import { ChatHistoryMenu } from "./chat-history-menu.tsx";
import { SelectionPopover, type SelectionAnchor } from "./selection-popover.tsx";
import {
  SettingsDialog,
  type IndexingTier,
  type SettingsAiProvider,
  type SettingsMcpServer,
  type SettingsSkill,
} from "./settings-dialog.tsx";
import type { ModelCacheStatus } from "./model-picker.tsx";
import { QuickOpen } from "./quick-open.tsx";
import { ShortcutsHelp } from "./shortcuts-help.tsx";
import { CommandPalette } from "./command-palette.tsx";
import type { Command } from "@markdraw/core/command-palette.ts";
import { SymbolPalette } from "./symbol-palette.tsx";
import { WorkspaceSymbolPalette } from "./workspace-symbol-palette.tsx";
import { extractHeadings, type Heading } from "@markdraw/core/headings.ts";
import { FindInFiles, type FileMatch, type MatchSelection } from "./find-in-files.tsx";

interface AppShellProps {
  state: AppState;

  // Platform-specific booleans (as accessors for reactivity)
  hasRoot: boolean;
  showRecentHistory?: boolean;
  showEditorTabs: boolean;
  showNavButtons: boolean;
  showToolbar: boolean;
  showPdfExport?: boolean;
  showSidebar: boolean;
  /**
   * Flag indicating the app is drawing its own caption buttons in the
   * top-right (currently Windows with `decorations: false`). Used to
   * route the toolbar controls to the left so they don't overlap.
   * The actual caption button component is rendered by the host app,
   * since it depends on Tauri APIs not available in packages/ui.
   */
  showWindowControls?: boolean;
  windowFrameToolbar?: boolean;
  /** Desktop-only: render the "Window" submenu in the toolbar
   *  dropdown that toggles the OS-close behaviour between
   *  "minimize to tray" and "quit app". Extensions leave this
   *  undefined; the submenu is hidden because the gesture has no
   *  meaning in a browser tab. */
  showCloseBehaviorToggle?: boolean;
  /** Desktop-only tray preference. When omitted, the Settings Window group
   *  is hidden and the toolbar keeps its generic close-behaviour label. */
  showTrayIcon?: boolean;
  onShowTrayIconChange?: (enabled: boolean) => void;

  // Platform-derived toolbar strings
  toolbarFilePath: string | null;
  toolbarRootName: string;

  // Platform callbacks
  /**
   * Trigger a manual app-update check. Only desktop wires this; web/extension
   * leave it undefined and the menu item is hidden.
   */
  onCheckForUpdates?: () => void;
  /**
   * Open the standalone Release Notes dialog. Only desktop wires this;
   * extension leaves it undefined and the menu item is hidden.
   */
  onReleaseNotes?: () => void;
  onCloseRoot?: (rootId: string) => void;
  onGoBack: () => void;
  onGoForward: () => void;
  onLoadFile: (entry: FSEntry, rootId: string) => void;
  /** Label for the AI provider chip (e.g. "Ollama · local"), or null/undefined
   *  → "No provider". DJA-12. */
  aiProviderLabel?: string | null;
  /** Inline tool-approval prompt (host-owned), rendered at the end of the
   *  active conversation via AiPanel's `approval` slot. */
  aiApproval?: JSX.Element;
  /** Available models grouped by provider (the chat's OpenCode-style picker). */
  aiModelGroups?: Array<{ id: string; name: string; models: Array<{ value: string; label: string }> }>;
  /** Currently selected model ref (`providerId/modelId`). */
  aiCurrentModel?: string;
  /** Context window (tokens) of the active model — drives the usage ring. */
  aiContextLimit?: number;
  /** Transform chat message text for DISPLAY only (e.g. restore scrubbed
   *  secret placeholders) — the stored text stays untouched. */
  aiDisplayText?: (text: string) => string;
  /** File-backed slash commands for the chat composer's "/" autocomplete. */
  aiSlashCommands?: SlashCommandDef[];
  /** The chat composer's "/" autocomplete just opened — the host refreshes
   *  `aiSlashCommands` so the popover lists fresh entries. */
  onAiSlashMenuOpen?: () => void;
  /** Auto-discovered agent skills for the chat composer's "$" autocomplete. */
  aiSkills?: AiSkillEntry[];
  /** The chat composer's "$" autocomplete just opened — the host refreshes
   *  `aiSkills` so the popover lists fresh entries. */
  onAiSkillsMenuOpen?: () => void;
  /** Persist a model selection from the chat footer picker. */
  onSelectAiModel?: (modelRef: string) => void;
  /** Opens Settings → AI (AI panel empty-state CTA + the picker's "+"/"⚙"). */
  onOpenSettings?: () => void;
  // Settings modal (DJA-15)
  settingsOpen?: boolean;
  settingsSectionRequest?: { section: "mcp" };
  onSettingsSectionShown?: () => void;
  onSettingsClose?: () => void;
  aiProviders?: SettingsAiProvider[];
  aiMaskedApiKeys?: Record<string, string>;
  aiSelectedModel?: string | null;
  /** All configured models grouped by provider — Settings → Manage models. */
  aiAllModels?: Array<{ id: string; name: string; models: Array<{ value: string; label: string }> }>;
  /** Model refs hidden from the chat picker. */
  aiHiddenModels?: string[];
  /** Toggle a model's visibility in the chat picker. */
  onToggleModel?: (ref: string) => void;
  /** MCP servers (config + live status) for the Settings → MCP section, plus
   *  add/remove/toggle handlers. Forwarded to SettingsDialog — typed by the
   *  dialog's own contract so new fields (args/tools) can't silently drop. */
  mcpServers?: SettingsMcpServer[];
  mcpServerMaskSecrets?: boolean;
  onSetMcpServerMaskSecrets?: (maskSecrets: boolean) => Promise<void>;
  /** Auto-discovered agent skills shown read-only in Settings. */
  skills?: SettingsSkill[];
  onSaveMcpServer?: (server: {
    id: string;
    name?: string;
    transport: "stdio" | "http";
    command?: string;
    args?: string[];
    url?: string;
    headers?: Record<string, string>;
    enabled: boolean;
  }) => void | Promise<void>;
  onRemoveMcpServer?: (id: string) => void | Promise<void>;
  onToggleMcpServer?: (id: string, enabled: boolean) => void | Promise<void>;
  onAuthorizeMcpServer?: (id: string) => void | Promise<void>;
  onApproveMcpServer?: (id: string) => void | Promise<void>;
  onDenyMcpServer?: (id: string) => void | Promise<void>;
  onRevokeMcpServer?: (id: string) => void | Promise<void>;
  importOpenCodeMcps?: boolean;
  onImportOpenCodeMcpsChange?: (enabled: boolean) => void;
  indexingTier?: IndexingTier;
  onIndexingTierChange?: (tier: IndexingTier) => void;
  /** Embedding-capable providers/models for the Complete-tier picker. */
  aiEmbeddingModelGroups?: Array<{ id: string; name: string; models: Array<{ value: string; label: string }> }>;
  aiEmbeddingSelectedModel?: string | null;
  onSelectAiEmbeddingModel?: (ref: string) => void;
  aiEmbeddingCapable?: boolean;
  aiReasoning?: string;
  /** Reasoning-effort levels the active model exposes (empty ⇒ hide the picker). */
  aiReasoningLevels?: string[];
  onAiReasoningChange?: (value: string) => void;
  aiStreaming?: boolean;
  onAiStreamingChange?: (enabled: boolean) => void;
  onListModels?: (providerId: string, apiKey: string) => Promise<string[]>;
  onSaveAiProvider?: (opts: {
    providerId: string;
    apiKey: string;
    modelId: string;
  }) => void | Promise<void>;
  /** Add a custom OpenAI-compatible provider (id/name/baseURL/key/models). */
  onSaveCustomProvider?: (input: {
    id: string;
    name: string;
    baseURL: string;
    apiKey: string;
    models: Array<{ id: string; name: string }>;
  }) => void | Promise<void>;
  /** Connect a built-in provider (store key + register its models). */
  onConnectProvider?: (input: { providerId: string; apiKey: string }) => void | Promise<void>;
  /** Disconnect a provider group (every id behind a merged base name). */
  onRemoveProvider?: (ids: string[]) => void | Promise<void>;
  /** Refresh model lists through the shared per-provider orchestrator. */
  onRefreshModels?: (providerIds: string[]) => void | Promise<void>;
  /** Connected providers with a working model source. */
  refreshableProviders?: string[];
  /** Per-provider cache timestamps for the refresh tooltips. */
  modelCacheInfo?: Record<string, ModelCacheStatus>;
  onOpenInNewTab?: (entry: FSEntry, rootId: string) => void;
  /** Resolve a file or folder as a chat context chip (desktop reads the file
   *  content, or builds a subtree listing for `kind: "dir"` — `path: ""` means
   *  the workspace root itself). Shared by the composer's @-mention and the
   *  file-tree "Add to chat". A promise settles when the reading ended, also
   *  when nothing could be attached. */
  onAddFileMention?: (
    file: { kind?: "dir" | "file"; label: string; path: string; rootId: string },
  ) => void | Promise<void>;
  onDoubleClickFile?: (entry: FSEntry, rootId: string) => void;
  onNavigate: (path: string, fragment?: string | null) => void;
  /** A document that a reply of the assistant links to. Not `onNavigate`: a reply
   *  is not trusted, and the host asks before it leaves the open folders. */
  onOpenReplyLink?: (path: string, fragment?: string | null) => void;
  onUnresolvedFragment?: (id: string) => void;
  onOpenExternal?: (url: string) => void;
  onOpenFolder?: () => void;
  /** MRK-106: closes every workspace root (the file tree's free-area menu
   *  confirms first). Desktop-only; omitted elsewhere. */
  onCloseAllWorkspaces?: () => void | Promise<void>;
  onOpenRecentFile?: (recentFile: RecentFile) => void | Promise<void>;
  onOpenRecentFolder?: (path: string) => void | Promise<void>;
  /**
   * Copy the absolute filesystem path of a tree entry. Platforms with
   * filesystem access (desktop) pass this; the file tree falls back to
   * copying the workspace-relative path when omitted.
   */
  onCopyPath?: (entry: FSEntry, rootId: string) => void | Promise<void>;
  /** Desktop-only: reveal a file/folder in the OS file manager (Finder /
   *  Explorer / file manager). Omitted on web/extension. */
  onRevealInFileManager?: (entry: FSEntry, rootId: string) => void | Promise<void>;
  /** Desktop-only: open a file in the program of the system. The tree
   *  menu and the unsupported notice offer it; a preview link to such a
   *  file asks with the path resolved from the document. */
  onOpenInDefaultApp?: (request: { path: string; rootId?: string }) => void | Promise<void>;
  /**
   * Rename a file or directory. Only platforms with write access (desktop)
   * pass this; if absent, the file tree hides the Rename menu item.
   */
  onRename?: (entry: FSEntry, rootId: string, newName: string) => Promise<void>;
  onDelete?: (entry: FSEntry, rootId: string) => Promise<void>;
  /** Desktop-only: commit an inline-created file/folder under `parentPath`. */
  onCreate?: (parentPath: string, name: string, kind: "file" | "folder", rootId: string) => void;
  /** Desktop-only: move an entry into a directory ("" = workspace root). */
  onMove?: (entry: FSEntry, targetDirRel: string, rootId: string, targetRootId?: string) => void | Promise<void>;
  /** Desktop-only: copy an entry into a directory ("" = workspace root). */
  onCopy?: (entry: FSEntry, targetDirRel: string, rootId: string, targetRootId?: string) => void | Promise<void>;
  /**
   * Resolve an `<img>` src in the rendered document. Desktop maps relative
   * paths to Tauri asset URLs so the webview can load files from disk.
   */
  resolveImageSrc?: (src: string, pane: PaneStore) => string | Promise<string | null> | null;
  /** What can play the audio and video of the document; see `lib/document-media.ts`. */
  resolveMediaSrc?: (src: string, pane: PaneStore) => MediaRoute | null;
  /** Resolve a workspace-relative file path into an asset URL for the
   *  builtin image/PDF viewer. Desktop maps it through Tauri's asset
   *  protocol. */
  resolveFileSrc?: (rootId: string, relativePath: string) => string | null;
  /** Blob route for the media viewer when the host can read the file through
   *  its own confined route but the asset protocol cannot serve it (desktop:
   *  dot-folder files). Returns a loader, or null for "use `resolveFileSrc`".
   *  Passed straight through to each PaneView. */
  resolveFileBlob?: (rootId: string, relativePath: string) => (() => Promise<Blob>) | null;
  /** Desktop-only: render the embedded Excalidraw editor for a `.excalidraw`
   *  file. Passed straight through to each PaneView. */
  renderExcalidraw?: (file: FSEntry, rootId: string, events: DrawingEvents) => JSX.Element;
  /** Desktop-only: folder-rooted HTML preview host (SPA support). Passed
   *  straight through to each PaneView. */
  htmlPreviewHost?: {
    docOrigin: (token: string) => string;
    rootPath?: (rootId: string) => string | undefined;
    register: (rootId: string, fileRelPath: string) => Promise<{ token: string; entryRel: string; ownRoot: boolean } | null>;
    setOverlay: (token: string, relPath: string, content: string) => void | Promise<void>;
    clearOverlay: (token: string, relPath: string) => void | Promise<void>;
  };
  /** The tree's expansion store, shared with the host so the host sends
   *  the same list to `read_dir` as the opened folders. When omitted the
   *  shell creates its own. */
  expansion?: FileTreeExpansion;
  onToggleShowHiddenEntries?: (enabled: boolean) => void | Promise<void>;
  /** Desktop-only: paired with the new file-tree dropdown toggle that
   *  filters entries through `.gitignore`. The shell flips
   *  `respectGitignore` state and forwards the new value so the host
   *  can refresh the workspace roots. Extension passes nothing → the
   *  toggle is hidden. */
  onToggleRespectGitignore?: (enabled: boolean) => void | Promise<void>;
  /** Desktop-only: an unread folder is opened. */
  onOpenUnreadFolder?: (rootId: string, path: string) => void | Promise<void>;
  /** Desktop-only: an opened folder is closed, page only. */
  onCollapseOnDemand?: (rootId: string, path: string) => void;
  /**
   * Force-reload a single workspace root from disk. Optional — currently
   * wired by the extension to recover from stale handles after a permission
   * regrant. Desktop relies on the watcher and does not pass this.
   */
  onRefreshRoot?: (rootId: string) => void | Promise<void>;
  onReorderRoots?: (newOrder: string[]) => void;
  tabStore?: TabStore;
  onActivateTab?: (tabId: string, paneIndex: number) => void;
  onCloseTab?: (tabId: string, paneIndex: number) => void;
  onNewTab?: (paneIndex: number) => void;
  /** MRK-131: bulk close handlers (Close Others / Close to the Right /
   *  Close All) the host wires to its ask-before-discarding gesture; passed
   *  through to every pane's PaneView → TabBar. Omitted → the bar keeps its
   *  direct store close (tab-bar.tsx). */
  onCloseOthers?: (tabId: string, paneIndex: number) => void;
  onCloseToRight?: (tabId: string, paneIndex: number) => void;
  onCloseAll?: (paneIndex: number) => void;
  onWindowDragStart?: (event?: MouseEvent) => void | Promise<void>;
  onWindowTitleDoubleClick?: () => void | Promise<void>;

  /**
   * Quick Open (Cmd/Ctrl+P) overlay state. The host owns the open/closed
   * boolean and the recents set so platforms without a recents store can
   * keep the overlay working without changes here.
   */
  quickOpenOpen?: boolean;
  quickOpenRecents?: ReadonlySet<string>;
  onQuickOpenSelect?: (file: IndexedFile) => void;
  onQuickOpenClose?: () => void;

  /** Shortcuts help (Cmd/Ctrl+/) modal state. Host-owned for the same
   *  reason as Quick Open. */
  shortcutsHelpOpen?: boolean;
  onShortcutsHelpClose?: () => void;
  /** Toolbar fires this when the user picks "Keyboard shortcuts" from the
   *  hamburger menu. AppShell flips the host's open signal via this. */
  onShortcutsHelpOpen?: () => void;

  /** Command palette (Cmd/Ctrl+Shift+P). Same host-owned pattern. The
   *  catalog is built by the host because the side-effects bound to
   *  each command (open dialog, invoke IPC, mutate signals) are
   *  host-only. */
  commandPaletteOpen?: boolean;
  commandCatalog?: readonly Command[];
  onCommandPaletteClose?: () => void;

  /** Go-to-Symbol palette (Cmd/Ctrl+Shift+O). AppShell extracts headings
   *  from the active file's editor content; the host only owns the
   *  open/close toggle. */
  symbolPaletteOpen?: boolean;
  onSymbolPaletteClose?: () => void;

  /** Workspace-wide symbol palette (Cmd/Ctrl+T). The host builds the
   *  symbol list (reading every doc's content) and AppShell renders
   *  + handles the navigation hop. Open/close toggle owned by host. */
  workspaceSymbolPaletteOpen?: boolean;
  workspaceSymbols?: ReadonlyArray<import("@markdraw/core/workspace-symbols.ts").WorkspaceSymbol>;
  onWorkspaceSymbolPaletteClose?: () => void;

  /** Find in Files (Cmd/Ctrl+Shift+F). AppShell renders the modal; the
   *  host provides the search function (typically the IPC client) and
   *  the close handler. The id of the active root is read from the
   *  current state so the host doesn't have to thread it. */
  findInFilesOpen?: boolean;
  findInFilesSearch?: (
    rootId: string,
    query: string,
    options: { caseSensitive: boolean },
  ) => Promise<FileMatch[]>;
  onFindInFilesClose?: () => void;

  /** Move a tab from `fromPaneIndex` to the other pane. When omitted,
   *  the "Move to Other Pane" context menu item is hidden. Host wires
   *  the actual cross-pane open + close orchestration. */
  onMoveTab?: (tabId: string, fromPaneIndex: number) => void;
  /** The "Split editor" button, when the host has more to do than open or close
   *  the second pane. Without it, the default opens or closes the second pane
   *  and, opening, shows the document of the pane in use in it (MRK-207) by
   *  `onLoadFile`, as a click in the tree would open it there. */
  onToggleSplit?: () => void;

  // Platform-specific content (extension: FileAccessWarning wrapper)
  contentWrapper?: (content: JSX.Element) => JSX.Element;

  // DnD (extension uses DOM events, desktop uses Tauri native)
  onDragLeave?: (e: DragEvent) => void;
  onDragOver?: (e: DragEvent) => void;
  onDrop?: (e: DragEvent) => void;

  /**
   * Enable the split-pane affordances: toolbar split toggle,
   * "Open in Split Pane" tab menu, and the active-pane border accent.
   * The browser extension turns this off (split makes no sense in a
   * single browser tab — duplicating preview/editor inside ~600px is
   * just wasted real estate). Defaults to true so desktop keeps it.
   */
  enableSplit?: boolean;

  /** Reload the active document. Wired by the host (extension URL mode
   *  re-fetches; folder mode re-reads from disk). When omitted, the
   *  toolbar Reload button is hidden. */
  onReload?: () => void;
  /** Save the active document, as the key does (MRK-73). Hidden when the
   *  host has nothing that answers the key. */
  onSave?: () => void;
  /** False when the Save item would do nothing today (nothing on the screen
   *  can be saved): the menu shows it off, like the key is mute then. */
  canSave?: boolean;
  /** Copy the source URL of the active document. Used by the extension
   *  in URL mode for share/bookmark workflows. Hidden when omitted. */
  onCopySource?: () => void;
  /** Copy the raw text content (markdown/asciidoc source) of the active
   *  document. Hidden when omitted. */
  onCopyContent?: () => void;

  /** Render per-row menus in the file tree (three-dot dropdown +
   *  right-click context menu). Defaults to true; the extension turns
   *  this off because Copy path is the only meaningful entry there
   *  and a single-item menu just adds noise. */
  showFileTreeItemMenu?: boolean;

  /** About dialog. Hidden when `aboutVersion` is undefined (the
   *  extension passes nothing — there's no separate version concept
   *  for the in-tab viewer beyond what `manifest.json` already shows
   *  in `chrome://extensions`). */
  aboutOpen?: boolean;
  aboutVersion?: string;
  aboutCommit?: string;
  onAboutClose?: () => void;
  onAboutOpen?: () => void;
}

export function aiDirectoryContextLabel(entry: Pick<FSEntry, "name" | "path">): string {
  return entry.path ? `${entry.path}/` : `${entry.name}/`;
}

/** The slice of app state the "Toggle table of contents" command acts on. */
export type TocToggleState = Pick<
  AppState,
  "tocVisible" | "setTocVisible" | "aiActiveTab" | "openSpecial"
>;

/** MRK-80: the single implementation of "Toggle table of contents" — every
 *  entry point (toolbar button, native menu) routes through it. The
 *  accessible name promises a table of contents, so the command shows the
 *  right panel AND fronts the Outline tab (opening it when closed); the old
 *  behaviour only flipped the panel's visibility, whose default tab is the AI
 *  chat, so no TOC ever appeared. When the Outline tab is already fronted and
 *  the panel is visible, the command hides the panel again. */
export function toggleTocPanel(s: TocToggleState): void {
  if (s.tocVisible() && s.aiActiveTab() === "toc") {
    s.setTocVisible(false);
    return;
  }
  s.setTocVisible(true);
  s.openSpecial("toc");
}

export function AppShell(props: AppShellProps) {
  let tocContainerRef: HTMLDivElement | undefined;
  let tocPanelRef: HTMLElement | undefined;
  let appRef: HTMLDivElement | undefined;
  let panesContainerRef: HTMLDivElement | undefined;

  const s = props.state;

  /** Live position of the selection end, from the pane that showed it. */
  function selectionAnchor(): SelectionAnchor {
    const info = s.selectionPopover();
    if (!info) return { left: 0, bottom: 0, visible: false };
    for (const pane of [s.paneManager.activePane(), ...s.paneManager.panes()]) {
      const provider = (pane as PaneStore & {
        selectionAnchor?: (at: NonNullable<ReturnType<typeof s.selectionPopover>>) => SelectionAnchor | null;
      }).selectionAnchor;
      const at = provider?.(info);
      if (at) return at;
    }
    return { left: info.left, bottom: info.bottom, visible: true };
  }

  /** Escape with "Add to chat" on the screen: the button goes, and the selection
   *  it is about, in the preview or in the editor of the pane that has it. */
  function dismissSelection() {
    const info = s.selectionPopover();
    if (!info) return;
    if ("source" in info) window.getSelection()?.removeAllRanges();
    else {
      for (const pane of [s.paneManager.activePane(), ...s.paneManager.panes()]) {
        const editor = (pane as PaneStore & { editorApi?: EditorApi }).editorApi;
        const selected = editor?.getSelection();
        if (selected?.from !== info.from || selected.to !== info.to || selected.text !== info.text) continue;
        editor!.clearSelection();
        break;
      }
    }
    s.setSelectionPopover(null);
  }

  // MRK-116: FileTree's expansion state, owned by the host app so it
  // survives the sidebar `<Show>` unmounting the tree on hide/show, and
  // so the host can send the same list to `read_dir` as the opened
  // folders (one truth: what is expanded is what is read). The tree
  // reads and writes it through the `expansion` prop below.
  const fileTreeExpansion = props.expansion ?? createFileTreeExpansion();
  // MRK-122: the filter text, the focused row and the scroll place are kept
  // beside the expansion, in the same store pattern, so hiding the sidebar
  // (the `<Show>` below) unmounts the tree but not what the person had open.
  const fileTreeView = createFileTreeView();

  // MRK-116 (review F1): pruning closed roots belongs to the store's owner,
  // not the tree. Closing the LAST workspace empties the roots, which makes
  // the host's `showSidebar` false and unmounts FileTree before or as a
  // tree-owned effect would run — so a tree-owned prune was skipped and the
  // host-owned map kept the closed root's entry; reopening the same folder
  // (root ids ARE the folder path) then rendered the stale expansion. This
  // shell is always mounted, so it prunes here, driven by the same roots
  // list it passes to the tree. MRK-122: the view store is pruned with the
  // same list — what belonged to a closed folder goes with it, and the last
  // folder closing clears the filter and the scroll place.
  createEffect(
    () => s.rootsList().map((root) => root.id),
    (ids) => {
      fileTreeExpansion.retainRoots(ids);
      fileTreeView.retainRoots(ids);
    },
  );

  // Compute the flex basis for pane[i] given the split ratio. With 1
  // pane, that pane takes the whole row. With 2, the splitter ratio
  // governs the share — pane 0 gets `ratio`, pane 1 gets `1 - ratio`.
  // Multiplied by 100 because flex-grow expects unitless integers.
  function paneFlexBasis(index: number, count: number, ratio: number): number {
    if (count <= 1) return 1;
    return index === 0 ? ratio : 1 - ratio;
  }

  // Visible panes: hide a second pane without a document when no workspace
  // is open. The persisted layout might restore 2 panes from a prior
  // session; with no workspace each empty pane shows the dropzone
  // EmptyState — which duplicates the affordance and confuses the welcome
  // screen. We keep the persisted state intact so reopening a workspace
  // brings the split back automatically; we just don't render pane[1] yet.
  // A draft belongs to no workspace, so its pane stays (MRK-276).
  const visiblePanes = createMemo(() => {
    const all = s.paneManager.panes();
    if (!props.hasRoot && !all.slice(1).some(holdsDocument)) return all.slice(0, 1);
    return all;
  });

  // The pane in use left the screen while pane 0 shows a document: the
  // keyboard, the toolbar and Save act on the pane in use, so it is pane 0
  // now. With no document at all the saved layout stays as it is.
  createEffect(
    () => {
      const visible = visiblePanes();
      return s.paneManager.activePaneIndex() >= visible.length && holdsDocument(visible[0]!);
    },
    (stranded) => {
      if (stranded) s.paneManager.setActivePane(0);
    },
  );

  // The folder of the document on the screen. The one selected in the tree can
  // be another: opening a folder selects it. A memo, because the list of tabs it
  // is read from changes with each edit, and the row that the person marked in
  // the tree must not move then.
  const openRootId = createMemo(() => documentRootId(s.paneManager.activePane()));

  /**
   * Single drag handler for the cross-pane DragDropProvider. Three
   * cases the user can produce by dragging a tab:
   *   1. Same-pane reorder — drop on a sibling tab; we swap them.
   *   2. Cross-pane move (onto a tab) — call `onMoveTab` so the host
   *      duplicates the tab to the target pane and closes the source.
   *   3. Cross-pane move (onto pane drop zone) — same as (2). The
   *      drop zone covers empty panes that have no tab to land on.
   *
   * Mutation-survival contracts (covered by the live e2e + the unit
   * tests on `handleMoveTab` in app.tsx):
   *   - Skipping the same-pane check would route a sibling-tab drop
   *     into `onMoveTab`, losing the file altogether on the same pane.
   *   - Reading targetPane from a wrong place sends the tab to the
   *     wrong pane.
   */
  // Use `any` because the drag operation shapes coming out of the DnD
  // adapter aren't exported as a single nameable type — the runtime
  // shape we care about is `event.operation.{source,target}.id`.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function handleTabDragEnd(event: any) {
    if (event?.canceled) return;
    const sourceId = event?.operation?.source?.id;
    const targetId = event?.operation?.target?.id;

    // Right-panel strip reorder. The "rp-tab::" namespace never overlaps the
    // editor-tab / pane / root namespaces, so this branch is a clean gate:
    // any rp-tab source either reorders onto an rp-tab sibling or no-ops.
    const rpSource = fromRpTabDndId(sourceId);
    if (rpSource !== null) {
      const rpTarget = fromRpTabDndId(targetId);
      if (rpTarget !== null && rpTarget !== rpSource) s.reorderRightPanelTab(rpSource, rpTarget);
      return;
    }

    const source = fromTabDndId(sourceId);
    if (!source) return;

    const sourcePane = s.paneManager.panes()[source.paneIndex];
    if (!sourcePane) return;

    // Case A: target is a tab (could be in the same pane or another).
    const targetTab = fromTabDndId(targetId);
    if (targetTab) {
      if (targetTab.paneIndex === source.paneIndex) {
        // Same-pane reorder: swap source and target inside the bar.
        const order = sourcePane.tabs.tabs().map((t) => t.id);
        const sIdx = order.indexOf(source.tabId);
        const tIdx = order.indexOf(targetTab.tabId);
        if (sIdx === -1 || tIdx === -1 || sIdx === tIdx) return;
        const next = [...order];
        next[sIdx] = order[tIdx]!;
        next[tIdx] = order[sIdx]!;
        sourcePane.tabs.reorderTabs(next);
        return;
      }
      // Cross-pane: move via the host handler.
      props.onMoveTab?.(source.tabId, source.paneIndex);
      return;
    }

    // Case B: target is a pane drop zone.
    const targetPaneIdx = fromPaneDropDndId(targetId);
    if (targetPaneIdx !== null && targetPaneIdx !== source.paneIndex) {
      props.onMoveTab?.(source.tabId, source.paneIndex);
    }
  }

  function setTocExpanded(expanded: boolean) {
    if (!tocContainerRef) return;
    const items = tocContainerRef.querySelectorAll<HTMLLIElement>("#toc li.toc-collapsible");
    for (const item of items) {
      item.classList.toggle("toc-expanded", expanded);
      item.classList.toggle("toc-collapsed", !expanded);
      const toggle = item.querySelector<HTMLElement>(":scope > .toc-toggle");
      if (toggle) {
        toggle.setAttribute("aria-expanded", expanded ? "true" : "false");
      }
    }
  }

  // A non-document active file (Excalidraw, image, PDF, or no file at all)
  // never mounts a <Preview>, so `onTocChange` is never called to clear
  // `hasToc` — without this effect the panel keeps showing the PREVIOUS
  // markdown doc's toc tree (e.g. a stale heading lingering while an
  // Excalidraw file is open) instead of the empty-state message. `document`
  // kinds own `hasToc` through Preview, and `html` pages own it through
  // PaneView's HTML outline. Clear the DOM first, then the flag: the reverse
  // order would show the empty-state phrase over the previous list of titles.
  createEffect(
    () => s.selectedFile(),
    (file) => {
      const kind = file ? fileKind(file.name) : null;
      if (kind === "document" || kind === "html") return;
      if (tocContainerRef) tocContainerRef.textContent = "";
      s.setHasToc(false);
    },
  );

  // Edit-only mode has no mounted Preview to move its #toc into the shared
  // Outline container. Reuse the converter-produced block derived from the
  // active tab so every tab switch replaces the Outline as well.
  createEffect(
    () => ({ mode: s.editorMode(), toc: s.editToc() }),
    ({ mode, toc }) => {
      if (mode !== "edit") return;
      const container = tocContainerRef;
      if (!container) return;
      container.textContent = "";
      if (toc) container.appendChild(toc);
      s.setHasToc(!!toc);
    },
  );

  // Lazily flatten the workspace only while the Quick Open overlay is open.
  // `state.rootsList` is reactive, so the memo refreshes when files are
  // added or roots change underneath an open overlay.
  // MRK-96 (Q5): Quick Open honours the tree's "Show All Files" preference —
  // with it off, list only the file types the tree shows, through the same
  // shared predicate the tree uses (no duplicated extension list).
  const quickOpenFiles = createMemo<IndexedFile[]>(() => {
    if (!props.quickOpenOpen) return [];
    const files = flattenWorkspace(s.rootsList());
    return files.filter((f) => isListedInTree(f.name, s.showAllFiles()));
  });

  // Workspace files + folders for @-mention autocomplete in the chat composer.
  // Folders (including the workspace roots themselves, as `path: ""`) get a
  // trailing "/" label and attach a subtree listing instead of file content.
  // The chat asks for it when a mention starts: it is not kept (MRK-412).
  const mentionFiles = (): AiMentionEntry[] => {
    const roots = s.rootsList();
    // rootLabel disambiguates duplicate names across workspaces — only set
    // (and only rendered) when more than one root is open. Root entries
    // themselves stay identifiable as `path: ""` and carry no hint.
    const rootLabelFor = (rootId: string): string | undefined =>
      roots.length > 1 ? roots.find((r) => r.id === rootId)?.name : undefined;
    const entries: AiMentionEntry[] = flattenWorkspace(roots).map((f) => ({
      kind: "file",
      label: f.name,
      path: f.path,
      rootId: f.rootId,
      rootLabel: rootLabelFor(f.rootId),
    }));
    const walkDirs = (children: readonly FSEntry[], rootId: string): void => {
      for (const entry of children) {
        if (entry.kind !== "directory") continue;
        entries.push({
          kind: "dir",
          label: aiDirectoryContextLabel(entry),
          path: entry.path,
          rootId,
          rootLabel: rootLabelFor(rootId),
        });
        if (entry.children) walkDirs(entry.children, rootId);
      }
    };
    for (const root of roots) {
      entries.push({ kind: "dir", label: `${root.name}/`, path: "", rootId: root.id });
      walkDirs(root.entries, root.id);
    }
    return entries;
  };
  const workspaceOpen = createMemo(() => s.rootsList().length > 0);

  /** "Delete" of a chat, from its tab and from the history: it asks first,
   *  unless there is nothing to lose. */
  async function askDeleteChat(id: string): Promise<void> {
    const find = () => s.aiSessions.allSessions().find((chat) => chat.id === id);
    const chat = find();
    if (!chat) return;
    const field = s.aiSessions.activeId() === id
      ? findInApp<HTMLTextAreaElement>(document, ".ai-panel .ai-composer-input")
      : null;
    if (s.chatHasContent(id) || field?.value.trim()) {
      const confirmed = await confirm({
        title: m.ai_chat_delete_title(),
        description: m.ai_chat_delete_description({ title: chat.title || m.ai_chat_default_title() }),
        confirmLabel: m.ai_chat_delete(),
        variant: "destructive",
      });
      if (!confirmed) {
        // The question held the keyboard; it is gone and nothing closed. What
        // the strip owed the keyboard before the question lands it now (MRK-417).
        restorePanelKeyboard();
        return;
      }
      if (!find()) return;
    }
    s.deleteChat(id);
  }

  /** Focus the chat composer only once NO Kobalte menu remains mounted.
   *  Kobalte keeps the menu (focus containment included) through its exit
   *  animation, so focusing from — or shortly after — a menu item's onSelect
   *  poisons the menu's restore target while the trap is still alive: the
   *  trap pulls focus back, the restore pushes it out, and the UI thread
   *  loops forever. A fixed setTimeout is NOT enough (the animation outlives
   *  it); poll frames until the menu is gone, give up after ~1s. */
  function focusComposerAfterMenusClose(attempt = 0): void {
    if (!findInApp(document, "[role='menu']")) {
      s.focusAiComposer();
      return;
    }
    if (attempt >= 60) return;
    requestAnimationFrame(() => focusComposerAfterMenusClose(attempt + 1));
  }

  // Symbol palette source: parse headings from the active file's editor
  // content, dispatched by extension. Computed lazily — only when the
  // overlay is open. Falls back to empty when no file is selected.
  const symbolHeadings = createMemo<Heading[]>(() => {
    if (!props.symbolPaletteOpen) return [];
    const file = s.selectedFile();
    if (!file) return [];
    return extractHeadings(file.path, s.editorContent());
  });

  // Find-in-Files match selected → open the file via the host's
  // `onLoadFile`. In Edit and in Edit & Preview the active pane's
  // scrollToLine centers the line, as always: the bump is deferred a
  // microtask to give Solid time to flush the file load (which includes a
  // fetch + convert pass) before the editor receives the new content. The
  // scrollToLine setter is attached on the pane by `<PaneView>` itself (so
  // we can address whichever pane is active when the user picked the match).
  // In Preview there is no editor to move (MRK-419): the same pane takes the
  // jump and opens its preview search with the term, which waits for the page
  // of the document — no timer here, the bar is of that document alone.
  function handleFindInFilesSelect(selection: MatchSelection) {
    const entry = s.findEntryByPath(selection.path, selection.rootId);
    if (entry && entry.kind === "file") {
      props.onLoadFile(entry, selection.rootId);
      const target = s.paneManager.activePane() as PaneStore & {
        setFindInFilesJump?: (jump: FindInFilesJump) => void;
      };
      if (fileKind(selection.path) === "document" && target.editorMode() === "preview" && target.setFindInFilesJump) {
        target.setFindInFilesJump(selection);
      } else {
        queueMicrotask(() => {
          setTimeout(() => {
            const pane = s.paneManager.activePane() as PaneStore & {
              setScrollToLine?: (line: number) => void;
            };
            pane.setScrollToLine?.(selection.line);
          }, 0);
        });
      }
    }
    props.onFindInFilesClose?.();
  }

  // Called once, inside the provider of its drags: a tab made anywhere else finds
  // no manager, and nothing says that it cannot be dragged (MRK-428).
  const rightPanelToc = () => (
    <TocPanel
      tocVisible={s.tocVisible()}
      hasRoot={!!props.hasRoot}
      width={s.tocWidth()}
      hasToc={s.hasToc()}
      tocLevels={s.tocLevels()}
      setTocLevels={s.setTocLevels}
      setTocExpanded={setTocExpanded}
      contentRef={(el) => { tocContainerRef = el; }}
      panelRef={(el) => { tocPanelRef = el; }}
      backlinksCount={s.activeBacklinks().length}
      activeTab={s.aiActiveTab()}
      onActiveTabChange={s.setAiActiveTab}
      tabs={s.rightPanelTabs()}
      onNewChat={s.newChat}
      onClose={s.closeRightPanelTab}
      onCloseOthers={s.closeOtherRightPanelTabs}
      onCloseToRight={s.closeRightPanelTabsToRight}
      onCloseAll={s.closeAllRightPanelTabs}
      onTogglePin={s.togglePinRightPanelTab}
      onRenameChat={s.renameChat}
      onExportChat={s.exportChat}
      onArchiveChat={s.archiveChat}
      onDeleteChat={(id) => void askDeleteChat(id)}
      onOpenSpecial={s.openSpecial}
      historySlot={
        <ChatHistoryMenu
          items={s.aiSessions.allSessions()}
          activeId={s.aiSessions.activeId()}
          defaultTitle={(useLocale(), m.ai_chat_default_title())}
          onActivate={s.openChatFromHistory}
          onArchive={s.archiveChat}
          onRestore={s.openChatFromHistory}
          onDelete={askDeleteChat}
          onForkSession={s.forkChat}
        />
      }
      aiSlot={
        <AiPanel
          approval={props.aiApproval}
          store={s.aiSessions.activeStore()}
          focusTrigger={s.aiComposerFocusTrigger()}
          inlineReferenceHost={s.aiInlineReferenceHost}
          providerLabel={props.aiProviderLabel}
          modelGroups={props.aiModelGroups}
          currentModel={props.aiCurrentModel}
          contextLimit={props.aiContextLimit}
          displayText={props.aiDisplayText}
          onSelectModel={props.onSelectAiModel}
          onManageModels={props.onOpenSettings}
          onRefreshModels={props.onRefreshModels}
          refreshableProviders={props.refreshableProviders}
          modelCacheInfo={props.modelCacheInfo}
          contextItems={s.aiContextItems()}
          sentContextItems={s.sentContextItems}
          activeFileContext={s.activeFileContext()}
          onRemoveContext={s.removeAiContext}
          onReorderContext={s.reorderAiContext}
          onDismissActiveFile={s.dismissActiveFileContext}
          mentionFiles={workspaceOpen() ? mentionFiles : undefined}
          slashCommands={props.aiSlashCommands}
          skills={props.aiSkills}
          onMention={(f) => props.onAddFileMention?.(f)}
          onOpenExternal={props.onOpenExternal}
          onNavigateDocument={props.onOpenReplyLink}
          onOpenSettings={props.onOpenSettings}
          onSlashMenuOpen={props.onAiSlashMenuOpen}
          onSkillsMenuOpen={props.onAiSkillsMenuOpen}
          mode={s.aiMode()}
          planItems={s.aiPlan()?.items}
          onClearPlan={s.clearAiPlan}
          onModeChange={s.setAiMode}
          onTogglePlanItem={s.toggleAiPlanItem}
          reasoningEffort={props.aiReasoning}
          reasoningLevels={props.aiReasoningLevels}
          onReasoningEffortChange={(v) => props.onAiReasoningChange?.(v)}
        />
      }
      backlinksSlot={
        <BacklinksList
          entries={s.activeBacklinks().map<BacklinkEntry>(({ path, rootId }) => ({
            path,
            label: path.includes("/")
              ? path.slice(path.lastIndexOf("/") + 1)
              : path,
            rootId,
          }))}
          onSelect={(entry) => {
            if (!entry.rootId) return;
            props.onLoadFile?.(
              { kind: "file", name: entry.label, path: entry.path },
              entry.rootId,
            );
          }}
        />
      }
    />
  );

  return (
    <AppProvider state={props.state}>
      <Toaster />
      <ConfirmDialog />
      <QuickOpen
        open={!!props.quickOpenOpen}
        files={quickOpenFiles()}
        recents={props.quickOpenRecents}
        noFolder={!props.hasRoot}
        onOpenFolder={props.onOpenFolder}
        onSelect={(file) => props.onQuickOpenSelect?.(file)}
        onClose={() => props.onQuickOpenClose?.()}
      />
      <ShortcutsHelp
        open={!!props.shortcutsHelpOpen}
        onClose={() => props.onShortcutsHelpClose?.()}
      />
      <SelectionPopover
        info={s.selectionPopover()}
        anchor={selectionAnchor}
        onAddToChat={s.addSelectionContextFromPopover}
        onDismiss={dismissSelection}
      />
      <Show when={props.settingsOpen}>
        <SettingsDialog
          open={!!props.settingsOpen}
          sectionRequest={props.settingsSectionRequest}
          onSectionShown={() => props.onSettingsSectionShown?.()}
          onClose={() => props.onSettingsClose?.()}
          aiProviders={props.aiProviders ?? []}
          maskedApiKeys={props.aiMaskedApiKeys ?? {}}
          selectedModel={props.aiSelectedModel ?? null}
          allModels={props.aiAllModels ?? []}
          hiddenModels={props.aiHiddenModels ?? []}
          onToggleModel={(ref) => props.onToggleModel?.(ref)}
          indexingTier={props.indexingTier ?? "lite"}
          onTierChange={(t) => props.onIndexingTierChange?.(t)}
          embeddingModelGroups={props.aiEmbeddingModelGroups ?? []}
          embeddingSelectedModel={props.aiEmbeddingSelectedModel ?? null}
          onSelectEmbeddingModel={(ref) => props.onSelectAiEmbeddingModel?.(ref)}
          embeddingCapable={props.aiEmbeddingCapable ?? false}
          onListModels={(id, key) =>
            props.onListModels?.(id, key) ?? Promise.resolve([])
          }
          onSaveProvider={(o) => props.onSaveAiProvider?.(o)}
          onSaveCustomProvider={(i) => props.onSaveCustomProvider?.(i)}
          onConnectProvider={(i) => props.onConnectProvider?.(i)}
          onRemoveProvider={(ids) => props.onRemoveProvider?.(ids)}
          onRefreshModels={(ids) => props.onRefreshModels?.(ids)}
          refreshableProviders={props.refreshableProviders ?? []}
          modelCacheInfo={props.modelCacheInfo}
          mcpServers={props.mcpServers ?? []}
          mcpServerMaskSecrets={props.mcpServerMaskSecrets}
          onSetMcpServerMaskSecrets={props.onSetMcpServerMaskSecrets}
          skills={props.skills ?? []}
          onSaveMcpServer={(s) => props.onSaveMcpServer?.(s)}
          onRemoveMcpServer={(id) => props.onRemoveMcpServer?.(id)}
          onToggleMcpServer={(id, enabled) => props.onToggleMcpServer?.(id, enabled)}
          onAuthorizeMcpServer={(id) => props.onAuthorizeMcpServer?.(id)}
          onApproveMcpServer={(id) => props.onApproveMcpServer?.(id)}
          onDenyMcpServer={(id) => props.onDenyMcpServer?.(id)}
          onRevokeMcpServer={(id) => props.onRevokeMcpServer?.(id)}
          importOpenCodeMcps={props.importOpenCodeMcps}
          onImportOpenCodeMcpsChange={(on) => props.onImportOpenCodeMcpsChange?.(on)}
          aiStreaming={props.aiStreaming ?? false}
          onAiStreamingChange={(v) => props.onAiStreamingChange?.(v)}
          appVersion={props.aboutVersion}
          themeMode={s.themeMode()}
          onThemeChange={s.handleThemeChange}
          fontFamily={s.fontPrefs().fontFamily}
          fontSize={s.fontPrefs().fontSize}
          onFontPrefsChange={(p) => s.handleFontPrefsChange(p)}
          wrapText={s.wrapText()}
          onWrapTextChange={(v) => s.handleWrapTextChange(v)}
          showLineNumbers={s.showLineNumbers()}
          onLineNumbersChange={(v) => s.handleLineNumbersChange(v)}
          showInvisibles={s.showInvisibles()}
          onShowInvisiblesChange={(v) => s.handleShowInvisiblesChange(v)}
          syncScroll={s.syncScroll()}
          onSyncScrollChange={(v) => s.handleSyncScrollChange(v)}
          indentMode={s.indentMode()}
          onIndentModeChange={(v) => s.handleIndentModeChange(v)}
          indentSize={s.indentSize()}
          onIndentSizeChange={(v) => s.handleIndentSizeChange(v)}
          showTrayIcon={props.showTrayIcon}
          onShowTrayIconChange={props.onShowTrayIconChange}
          onShowReleaseNotes={props.onReleaseNotes}
          onOpenExternal={props.onOpenExternal}
        />
      </Show>
      <Show when={props.aboutVersion}>
        <AboutDialog
          open={!!props.aboutOpen}
          version={props.aboutVersion!}
          commit={props.aboutCommit}
          onClose={() => props.onAboutClose?.()}
        />
      </Show>
      <CommandPalette
        open={!!props.commandPaletteOpen}
        commands={props.commandCatalog ?? []}
        onClose={() => props.onCommandPaletteClose?.()}
      />
      <SymbolPalette
        open={!!props.symbolPaletteOpen}
        headings={symbolHeadings()}
        noDocument={!s.selectedFile()}
        // The folder brings no document to the screen, so this panel would have
        // nothing to show: it closes. The searches stay, with the new files.
        onOpenFolder={props.hasRoot || !props.onOpenFolder ? undefined : () => {
          props.onSymbolPaletteClose?.();
          props.onOpenFolder?.();
        }}
        onSelect={(heading) => {
          // Route to the active pane's scrollToLine setter (attached
          // by its <PaneView> instance). Mutating the pane signal
          // re-tracks the editor effect even when the same line is
          // jumped to twice in a row.
          const pane = s.paneManager.activePane() as PaneStore & {
            setScrollToLine?: (line: number) => void;
          };
          pane.setScrollToLine?.(heading.line);
          props.onSymbolPaletteClose?.();
        }}
        onClose={() => props.onSymbolPaletteClose?.()}
      />
      <WorkspaceSymbolPalette
        open={!!props.workspaceSymbolPaletteOpen}
        symbols={props.workspaceSymbols ?? []}
        noFolder={!props.hasRoot}
        onOpenFolder={props.onOpenFolder}
        onSelect={(symbol) => {
          // Open the file in the active pane (load-in-active-tab
          // semantics — single-click style).
          props.onLoadFile?.(
            { kind: "file", name: symbol.fileName, path: symbol.path },
            symbol.rootId,
          );
          // Two-pronged scroll: editor jumps by line (works in
          // edit/split modes), preview jumps by heading text after
          // the html renders (works in preview/split modes).
          // setPendingHeadingText is read in Preview's afterSwap;
          // setScrollToLine is consumed by the PaneView wiring.
          s.setPendingHeadingText(symbol.heading.text);
          queueMicrotask(() => {
            const pane = s.paneManager.activePane() as PaneStore & {
              setScrollToLine?: (line: number) => void;
            };
            pane.setScrollToLine?.(symbol.heading.line);
          });
          props.onWorkspaceSymbolPaletteClose?.();
        }}
        onClose={() => props.onWorkspaceSymbolPaletteClose?.()}
      />
      <FindInFiles
        open={!!props.findInFilesOpen}
        rootId={props.hasRoot ? s.selectedRootId() : null}
        noFolder={!props.hasRoot}
        onOpenFolder={props.onOpenFolder}
        search={props.findInFilesSearch ?? (() => Promise.resolve([]))}
        onSelect={handleFindInFilesSelect}
        onClose={() => props.onFindInFilesClose?.()}
      />
      <div
        class={["app", {
          "drag-over": s.dragOver(),
          "window-frame-toolbar": !!props.windowFrameToolbar,
          // Reader / Zen mode — drives the chrome-collapsing rules
          // in `index.css`. The `<Show>` blocks below for sidebar /
          // TOC stay reactive; this class shortcuts the visual
          // hide without unmounting heavy subtrees so toggling is
          // instant.
          "reader-mode": s.readerMode(),
        }]}
        
        ref={appRef}
        onDragOver={props.onDragOver}
        onDragLeave={props.onDragLeave}
        onDrop={props.onDrop}
      >
        <Show when={props.showToolbar || props.showWindowControls}>
          <Toolbar
            minimal={!props.showToolbar && !!props.showWindowControls}
            canGoBack={s.canGoBack()}
            canGoForward={s.canGoForward()}
            // Not `editorMode`, which answers Preview while the file is read (MRK-444).
            editorMode={s.toolbarEditorMode()}
            hasFile={s.hasFile()}
            hasRoot={props.hasRoot}
            onCheckForUpdates={props.onCheckForUpdates}
            onOpenSettings={props.onOpenSettings}
            isSplit={visiblePanes().length > 1}
            onToggleSplit={
              props.enableSplit === false
                ? undefined
                : props.onToggleSplit ?? (() => {
                    if (s.paneManager.panes().length > 1) {
                      s.paneManager.collapseRightPane();
                      return;
                    }
                    // MRK-207: the new pane shows the document of the pane in use,
                    // opened through `onLoadFile` as a click in the tree would open
                    // it there. A draft has no file and an empty tab has nothing to
                    // show: with them the new pane stays empty, as before.
                    const source = s.paneManager.activePane();
                    const file = source.selectedFile();
                    const rootId = source.selectedRootId();
                    const tab = source.tabs.getActiveTab();
                    const openable = file?.kind === "file" && !!file.path && !!rootId
                      && !file.path.startsWith("scratch://")
                      && tab !== undefined && !tab.needsLoad && tab.filePath === file.path;
                    s.paneManager.splitFromActive();
                    if (openable) props.onLoadFile(file!, rootId!);
                  })
            }
            supportsPreview={s.canPreview()}
            supportsEdit={s.canEdit()}
            inWindowFrame={!!props.windowFrameToolbar}
            controlsOnLeft={!!props.showWindowControls}
            recentFiles={s.recentFiles()}
            recentFolders={s.recentFolders()}
            showEditorTabs={props.showEditorTabs}
            showNavButtons={props.showNavButtons}
            showRecentHistory={!!props.showRecentHistory}
            sidebarVisible={s.sidebarVisible()}
            closeBehavior={props.showCloseBehaviorToggle ? s.closeBehavior() : undefined}
            showTrayIcon={props.showTrayIcon}
            // MRK-416: pressed only when the outline is the tab in front —
            // an open panel showing the chat or the references is not the
            // state this button says it puts on the screen. With no folder
            // open the panel is not on the screen at all.
            tocOutlineActive={!!props.hasRoot && s.tocVisible() && s.aiActiveTab() === "toc"}
            onEditorModeChange={(m) => s.setEditorMode(m)}
            onExportPdf={props.showPdfExport !== false ? s.handleExportPdf : undefined}
            exportSavesCopy={s.exportSavesCopy()}
            onSave={props.onSave}
            canSave={props.canSave !== false}
            onGoBack={props.onGoBack}
            onGoForward={props.onGoForward}
            onOpenFolder={props.onOpenFolder}
            onOpenRecentFile={props.onOpenRecentFile}
            onOpenRecentFolder={props.onOpenRecentFolder}
            onCloseBehaviorChange={
              props.showCloseBehaviorToggle ? s.handleCloseBehaviorChange : undefined
            }
            onToggleSidebar={() => s.setSidebarVisible((v) => !v)}
            onToggleToc={() => toggleTocPanel(s)}
            onReload={props.onReload}
            onCopySource={props.onCopySource}
            onCopyContent={props.onCopyContent}
            onWindowDragStart={props.onWindowDragStart}
            onWindowTitleDoubleClick={props.onWindowTitleDoubleClick}
          />
        </Show>
        <div class="main">
          <Show when={props.showSidebar}>
            <aside class="sidebar" style={{ width: `${s.sidebarWidth()}px` }}>
              <FileTree
                showItemMenu={props.showFileTreeItemMenu}
                roots={s.rootsList()}
                expansion={fileTreeExpansion}
                view={fileTreeView}
                selectedPath={s.selectedFile()?.path ?? null}
                selectedRootId={openRootId()}
                showHiddenEntries={s.showHiddenEntries()}
                showAllDirs={s.showAllDirs()}
                showAllFiles={s.showAllFiles()}
                respectGitignore={s.respectGitignore()}
                onCloseRoot={props.onCloseRoot}
                onOpenFolder={props.onOpenFolder}
                onCloseAllWorkspaces={props.onCloseAllWorkspaces}
                onCopyPath={props.onCopyPath}
                onRevealInFileManager={props.onRevealInFileManager}
                onOpenInDefaultApp={props.onOpenInDefaultApp
                  ? (entry, rootId) => props.onOpenInDefaultApp!({ path: entry.path, rootId })
                  : undefined}
                onRename={props.onRename}
                onDelete={props.onDelete}
                onCreate={props.onCreate}
                onMove={props.onMove}
                onCopy={props.onCopy}
                onReorderRoots={props.onReorderRoots}
                onSelect={(entry, rootId) => {
                  // MRK-66: a plain tree click on the open file itself is
                  // the only gesture that re-shows the dismissed active-file
                  // chip (owner decision 2026-12-16). Do it before the load:
                  // the loader short-circuits on the same file (and for an
                  // open .excalidraw never reaches the history push), so the
                  // click leaves no other AppState trace of itself.
                  if (entry.path === s.selectedFile()?.path && rootId === (openRootId() ?? rootId)) {
                    s.reshowActiveFileContext();
                  }
                  props.onLoadFile(entry, rootId);
                }}
                onOpenInNewTab={props.onOpenInNewTab}
                onAddToChat={(entry, rootId) => {
                  // Registers a context chip; front the chat so the chip is seen.
                  const isDir = entry.kind === "directory";
                  props.onAddFileMention?.({
                    ...(isDir ? { kind: "dir" } : {}),
                    label: isDir ? aiDirectoryContextLabel(entry) : entry.name,
                    path: entry.path,
                    rootId,
                  });
                  focusComposerAfterMenusClose();
                }}
                onDoubleClickFile={props.onDoubleClickFile}
                onToggleRootCollapsed={(id) => s.toggleRootCollapsed(id)}
                onToggleShowHiddenEntries={props.onToggleShowHiddenEntries
                  ? () => {
                    const next = !s.showHiddenEntries();
                    s.setShowHiddenEntries(next);
                    void props.onToggleShowHiddenEntries?.(next);
                  }
                  : undefined}
                onToggleRespectGitignore={props.onToggleRespectGitignore
                  ? () => {
                    const next = !s.respectGitignore();
                    s.handleRespectGitignoreChange(next);
                    void props.onToggleRespectGitignore?.(next);
                  }
                  : undefined}
                onToggleShowAllDirs={() => s.setShowAllDirs((v) => !v)}
                onToggleShowAllFiles={() => s.setShowAllFiles((v) => !v)}
                onOpenUnreadFolder={props.onOpenUnreadFolder}
                onCollapseOnDemand={props.onCollapseOnDemand}
              />
            </aside>
            <div class="resize-handle" onDblClick={s.onResizeReset} onMouseDown={(e) => s.onResizeStart(e, appRef)} />
          </Show>
          <div class="content-area">
            <DragDropProvider onDragEnd={handleTabDragEnd}>
              <div class="panes-container" ref={panesContainerRef}>
                <For each={visiblePanes()}>
                  {(pane, i) => (
                    <>
                      <Show when={i() > 0}>
                        <PaneSplitter
                          ratio={s.paneManager.splitRatio()}
                          container={() => panesContainerRef}
                          onResize={s.paneManager.setSplitRatio}
                        />
                      </Show>
                      <PaneView
                        pane={pane}
                        paneIndex={i()}
                        isActive={
                          // The active-pane border accent only makes
                          // sense when there is something to
                          // distinguish from. With a single visible
                          // pane there is no "other" to point at — the
                          // 2px primary stripe just creates an empty
                          // bar at the top (visible in the extension's
                          // ~600px window). Restrict the active flag to
                          // multi-pane layouts.
                          visiblePanes().length > 1 &&
                          i() === s.paneManager.activePaneIndex()
                        }
                        state={s}
                        flexBasis={paneFlexBasis(i(), visiblePanes().length, s.paneManager.splitRatio())}
                        tocContainer={
                          // Only one pane mounts its TOC into the
                          // shared aside.toc-panel — otherwise two
                          // Previews race over the same DOM node.
                          // With a single visible pane that's pane 0;
                          // with two panes that's whichever is active.
                          (visiblePanes().length === 1
                            ? i() === 0
                            : i() === s.paneManager.activePaneIndex())
                            ? tocContainerRef
                            : undefined
                        }
                        showToolbar={props.showToolbar}
                        showEditorTabs={props.showEditorTabs}
                        showRecentHistory={props.showRecentHistory}
                        hasRoot={props.hasRoot}
                        contentWrapper={props.contentWrapper}
                        resolveImageSrc={props.resolveImageSrc}
                        resolveMediaSrc={props.resolveMediaSrc}
                        resolveFileSrc={props.resolveFileSrc}
                        resolveFileBlob={props.resolveFileBlob}
                        renderExcalidraw={props.renderExcalidraw}
                        htmlPreviewHost={props.htmlPreviewHost}
                        onLoadFile={props.onLoadFile}
                        onOpenInNewTab={props.onOpenInNewTab}
                        onActivateTab={props.onActivateTab}
                        onCloseTab={props.onCloseTab}
                        onNewTab={props.onNewTab}
                        onCloseOthers={props.onCloseOthers}
                        onCloseToRight={props.onCloseToRight}
                        onCloseAll={props.onCloseAll}
                        onMoveTab={
                          props.enableSplit === false ? undefined : props.onMoveTab
                        }
                        moveTabLabel={
                          s.paneManager.panes().length > 1
                            ? (useLocale(), m.tree_move_to_other_pane())
                            : (useLocale(), m.tree_open_in_split_pane())
                        }
                        onOpenFolder={props.onOpenFolder}
                        onOpenRecentFile={props.onOpenRecentFile}
                        onOpenRecentFolder={props.onOpenRecentFolder}
                        onWindowDragStart={props.onWindowDragStart}
                        onNavigate={props.onNavigate}
                        onUnresolvedFragment={props.onUnresolvedFragment}
                        onOpenExternal={props.onOpenExternal}
                        onOpenInDefaultApp={props.onOpenInDefaultApp
                          ? (path, rootId) => props.onOpenInDefaultApp!({ path, rootId })
                          : undefined}
                        onRevealInFileManager={props.onRevealInFileManager}
                        onShowShortcutsHelp={props.onShortcutsHelpOpen}
                        onActivate={() => s.paneManager.setActivePane(i())}
                      />
                    </>
                  )}
                </For>
              </div>
              <DragOverlay>
                {(draggable) => {
                  const parsed = draggable ? fromTabDndId(draggable.id) : null;
                  if (!parsed) return null;
                  const sourcePane = s.paneManager.panes()[parsed.paneIndex];
                  const tab = sourcePane?.tabs.getTab(parsed.tabId);
                  return (
                    <div class="tab-bar-item tab-bar-item-active tab-bar-drag-overlay">
                      <span class="tab-bar-item-name">{tab ? (useLocale(), tabTitle(tab)) : ""}</span>
                    </div>
                  );
                }}
              </DragOverlay>
            </DragDropProvider>
          </div>
          <Show when={s.tocVisible() && !!props.hasRoot}>
            <div
              class="resize-handle resize-handle-toc"
              onDblClick={s.onTocResizeReset}
              onMouseDown={(e) => s.onTocResizeStart(e, appRef)}
            />
          </Show>
          {/* The rp strip's tab DnD rides a SEPARATE provider (same handler):
              rp-tab drags stay out of the editor-tab/pane context entirely,
              so cross-surface drops are impossible by construction. */}
          <DragDropProvider onDragEnd={handleTabDragEnd}>
            {rightPanelToc()}
            <DragOverlay>
              {(draggable) => {
                const encoded = draggable ? fromRpTabDndId(draggable.id) : null;
                if (encoded === null) return null;
                const tab = s
                  .rightPanelTabs()
                  .find((t) => (t.kind === "chat" ? `chat:${t.id}` : t.id) === encoded);
                if (!tab) return null;
                const label =
                  tab.kind === "toc"
                    ? (useLocale(), m.toc_tab_outline())
                    : tab.kind === "backlinks"
                      ? (useLocale(), m.toc_tab_references())
                      : tab.title || (useLocale(), m.ai_chat_default_title());
                return (
                  <div class="rp-tab rp-tab-active rp-tab-drag-overlay">
                    <span class="rp-tab-name">{label}</span>
                  </div>
                );
              }}
            </DragOverlay>
          </DragDropProvider>
        </div>
        <Show when={props.showToolbar && (props.toolbarRootName || props.toolbarFilePath)}>
          <footer class="status-bar no-print">
            <span class="status-breadcrumb">
              <Show when={props.toolbarRootName}>
                <span class="status-root">{props.toolbarRootName}</span>
              </Show>
              <Show when={props.toolbarFilePath}>
                <Show when={props.toolbarRootName}>
                  <span class="status-sep">/</span>
                </Show>
                <span class="status-file">{props.toolbarFilePath}</span>
              </Show>
            </span>
            <Show when={s.hasFile() && s.readingMetrics().words > 0}>
              <span class="status-metrics">
                <span class="status-words">
                  {(useLocale(), s.readingMetrics().words === 1
                    ? m.status_words_one()
                    : m.status_words({ count: s.readingMetrics().words.toLocaleString() }))}
                </span>
                <Show when={s.readingTimeLabel()}>
                  <span class="status-sep">·</span>
                  <span class="status-reading-time">{s.readingTimeLabel()}</span>
                </Show>
              </span>
            </Show>
          </footer>
        </Show>
      </div>
    </AppProvider>
  );
}
