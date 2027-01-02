import { Show, createEffect, createMemo, createSignal, onCleanup, onSettled, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";
import { EditorView } from "@codemirror/view";
import { useDroppable } from "../lib/dnd/index.ts";
import type { TabState } from "@markdraw/core/tabs.ts";
import type { FSEntry } from "@markdraw/core/types.ts";
import { fileKind, fileManagerLabel, UNSUPPORTED_CONTENT, visiblePath } from "@markdraw/core/utils.ts";
import { htmlPageOutline } from "../lib/html-fragment.ts";
import type { MediaRoute } from "../lib/document-media.ts";
import { setStoredTableWrap } from "@markdraw/core/editor-prefs.ts";
import * as m from "@markdraw/i18n";
import { useLocale } from "@markdraw/i18n/solid";
import type { RecentFile } from "@markdraw/core/recent-files.ts";
import type { RecentFolder } from "@markdraw/core/recent-folders.ts";
import type { FavoriteFile } from "@markdraw/core/favorites.ts";
import { effectivePaneEditorMode, type AppState, type FragmentSource } from "../composables/create-app-state.ts";
import type { EditorHistory } from "../composables/create-editor-history-store.ts";
import type { FocusablePane } from "./pane-focus.ts";
import { moveFocus, viewerOnScreen } from "./palette-focus.tsx";
import { documentRootId, type PaneStore } from "../composables/create-pane-store.ts";
import type { FindInFilesJump } from "../composables/create-search-state.ts";
import type { TabScrollPositions, TabStore } from "../composables/create-tab-store.ts";
import { closestInApp, findInApp } from "../lib/app-elements.ts";
import { setMediaFailed } from "../lib/failed-media.ts";
import { ContentToolbar } from "./content-toolbar.tsx";
import { Editor, type EditorApi } from "./editor.tsx";
import { anchorFromCoords, anchorFromRange, onEscapeLeft, type SelectionAnchor } from "./selection-popover.tsx";
import { EditorToolbar } from "./editor-toolbar.tsx";
import { EmptyState } from "./empty-state.tsx";
import { MediaViewer, type MediaViewReader } from "./media-viewer.tsx";
import { PaneNotice } from "./pane-notice.tsx";
import { Preview } from "./preview.tsx";
import { HtmlPreview } from "./html-preview.tsx";
import { TabBar } from "./tab-bar.tsx";
import { Button } from "./ui/button.tsx";

/** Build the dnd id for the pane-level drop zone. Tabs from a different
 *  pane that drop here trigger a move (no exact tab target needed —
 *  empty panes still receive). */
export function toPaneDropDndId(paneIndex: number): string {
  return `pane::${paneIndex}`;
}

export function fromPaneDropDndId(dndId: unknown): number | null {
  if (typeof dndId !== "string" || !dndId.startsWith("pane::")) return null;
  const parsed = Number(dndId.slice("pane::".length));
  return Number.isInteger(parsed) ? parsed : null;
}

export function capturePreviewScroll(article: HTMLElement, content: HTMLElement): TabScrollPositions {
  const blocks = Array.from(article.children);
  const scrollTop = content.scrollTop;
  if (blocks.length === 0) {
    return { previewScrollTop: scrollTop, previewScrollAnchor: null };
  }
  const contentTop = content.getBoundingClientRect().top;
  let blockIndex = blocks.findIndex((block) => block.getBoundingClientRect().bottom > contentTop + 1);
  if (blockIndex < 0) blockIndex = blocks.length - 1;
  return {
    previewScrollTop: scrollTop,
    previewScrollAnchor: {
      blockIndex,
      offset: blocks[blockIndex]!.getBoundingClientRect().top - contentTop,
    },
  };
}

/** What the canvas of a drawing tells the pane that shows it. */
export interface DrawingEvents {
  /** The person changed the drawing. */
  onEdit: () => void;
  /** The file was opened as a drawing. */
  onOpened: () => void;
  /** The file could not be opened as a drawing. */
  onOpenFailed: () => void;
}

export interface PaneViewProps {
  /** The pane this view is bound to. All per-document signals
   *  (editorMode, selectedFile, html, editorContent, …) are read
   *  from THIS pane, NOT from the proxy on AppState. */
  pane: PaneStore;
  /** True when this pane is the focused one. Drives the active visual
   *  border and routes Enter / shortcuts. */
  isActive: boolean;
  /** Index in `paneManager.panes()`. Used to build a stable
   *  data-pane-index attribute for E2E tests. */
  paneIndex: number;
  /** Global app state — read for theme/fonts/UI prefs and shared
   *  callbacks. NEVER use it for per-doc fields (those should come
   *  from `pane`). */
  state: AppState;
  /** Width fraction (0..1). Caller computes from splitRatio. */
  flexBasis?: number;
  /** Called on mousedown anywhere inside the pane so the host can
   *  flip `paneManager.setActivePane`. */
  onActivate?: () => void;
  // ── Pass-through props (mirror AppShellProps subset) ─────────────────
  showToolbar?: boolean;
  showEditorTabs?: boolean;
  showRecentHistory?: boolean;
  hasRoot?: boolean;
  recentFiles?: RecentFile[];
  recentFolders?: RecentFolder[];
  favorites?: FavoriteFile[];
  contentWrapper?: (content: JSX.Element) => JSX.Element;
  /** The pane is the one that shows the document, which can be the one without focus. */
  resolveImageSrc?: (src: string, pane: PaneStore) => string | Promise<string | null> | null;
  /** What can play the audio and video of the document; see `lib/document-media.ts`. */
  resolveMediaSrc?: (src: string, pane: PaneStore) => MediaRoute | null;
  /** Resolve a workspace-relative file path into an asset URL the webview
   *  can load (desktop via `convertFileSrc`). Used by the media viewer to
   *  display images/PDFs. Returns null when the host can't resolve it. */
  resolveFileSrc?: (rootId: string, relativePath: string) => string | null;
  /** Blob fallback for the media viewer when `resolveFileSrc` yields null for a
   *  file the host can still read (desktop: dot-folder files via a confined
   *  byte read). Returns null when the host has no such route. */
  resolveFileBlob?: (rootId: string, relativePath: string) => (() => Promise<Blob>) | null;
  /** Desktop-only: render the embedded Excalidraw editor for a `.excalidraw`
   *  file. The extension leaves this undefined, so it never shows the editor. */
  renderExcalidraw?: (file: FSEntry, rootId: string, events: DrawingEvents) => JSX.Element;
  /** Desktop-only: serve an HTML file's directory (SPA) or its workspace folder
   *  (relative document) as an isolated origin — see HtmlPreviewFolderRoot.
   *  Undefined (web/extension) → the srcdoc fallback (relative paths only). */
  htmlPreviewHost?: {
    /** Platform-correct origin the entry document is served from (WebView2
     *  serves custom schemes as http://<scheme>.localhost — see
     *  HtmlPreviewFolderRoot). */
    docOrigin: (token: string) => string;
    /** The path of an open folder. */
    rootPath?: (rootId: string) => string | undefined;
    register: (rootId: string, fileRelPath: string) => Promise<{ token: string; entryRel: string; ownRoot: boolean } | null>;
    setOverlay: (token: string, relPath: string, content: string) => void | Promise<void>;
    clearOverlay: (token: string, relPath: string) => void | Promise<void>;
  };
  onLoadFile?: (entry: FSEntry, rootId: string) => void;
  onOpenInNewTab?: (entry: FSEntry, rootId: string) => void;
  onActivateTab?: (tabId: string, paneIndex: number) => void;
  onCloseTab?: (tabId: string, paneIndex: number) => void;
  onNewTab?: (paneIndex: number) => void;
  /** MRK-131: bulk close handlers the host wires to its ask-before-discarding
   *  gesture (tab-bar.tsx documents the fallback when they are missing).
   *  Passed straight through to the pane's TabBar. */
  onCloseOthers?: (tabId: string, paneIndex: number) => void;
  onCloseToRight?: (tabId: string, paneIndex: number) => void;
  onCloseAll?: (paneIndex: number) => void;
  /** Move the given tab from this pane to the other one. The host
   *  resolves which pane is "other" (and may auto-split if there's
   *  currently only one pane). Hidden when undefined. */
  onMoveTab?: (tabId: string, fromPaneIndex: number) => void;
  moveTabLabel?: string;
  /** Where the Preview should mount its TOC. AppShell hosts a single
   *  shared <aside class="toc-panel"> and only the active pane gets
   *  the ref — otherwise two Previews would fight over the same DOM
   *  target. Pass undefined for non-active panes. */
  tocContainer?: HTMLElement;
  onOpenFolder?: () => void;
  onOpenRecentFile?: (recentFile: RecentFile) => void | Promise<void>;
  onOpenRecentFolder?: (path: string) => void | Promise<void>;
  onWindowDragStart?: (event?: MouseEvent) => void | Promise<void>;
  onNavigate?: (path: string, fragment?: string | null) => void;
  // Keep the id argument for AppShell's existing callback signature.
  onUnresolvedFragment?: (id: string, source: FragmentSource) => void;
  onOpenExternal?: (url: string) => void;
  /** Open a file in the program of the system (desktop-only). The pane
   *  passes the document's folder, so a link from the preview resolves
   *  from where the document lives. */
  onOpenInDefaultApp?: (path: string, rootId?: string) => void | Promise<void>;
  /** Desktop-only: reveal a file in the OS file manager. */
  onRevealInFileManager?: (entry: FSEntry, rootId: string) => void | Promise<void>;
  /** Called when the EmptyState's discoverability ghost button is
   *  clicked. The host opens the shortcuts modal — same handler as
   *  Cmd+/. Hidden when omitted. */
  onShowShortcutsHelp?: () => void;
}

/**
 * Renders a single pane's tab bar + editor + preview. Multiple
 * `<PaneView>` instances coexist for split mode; each one binds to
 * its own `PaneStore` so they can show different files, different
 * editor modes, and independent scroll positions simultaneously.
 *
 * The split-internal sync (editor↔preview scroll) happens within a
 * pane via the local sync signals. Cross-pane sync is intentionally
 * out of scope for the MVP.
 */
export function PaneView(props: PaneViewProps) {
  const pane = () => props.pane;
  const s = props.state;
  const editorMode = createMemo(() => effectivePaneEditorMode(pane()));
  // MRK-126: per-tab undo history — this pane's bound handle of the AppState
  // store. Key = (pane, tab id): the Editor saves/restores a document's
  // serialized state under the active tab id, so a history never crosses
  // panes or twins. The handle is created once per PaneView instance and is
  // stateless; the Editor calls it untracked.
  const editorHistory: EditorHistory = {
    save: (tabId, entry) => s.saveEditorHistory(pane(), tabId, entry),
    load: (tabId) => s.loadEditorHistory(pane(), tabId),
    drop: (tabId) => s.dropEditorHistory(pane(), tabId),
  };
  /** What this pane can say about the live position of its selection. */
  type PaneWithAnchor = PaneStore & {
    editorApi?: EditorApi;
    selectionAnchor?: (info: NonNullable<ReturnType<AppState["selectionPopover"]>>) => SelectionAnchor | null;
  };
  let shownSelection: ReturnType<AppState["selectionPopover"]> = null;
  const onSelectionPopover = (raw: typeof shownSelection, from: "editor" | "preview") => {
    const current = untrack(s.selectionPopover);
    // A pane no longer in use takes away only the button of its own text. The
    // manager knows which one is in use; `isActive` is false with one pane alone.
    const isInUse = untrack(() => s.paneManager.activePane() === pane());
    if (raw) {
      if (!isInUse) return;
      const info = { ...raw, doc: s.selectionDocOf(pane()) };
      shownSelection = info;
      // Another pane can have shown its own after this one.
      (pane() as PaneWithAnchor).selectionAnchor = (at) => at !== info ? null
        : from === "preview"
          ? anchorFromRange(livePreviewRange(), previewPanelRef?.querySelector(".content") ?? previewPanelRef, at)
          : anchorFromCoords("to" in at ? (pane() as PaneWithAnchor).editorApi?.coordsAtPos(at.to) : null,
            editorPanelRef?.querySelector(".editor-container") ?? editorPanelRef, at);
      s.setSelectionPopover(info);
      return;
    }
    // A place that loses its text takes away only the button it showed: another
    // selection (in the preview after the editor, or in the other pane) stays.
    if (!shownSelection || current !== shownSelection) return;
    if (("source" in shownSelection ? "preview" : "editor") !== from) return;
    shownSelection = null;
    (pane() as PaneWithAnchor).selectionAnchor = undefined;
    s.setSelectionPopover(null);
  };
  const livePreviewRange = (): Range | null => {
    const sel = typeof window === "undefined" ? null : window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
    const range = sel.getRangeAt(0);
    return previewPanelRef?.contains(range.endContainer) ? range : null;
  };
  // The editor stays mounted behind the preview, with its selection.
  createEffect(editorMode, (mode) => {
    if (mode === "preview" && shownSelection && !("source" in shownSelection)) onSelectionPopover(null, "editor");
  });

  // A closed pane's id is reused by the next split (`pane-1` again): drop its
  // anchor requests when this pane leaves the layout, so the new pane never
  // inherits them. A pane that only remounts (still listed) keeps its own.
  onCleanup(() => {
    if (shownSelection && untrack(s.selectionPopover) === shownSelection) {
      shownSelection = null;
      (pane() as PaneWithAnchor).selectionAnchor = undefined;
      s.setSelectionPopover(null);
    }
    const closing = pane();
    const listed = s.paneManager ? untrack(s.paneManager.panes) : [closing];
    if (!listed.includes(closing)) s.setPendingHtmlNavigation(closing.paneId, null);
  });
  // The document's folder, not the one selected in the tree. A memo: the root
  // is read from the tab list, which changes on every tab update, and what
  // renders below (the Excalidraw frame, the HTML host, the media blob) must
  // only start again when the document's folder really changes.
  const docRootId = createMemo(() => documentRootId(pane()));
  const matchesPane = (target: { rootId: string; path: string }) =>
    docRootId() === target.rootId && pane().selectedFile()?.path === target.path;
  const notice = createMemo(() => s.documentNotice?.(pane()) ?? null);
  // Two panes can say the same words about one document: screen readers hear the
  // first one. Another reason, or another document, is heard too.
  const announcesNotice = createMemo(() => {
    const rootId = docRootId();
    const path = pane().selectedFile()?.path;
    const text = notice()?.text();
    const first = s.paneManager.panes().find((other) =>
      other.selectedFile()?.path === path && documentRootId(other) === rootId
      && s.documentNotice(other)?.text() === text);
    return first === undefined || first === pane();
  });
  /** The button that had the focus is gone: back to the text, unless the focus
   *  already went somewhere else. */
  function focusText() {
    queueMicrotask(() => {
      const panels = contentPanelsRef;
      const active = panels?.ownerDocument.activeElement;
      if (!panels?.isConnected || (active && active !== panels.ownerDocument.body)) return;
      if (editorPanelRef?.isConnected && untrack(editorMode) !== "preview") {
        (pane() as PaneStore & { editorApi?: EditorApi }).editorApi?.focus();
        return;
      }
      const text = previewPanelRef?.querySelector<HTMLElement>(".content");
      if (!text) return;
      text.tabIndex = -1;
      text.focus({ preventScroll: true });
    });
  }
  const isReading = () => pane().loading() || !!pane().tabs.getActiveTab?.()?.needsLoad;
  /** What the area of the document says it shows: the file's name, or that the
   *  pane is empty. The `document` role is only on what takes the keyboard, so
   *  a screen reader says the name once. */
  function documentLabel(): string {
    return pane().selectedFile()?.name ?? (useLocale(), m.pane_document_empty());
  }
  /** With a text preview in the pane, its scroll container (`.content`) is
   *  what takes the keyboard; without one, it is `.content-panels` itself. */
  const hasTextPreview = () =>
    !isMedia() && !isExcalidraw() && !isUnsupported() && editorMode() !== "edit";
  /** The keyboard came while the document was still on its way. */
  let focusWaits = false;
  /** Where the keyboard goes in this pane: the editor on the screen, else the
   *  document, else the pane itself. A page of HTML and a drawing are frames,
   *  which would keep the shortcuts of the app to themselves. */
  function focusTarget(): HTMLElement | null {
    if (!contentPanelsRef?.isConnected) return null;
    const editor = editorPanelRef?.isConnected && !editorPanelRef.hidden
      ? editorPanelRef.querySelector<HTMLElement>(".cm-content")
      : null;
    focusWaits = !editor && untrack(isReading);
    if (editor) return editor;
    const text = previewPanelRef?.isConnected ? previewPanelRef.querySelector<HTMLElement>(".content") : null;
    const target = text ?? contentPanelsRef;
    target.tabIndex = -1;
    return target;
  }
  (pane() as FocusablePane).focusTarget = focusTarget;
  createEffect(isReading, (reading) => {
    if (reading || !focusWaits) return;
    // After the editor of the text that came is on the page.
    queueMicrotask(() => {
      if (!focusWaits) return;
      focusWaits = false;
      const active = document.activeElement;
      const stayed = !active || active === document.body
        || active === contentPanelsRef || active === previewPanelRef?.querySelector(".content");
      if (stayed && s.paneManager.activePane() === pane()) moveFocus(focusTarget);
    });
  });
  // F6: a pending fragment belongs to the pane that navigated. Other panes
  // render no pending fragment, so their Previews never consume or clear it.
  const ownsPendingFragment = () => {
    const owner = s.pendingFragmentOwner?.();
    return !owner || owner === pane().paneId;
  };
  const pendingFragment = () => ownsPendingFragment() ? s.pendingFragment() : null;
  const pendingHtmlNavigation = () => {
    const target = s.pendingHtmlNavigation()[pane().paneId];
    return target && matchesPane(target) ? target : null;
  };
  const htmlFragment = () => {
    const pending = pendingHtmlNavigation();
    if (pending) return pending.fragment;
    const applied = s.appliedHtmlNavigation()[pane().paneId];
    return applied && matchesPane(applied) ? applied.fragment : null;
  };
  createEffect(
    () => props.htmlPreviewHost ? [docRootId(), pane().selectedFile()?.path] as const : null,
    (selection) => {
      if (!selection) return;
      const [rootId, path] = selection;
      const applied = untrack(s.appliedHtmlNavigation)[pane().paneId];
      if (applied && (applied.rootId !== rootId || applied.path !== path)) {
        s.clearAppliedHtmlNavigation(pane().paneId);
      }
    },
    { defer: true },
  );

  // When the selected file is an image or PDF, the media viewer takes
  // over the whole content area — there's no text to edit or convert.
  // Derived from THIS pane's file (not the AppState proxy) so split panes
  // route independently.
  const mediaKind = () => {
    const f = pane().selectedFile();
    if (!f) return null;
    const k = fileKind(f.name);
    return k === "image" || k === "pdf" ? k : null;
  };
  const isMedia = () => mediaKind() !== null;
  // Blob route first: when the host can read the file through its own
  // confined route (desktop: dot-folder files the asset protocol refuses),
  // `resolveFileSrc` would hand the viewer a URL that cannot load.
  const mediaBlob = () => {
    const f = pane().selectedFile();
    const rootId = docRootId();
    if (!f || !rootId || !props.resolveFileBlob) return null;
    return props.resolveFileBlob(rootId, f.path);
  };
  const mediaSrc = () => {
    const f = pane().selectedFile();
    const rootId = docRootId();
    if (!f || !rootId || !props.resolveFileSrc || mediaBlob()) return null;
    return props.resolveFileSrc(rootId, f.path);
  };

  // The tab the image or PDF on the screen belongs to.
  const mediaTab = () => {
    const f = pane().selectedFile();
    const tab = pane().tabs.getActiveTab?.();
    return f && tab?.filePath === f.path && tab.rootId === docRootId() ? tab : undefined;
  };
  let readMediaView: MediaViewReader | undefined;

  // A `.excalidraw` file opens in the embedded Excalidraw editor instead of the
  // editor/preview pipeline. Desktop-only: the host must provide
  // `renderExcalidraw` (the extension doesn't, so it never enters this branch).
  const isExcalidraw = () => {
    const f = pane().selectedFile();
    return !!f && !!props.renderExcalidraw && fileKind(f.name) === "excalidraw";
  };

  // `.html`/`.htm` files preview in a sandboxed iframe (their own scripts/styles
  // render with full fidelity) instead of the Markdown/AsciiDoc sanitizer.
  const isHtml = () => {
    const f = pane().selectedFile();
    return !!f && fileKind(f.name) === "html";
  };
  // The preview gives the outline of a document. A page has no preview of the app.
  createEffect(
    () => {
      const file = pane().selectedFile();
      if (!props.tocContainer || !file || !isHtml()) return null;
      useLocale();
      return { container: props.tocContainer, path: file.path, rootId: docRootId(), source: pane().editorContent() };
    },
    (page) => {
      if (!page) return;
      const outline = htmlPageOutline(page.source, m.toc_html_unreachable(), (fragment) => {
        if (page.rootId) s.setPendingHtmlNavigation(pane().paneId, { rootId: page.rootId, path: page.path, fragment });
      });
      page.container.replaceChildren(...(outline ? [outline] : []));
      s.setHasToc(!!outline);
    },
  );
  // asset:// URL of the file's directory (with a REAL trailing slash) so the
  // previewed HTML resolves its relative resources (CSS / images / links).
  //
  // `convertFileSrc` percent-encodes the WHOLE path as one opaque segment
  // (macOS: `asset://localhost/%2FUsers%2F…%2Ffile.html`), so the path has no
  // real `/` separators to slice on — and a base ending in `%2F` isn't a
  // directory boundary the browser will append to. We resolve the directory's
  // path instead, strip any trailing separator, and append a literal `/`. The
  // asset handler percent-decodes `%2F` and `/` alike, so the mixed URL
  // (`…%2Fdir/style.css`) still maps to the right file on disk.
  const htmlBaseHref = (): string | undefined => {
    const f = pane().selectedFile();
    const rootId = docRootId();
    if (!f || !rootId || !props.resolveFileSrc) return undefined;
    const slash = f.path.lastIndexOf("/");
    const dirRel = slash >= 0 ? f.path.slice(0, slash) : "";
    const src = props.resolveFileSrc(rootId, dirRel);
    if (!src) return undefined;
    return `${src.replace(/(%2[fF]|\/)+$/, "")}/`;
  };

  // The path of its folder alone: with the whole list, another folder that opens
  // registers the page on the screen again, and while that is under way Solid holds the
  // other changes, as the tab of the file that the folder was opened for.
  const htmlRootPath = createMemo(() => {
    const rootId = docRootId();
    return rootId ? props.htmlPreviewHost?.rootPath?.(rootId) : undefined;
  });
  // Desktop SPA preview: a per-file host the HtmlPreview registers to serve the
  // file's directory as an isolated origin. A NEW object identity per file (the
  // closure captures f.path/rootId) makes the preview re-register on switch.
  const htmlFolderRoot = createMemo(() => {
    if (!isHtml()) return undefined;
    // A folder that opens after its page, as at the start.
    htmlRootPath();
    const host = props.htmlPreviewHost;
    const f = pane().selectedFile();
    const rootId = docRootId();
    if (!host || !f || !rootId) return undefined;
    return {
      docOrigin: host.docOrigin,
      register: () => host.register(rootId, f.path),
      setOverlay: host.setOverlay,
      clearOverlay: host.clearOverlay,
    };
  });

  // The file-loader writes UNSUPPORTED_CONTENT into html when the file can
  // be neither rendered nor edited (a binary that isn't an image/PDF). Show
  // the notice instead of editor/preview.
  const isUnsupported = () => pane().html() === UNSUPPORTED_CONTENT;

  /** The same words the tree uses for the file manager, on this system. */
  function revealLabel(): string {
    useLocale();
    return fileManagerLabel(typeof navigator !== "undefined" ? navigator.userAgent : "", {
      finder: m.tree_reveal_finder(),
      explorer: m.tree_reveal_explorer(),
      "file-manager": m.tree_reveal_file_manager(),
    });
  }

  // Per-pane editor controls — undo/redo triggers, history flags, and
  // the scroll-to-line bus shared between this pane's editor and
  // preview. Lifting these per-pane was the whole point of the
  // refactor: two panes can scroll independently.
  const [editorUndoTrigger, setEditorUndoTrigger] = createSignal(0);
  const [editorRedoTrigger, setEditorRedoTrigger] = createSignal(0);
  const [canUndo, setCanUndo] = createSignal(false);
  const [canRedo, setCanRedo] = createSignal(false);
  const [editorSyncTargetRatio, setEditorSyncTargetRatio] = createSignal<number | null>(null);
  const [editorSyncTargetVersion, setEditorSyncTargetVersion] = createSignal(0);
  const [editorScrollToLine, setEditorScrollToLine] = createSignal<number | null>(null);
  const [editorScrollToLineVersion, setEditorScrollToLineVersion] = createSignal(0);
  const [previewSyncTargetRatio, setPreviewSyncTargetRatio] = createSignal<number | null>(null);
  const [previewSyncTargetVersion, setPreviewSyncTargetVersion] = createSignal(0);

  let paneRef: HTMLDivElement | undefined;
  let editorPanelRef: HTMLDivElement | undefined;
  let previewPanelRef: HTMLDivElement | undefined;
  // The container that holds both the editor panel and the preview
  // panel side by side. The editor/preview resize handler needs to
  // query for `.editor-panel` and `.content` (inside `.preview-panel`)
  // to compute the new split percentage — passing `editorPanelRef`
  // as the search root would never find either sibling, which is the
  // bug that made the drag-handle silently do nothing.
  let contentPanelsRef: HTMLDivElement | undefined;

  // Preview keeps the CodeMirror view mounted for its history, but it must
  // not retain keyboard focus while its panel is hidden. Blur the actual
  // focused descendant when entering Preview; the inert attribute also
  // prevents later focus attempts from entering the hidden panel.
  createEffect(
    () => editorMode(),
    (mode) => {
      if (mode !== "preview") return;
      const active = editorPanelRef?.ownerDocument.activeElement;
      if (active && editorPanelRef?.contains(active)) {
        (active as HTMLElement).blur();
      }
    },
  );

  /** Whether the Ctrl+F pressed now is of this pane (MRK-73): the focus is on
   *  its preview, or it is on no panel and this is the pane in use. Not while
   *  a viewer is open: its field would take the keyboard from behind it. */
  const previewFindMine = () => {
    if (viewerOnScreen()) return false;
    const active = document.activeElement;
    if (active && previewPanelRef?.contains(active)) return true;
    return s.paneManager.activePane() === pane();
  };

  /** Escape closes the find bar of the preview from anywhere in this pane, and
   *  not only from its field (MRK-77). The bar is of this pane (MRK-73). */
  function closeFindOnEscape(e: KeyboardEvent) {
    if (!pane().previewSearch.open()) return;
    // Another mode can have the bar closed while this pane still shows it.
    if (!previewPanelRef?.isConnected || !findInApp(previewPanelRef, ".search-overlay-preview")) return;
    const target = e.target instanceof Element ? e.target : null;
    if (target && paneRef?.contains(target)) {
      // The bar of the editor has its own Escape.
      if (pane().editorSearch.open() && closestInApp(target, ".editor-panel")) return;
    } else {
      // A click on the text of a document leaves the focus on no element: the
      // key is of the pane in use.
      const nowhere = !target || target === document.body || target === document.documentElement;
      // `isActive` is false when there is only one pane.
      if (!nowhere || s.paneManager.activePane() !== pane()) return;
    }
    // A viewer can still be on its way to the focus.
    if (findInApp(document, '[aria-modal="true"]')) return;
    e.preventDefault();
    pane().previewSearch.setOpen(false);
  }
  onSettled(() => onEscapeLeft(closeFindOnEscape));

  /** The editor on the screen, when it holds the text of that tab. */
  function visibleEditor(tabId: string): EditorView | null {
    const api = (pane() as PaneStore & { editorApi?: EditorApi }).editorApi;
    if (!editorPanelRef?.isConnected || editorPanelRef.hidden || !api?.holdsDocument(tabId)) return null;
    return EditorView.findFromDOM(editorPanelRef);
  }

  // True from the moment a tab is shown until its text is where it was left.
  // The place is given once: after that the person is the one who scrolls.
  let editorPlacePending = false;
  function placeEditor() {
    const tab = untrack(() => pane().tabs.getActiveTab?.());
    const view = editorPlacePending && tab ? visibleEditor(tab.id) : null;
    if (!view) return;
    editorPlacePending = false;
    if (!tab?.editorPlace) return;
    view.dispatch({ effects: tab.editorPlace });
    // Reads the layout, which scrolls now: a tab left before the next frame
    // would be kept at the top.
    view.lineBlockAtHeight(0);
  }
  createEffect(
    () => pane().tabs.activationVersion?.(),
    () => {
      placeBeforeMode = null;
      editorPlacePending = true;
      // After the editor took the text of this tab, in this same update.
      queueMicrotask(placeEditor);
    },
  );
  function capturePreviewPlace(tabId: string): TabScrollPositions {
    const content = previewPanelRef?.querySelector<HTMLElement>(".content");
    // In Edit the panel is gone, and what is left of it measures nothing.
    if (!content?.isConnected) return {};
    const article = content.querySelector<HTMLElement>(".doc-body");
    // While a file loads the article is empty, and has no place to keep. Only a
    // drawn article tagged with this very tab may update its saved position.
    if (!article || article.children.length === 0 || article.dataset.previewTabId !== tabId) {
      return {};
    }
    return capturePreviewScroll(article, content);
  }

  // What the panels showed when the mode last changed: Edit and Preview each
  // take the other off the screen, and its place with it.
  let placeBeforeMode: { tabId: string; place: TabScrollPositions } | null = null;

  /** The place of the tab: from the panels on the screen, and for one that the
   *  mode took away, the last it showed. */
  function capturePlace(tabId: string): TabScrollPositions {
    const editor = editorPlacePending ? null : visibleEditor(tabId);
    return {
      ...(placeBeforeMode?.tabId === tabId ? placeBeforeMode.place : undefined),
      ...capturePreviewPlace(tabId),
      ...(editor ? { editorPlace: editor.scrollSnapshot() } : undefined),
    };
  }

  createEffect(
    () => {
      const mode = editorMode();
      // Read here and not in the effect: the panels still show the mode before.
      untrack(() => {
        const tabId = pane().tabs.activeTabId?.();
        if (tabId) placeBeforeMode = { tabId, place: capturePlace(tabId) };
      });
      return mode;
    },
    // A tab shown in Preview gets the place of its editor when that appears.
    () => queueMicrotask(placeEditor),
  );

  pane().tabs.setScrollCapture?.((tabId) => ({
    ...capturePlace(tabId),
    mediaView: readMediaView?.(tabId),
  }));

  const getTabScrollRestore = () => {
    const tab = pane().tabs.getActiveTab?.();
    if (!tab) return null;
    // Back from Edit in the same visit: newer than what the tab kept.
    const seen = placeBeforeMode?.tabId === tab.id ? placeBeforeMode.place : undefined;
    return {
      tabId: tab.id,
      path: tab.filePath,
      scrollTop: seen?.previewScrollTop ?? tab.previewScrollTop,
      anchor: seen?.previewScrollAnchor ?? tab.previewScrollAnchor,
    };
  };

  // Pane-level droppable so a tab dragged from the OTHER pane can land
  // here even when this pane has zero tabs (the empty splitter case).
  // The visual highlight (`.pane-view-drop-target`) only kicks in when
  // a foreign tab is being dragged over.
  const paneDroppable = useDroppable({
    get id() { return toPaneDropDndId(props.paneIndex); },
  });

  // Sync scroll: only when this pane is in split mode AND the user
  // enabled it AND a file is loaded. Other panes don't influence.
  const syncScrollActive = () =>
    editorMode() === "split" && s.syncScroll() && !!pane().selectedFile();

  createEffect(
    () => syncScrollActive(),
    (active) => {
      if (active) return;
      setEditorSyncTargetRatio(null);
      setPreviewSyncTargetRatio(null);
    },
  );

  // Expose the scroll-to-line setters via property assignment — used
  // when this pane is the target of a Symbol or Find-in-Files jump.
  // The pane carries them as ad-hoc fields so the host can find them
  // via `paneManager.activePane()`.
  (pane() as PaneStore & { setScrollToLine?: (line: number) => void }).setScrollToLine = (line) => {
    // A jump asked for while the editor is hidden wins over the place it had.
    editorPlacePending = false;
    setEditorScrollToLine(line);
    setEditorScrollToLineVersion((v) => v + 1);
  };

  // A result of "Search in files…" chosen for a document this pane is opening
  // in Preview (MRK-419). The jump waits for that document's page in `<Preview>`
  // — the same way a heading jump waits — and this owner signal lives only
  // until it is applied or the document it belongs to is not the one on the
  // screen anymore.
  const [pendingFindJump, setPendingFindJump] = createSignal<FindInFilesJump | null>(null);
  (pane() as PaneStore & {
    setFindInFilesJump?: (jump: FindInFilesJump) => void;
  }).setFindInFilesJump = (jump) => {
    // A file the preview does not render as text (an image, a PDF, a drawing,
    // an HTML page) opens without a bar (MRK-419 S8).
    if (fileKind(jump.path) !== "document") return;
    setPendingFindJump(jump);
  };
  // The jump is of the document it was asked for. While that one is still on
  // its way, another becoming the document on the screen takes the jump out:
  // it must never be paid by the file that came in between. And a jump whose
  // tab closed has nothing left to wait for.
  createEffect(
    () => {
      const jump = pendingFindJump();
      if (!jump) return null;
      return {
        jump,
        file: pane().selectedFile(),
        rootId: docRootId(),
        hasTab: pane().tabs.tabs().some((tab) => tab.rootId === jump.rootId && tab.filePath === jump.path),
      };
    },
    (place) => {
      if (!place) return;
      const { jump, file, rootId, hasTab } = place;
      if (file && (file.path !== jump.path || rootId !== jump.rootId)) setPendingFindJump(null);
      else if (!file && !hasTab) setPendingFindJump(null);
    },
  );

  function defaultContent() {
    return (
      <Show
        when={pane().selectedFile()}
        fallback={
          <EmptyState
            favorites={s.favorites()}
            hasRoot={!!props.hasRoot}
            onOpenFolder={props.onOpenFolder}
            onOpenRecentFile={props.onOpenRecentFile}
            onOpenRecentFolder={props.onOpenRecentFolder}
            onClearRecentHistory={s.handleClearRecentHistory}
            onRemoveRecentFile={s.handleRemoveRecentFile}
            onRemoveRecentFolder={s.handleRemoveRecentFolder}
            onShowShortcutsHelp={props.onShowShortcutsHelp}
            onToggleFavorite={s.handleToggleFavorite}
            onWindowDragStart={props.onWindowDragStart}
            recentFiles={s.recentFiles()}
            recentFolders={s.recentFolders()}
            showRecentHistory={!!props.showRecentHistory}
          />
        }
      >
        <Show
          when={isHtml()}
          fallback={
        <Preview
          findTrigger={pane().previewSearch.trigger()}
          html={pane().html()}
          frontmatter={pane().frontmatter()}
          resolveImageSrc={(src) => props.resolveImageSrc?.(src, pane()) ?? null}
          resolveMediaSrc={(src) => props.resolveMediaSrc?.(src, pane()) ?? null}
          loading={pane().loading()}
          search={pane().previewSearch}
          imageSizes={pane().imageSizes}
          searchOpen={pane().previewSearch.open()}
          syncScrollActive={syncScrollActive()}
          syncScrollTargetRatio={previewSyncTargetRatio()}
          syncScrollTargetVersion={previewSyncTargetVersion()}
          tocVisible={s.tocVisible()}
          wrapTables={pane().tableWrap()}
          tocContainer={props.tocContainer}
          currentFilePath={pane().selectedFile()?.path ?? null}
          currentTabId={pane().tabs.activeTabId?.() ?? null}
          tabActivationVersion={pane().tabs.activationVersion?.()}
          cacheTabs={props.htmlPreviewHost ? pane().tabs.tabs() : undefined}
          darkMode={props.htmlPreviewHost ? s.darkMode() : undefined}
          getTabScrollRestore={getTabScrollRestore}
          pendingFragment={pendingFragment()}
          pendingHeadingText={s.pendingHeadingText()}
          onHeadingHandled={() => s.setPendingHeadingText(null)}
          pendingFindJump={pendingFindJump()}
          currentRootId={docRootId()}
          sourceText={pane().editorContent()}
          onFindJumpHandled={() => setPendingFindJump(null)}
          onFindJumpDiscarded={(jump) => {
            if (untrack(pendingFindJump) === jump) setPendingFindJump(null);
          }}
          onHeadingDiscarded={(heading) => {
            if (untrack(s.pendingHeadingText) === heading) s.setPendingHeadingText(null);
          }}
          previewOverlayHost={previewPanelRef}
          onScrollRatioChange={(ratio) => {
            if (!syncScrollActive()) return;
            setEditorSyncTargetRatio(ratio);
            setEditorSyncTargetVersion((value) => value + 1);
          }}
          onFragmentHandled={() => {
            if (untrack(ownsPendingFragment)) s.setPendingFragment(null);
          }}
          onFragmentDiscarded={(fragment) => {
            if (untrack(ownsPendingFragment) && untrack(s.pendingFragment) === fragment) {
              s.setPendingFragment(null);
            }
          }}
          onNavigate={(target, fragment) => props.onNavigate?.(target, fragment)}
          onUnresolvedFragment={(id) => {
            const clickedPane = pane();
            const tab = clickedPane.tabs.getActiveTab();
            if (!tab || clickedPane.selectedFile()?.path !== tab.filePath) return;
            props.onUnresolvedFragment?.(id, Object.freeze({
              id,
              paneId: clickedPane.paneId,
              tabId: tab.id,
              rootId: tab.rootId,
              path: tab.filePath,
            }));
          }}
          onOpenExternal={props.onOpenExternal}
          onOpenInDefaultApp={(path) => void props.onOpenInDefaultApp?.(path, docRootId() ?? undefined)}
          onSearchOpenChange={pane().previewSearch.setOpen}
          ownsFind={previewFindMine}
          onSelectionPopover={(info) => onSelectionPopover(info, "preview")}
          onTocChange={(has) => s.setHasToc(has)}
        />
          }
        >
          <HtmlPreview
            content={pane().editorContent()}
            baseHref={htmlBaseHref()}
            folderRoot={htmlFolderRoot()}
            fragment={htmlFragment()}
            onFragmentHandled={() => {
              const target = untrack(pendingHtmlNavigation);
              if (!target) return;
              s.consumePendingHtmlNavigation(pane().paneId, target);
              if (target.fragment && ownsPendingFragment()
                && untrack(s.pendingFragment) === target.fragment) s.setPendingFragment(null);
            }}
          />
        </Show>
      </Show>
    );
  }

  /** The person made this tab a fixed one, or asked for it again. */
  function keepTab(tab: TabState) {
    pane().tabs.pinTab(tab.id);
    s.handleFileKept(tab.rootId, tab.filePath);
  }

  // What the tab bar fixes, the person fixed.
  const tabBarStore = createMemo<TabStore>(() => {
    const tabs = pane().tabs;
    return {
      ...tabs,
      pinTab: (tabId) => {
        const tab = tabs.getTab(tabId);
        if (tab) keepTab(tab);
      },
    };
  });

  // A change that the person makes in a drawing fixes its tab, as typed text does.
  function renderDrawing(file: FSEntry, rootId: string) {
    return props.renderExcalidraw?.(file, rootId, {
      onEdit: () => {
        const tab = pane().tabs.findTabByFile(file.path, rootId);
        if (tab) keepTab(tab);
      },
      onOpened: () => s.handleRecentFileShown(rootId, file.path),
      onOpenFailed: () => s.handleRecentFileFailed(rootId, file.path),
    });
  }

  function handleMediaFailed(failed: boolean) {
    setMediaFailed(untrack(pane), failed);
    const tab = failed ? untrack(mediaTab) : undefined;
    if (tab) s.handleRecentFileFailed(tab.rootId, tab.filePath);
  }

  function handleMediaShown() {
    const tab = untrack(mediaTab);
    if (tab) s.handleRecentFileShown(tab.rootId, tab.filePath);
  }

  return (
    <div
      ref={(el) => {
        paneRef = el;
        paneDroppable.ref(el);
      }}
      class={["pane-view", {
        "pane-view-active": props.isActive,
        "pane-view-drop-target": paneDroppable.isDropTarget(),
      }]}
      
      data-pane-index={props.paneIndex}
      style={props.flexBasis !== undefined ? { flex: props.flexBasis } : undefined}
      onMouseDown={() => props.onActivate?.()}
    >
      {/* MRK-69: keep the strip mounted at zero tabs when the host wires
          onNewTab — closing the last tab must not take the only gesture
          that starts a new one with it. Hosts without onNewTab keep the
          old behaviour: an empty strip would be a bare artifact. */}
      <Show when={props.showEditorTabs && (pane().tabs.tabs().length > 0 || !!props.onNewTab)}>
        <TabBar
          tabStore={tabBarStore()}
          paneIndex={props.paneIndex}
          activeTabDirty={
            (() => {
              const active = pane().tabs.getActiveTab();
              return active ? pane().editorContent() !== pane().savedContent() : false;
            })()
          }
          onActivateTab={props.onActivateTab ?? (() => {})}
          onCloseTab={props.onCloseTab ?? (() => {})}
          onNewTab={props.onNewTab}
          onCloseOthers={props.onCloseOthers}
          onCloseToRight={props.onCloseToRight}
          onCloseAll={props.onCloseAll}
          onMoveToOtherPane={
            props.onMoveTab
              ? (tabId) => props.onMoveTab!(tabId, props.paneIndex)
              : undefined
          }
          moveToOtherPaneLabel={props.moveTabLabel}
        />
      </Show>
      <Show when={notice()}>
        {(shown) => (
          <PaneNotice notice={shown()} announce={announcesNotice()} onFocusLost={focusText} />
        )}
      </Show>
      <div
        class="content-panels"
        ref={contentPanelsRef}
        role={hasTextPreview() ? undefined : "document"}
        aria-label={hasTextPreview() ? undefined : (useLocale(), documentLabel())}
        tabindex={hasTextPreview() ? undefined : -1}
      >
        <Show when={isExcalidraw()}>
          <div class="preview-panel">
            {renderDrawing(pane().selectedFile()!, docRootId()!)}
          </div>
        </Show>
        <Show when={isMedia()}>
          <div class="preview-panel">
            <MediaViewer
              kind={mediaKind()!}
              src={mediaSrc()}
              loadBlob={mediaBlob()}
              fileName={pane().selectedFile()!.name}
              tabId={mediaTab()?.id ?? null}
              view={mediaTab()?.mediaView}
              onViewReader={(read) => { readMediaView = read; }}
              onFailedChange={handleMediaFailed}
              onLoaded={handleMediaShown}
            />
          </div>
        </Show>
        <Show when={isUnsupported()}>
          <div class="preview-panel">
            <div class="media-stage">
              <div class="media-message">
                {(useLocale(), m.viewer_unsupported_format({ name: visiblePath(pane().selectedFile()?.name ?? "") }))}
              </div>
              <Show when={props.onOpenInDefaultApp || props.onRevealInFileManager}>
                <div style={{ display: "flex", gap: "8px", margin: "0 auto" }}>
                  <Show when={props.onOpenInDefaultApp}>
                    <Button
                      variant="outline"
                      data-testid="open-in-default-app"
                      onClick={() => {
                        const file = pane().selectedFile();
                        if (file) void props.onOpenInDefaultApp?.(file.path, docRootId() ?? undefined);
                      }}
                    >
                      {(useLocale(), m.open_default_app())}
                    </Button>
                  </Show>
                  <Show when={props.onRevealInFileManager}>
                    <Button
                      variant="outline"
                      data-testid="reveal-in-file-manager"
                      onClick={() => {
                        const file = pane().selectedFile();
                        const rootId = docRootId();
                        if (file && rootId) void props.onRevealInFileManager?.(file, rootId);
                      }}
                    >
                      {(useLocale(), revealLabel())}
                    </Button>
                  </Show>
                </div>
              </Show>
            </div>
          </div>
        </Show>
        {/* Preview hides the editor instead of unmounting it so its
            CodeMirror history survives an Edit -> Preview -> Edit cycle.
            A restored tab whose buffer has not been read yet keeps the
            preview-only loading/error path instead. */}
        <Show when={!isMedia() && !isExcalidraw() && !isUnsupported() && !pane().tabs.getActiveTab?.()?.needsLoad && pane().selectedFile()}>
          <div
            class="editor-panel"
            ref={editorPanelRef}
            inert={editorMode() === "preview"}
            hidden={editorMode() === "preview"}
            style={editorMode() === "preview" ? { display: "none" } : editorMode() === "split" ? { flex: s.editorWidth() } : { flex: 1 }}
          >
            <Show when={props.showToolbar}>
              <EditorToolbar
                canRedo={canRedo()}
                canUndo={canUndo()}
                showInvisibles={s.showInvisibles()}
                showLineNumbers={s.showLineNumbers()}
                showSyncScroll={editorMode() === "split"}
                indentMode={s.indentMode()}
                indentSize={s.indentSize()}
                syncScroll={s.syncScroll()}
                wrapText={s.wrapText()}
                onRedo={() => setEditorRedoTrigger((value) => value + 1)}
                searchOpen={pane().editorSearch.open()}
                onToggleFind={() => pane().editorSearch.setOpen((value) => !value)}
                onUndo={() => setEditorUndoTrigger((value) => value + 1)}
                onIndentChange={(mode, size) => {
                  s.handleIndentModeChange(mode);
                  s.handleIndentSizeChange(size);
                }}
                onToggleShowInvisibles={() => s.handleShowInvisiblesChange(!s.showInvisibles())}
                onToggleShowLineNumbers={() => s.handleLineNumbersChange(!s.showLineNumbers())}
                onToggleSyncScroll={() => s.handleSyncScrollChange(!s.syncScroll())}
                onToggleWrapText={() => s.handleWrapTextChange(!s.wrapText())}
              />
            </Show>
            <Editor
              content={pane().savedContent()}
              buffer={pane().editorContent()}
              documentKey={pane().tabs.activeTabId()}
              documentPath={pane().selectedFile()?.path}
              documentRootId={docRootId()}
              history={editorHistory}
              darkMode={s.darkMode()}
              fileName={pane().selectedFile()?.name}
              findTrigger={pane().editorSearch.trigger()}
              indentMode={s.indentMode()}
              indentSize={s.indentSize()}
              showInvisibles={s.showInvisibles()}
              showLineNumbers={s.showLineNumbers()}
              wrapText={s.wrapText()}
              syncScrollActive={syncScrollActive()}
              syncScrollTargetRatio={editorSyncTargetRatio()}
              syncScrollTargetVersion={editorSyncTargetVersion()}
              scrollToLine={editorScrollToLine()}
              scrollToLineVersion={editorScrollToLineVersion()}
              onReady={(api) => {
                // Ad-hoc handle on the pane so the host (⌘I / inline overlay)
                // can read the selection and apply AI edits to THIS pane.
                (pane() as PaneStore & { editorApi?: EditorApi }).editorApi = api;
                queueMicrotask(placeEditor);
              }}
              onSelectionPopover={(info) => onSelectionPopover(info, "editor")}
              redoTrigger={editorRedoTrigger()}
              search={pane().editorSearch}
              searchOpen={pane().editorSearch.open()}
              undoTrigger={editorUndoTrigger()}
              onScrollRatioChange={(ratio) => {
                if (!syncScrollActive()) return;
                setPreviewSyncTargetRatio(ratio);
                setPreviewSyncTargetVersion((value) => value + 1);
              }}
              onChange={(content, byHost) => {
                // Activating keeps the shell's active-pane state in step
                // with where the user typed. The edit itself is routed by
                // pane below, NOT by the active pane: this activation
                // write is staged, and the focus can be in the editor of a
                // pane that is not the active one, as Tab moves only the
                // focus (MRK-102) — so debouncedConvert must receive THIS pane, not read
                // activePane() in the same dispatch.
                // A choice made in the other pane changes this text too, and the
                // person stays where they are.
                if (!byHost) props.onActivate?.();
                const entry = pane().selectedFile();
                // VSCode parity: the first keystroke promotes the
                // active preview tab to a pinned tab so it's no
                // longer eligible for replacement on the next
                // file-tree click. `pinTab` is a no-op once pinned.
                const active = pane().tabs.getActiveTab();
                if (active) keepTab(active);
                if (entry) {
                  s.debouncedConvert(content, entry.path, s._readFile ?? (() => Promise.resolve(null)), pane());
                }
              }}
              onHistoryStateChange={(historyState) => {
                setCanUndo(historyState.canUndo);
                setCanRedo(historyState.canRedo);
              }}
              onSearchOpenChange={pane().editorSearch.setOpen}
            />
          </div>
        </Show>
        <Show when={!isMedia() && !isExcalidraw() && !isUnsupported() && editorMode() === "split" && pane().selectedFile()}>
          <div
            class="resize-handle"
            onDblClick={s.onEditorResizeReset}
            onMouseDown={(e) => s.onEditorResizeStart(e, contentPanelsRef, contentPanelsRef)}
          />
        </Show>
        <Show when={!isMedia() && !isExcalidraw() && !isUnsupported() && editorMode() !== "edit"}>
          <div
            class="preview-panel"
            ref={previewPanelRef}
            style={editorMode() === "split" ? { flex: 100 - s.editorWidth() } : undefined}
          >
            {/* HTML renders in an isolated iframe with its own styles, so the
                preview toolbar's font / table-wrap / find controls don't apply
                — hide it (it also removed an empty band at the top of SPAs). */}
            <Show when={props.showToolbar && !!pane().selectedFile() && !isHtml()}>
              <ContentToolbar
                autoRefresh={s.autoRefresh()}
                fontFamilies={s.FontFamilies}
                fontPrefs={s.fontPrefs()}
                fontSizes={s.FontSizes}
                onFind={pane().previewSearch.request}
                searchOpen={pane().previewSearch.open()}
                onToggleFind={() => pane().previewSearch.setOpen((value) => !value)}
                onFontPrefsChange={s.handleFontPrefsChange}
                onToggleAutoRefresh={() => s.setAutoRefresh((v) => !v)}
                tableWrap={pane().tableWrap()}
                onToggleTableWrap={() => {
                  // Per-pane: flip THIS pane's signal only. Persist the
                  // new value as the seed so freshly split panes and the
                  // next session inherit the last choice; live panes stay
                  // independent (each already captured its own seed).
                  const next = !pane().tableWrap();
                  pane().setTableWrap(next);
                  setStoredTableWrap(next);
                }}
              />
            </Show>
            <div
              class="content"
              role="document"
              aria-label={(useLocale(), documentLabel())}
              tabindex={-1}
            >
              {props.contentWrapper
                ? props.contentWrapper(defaultContent())
                : defaultContent()}
            </div>
          </div>
        </Show>
      </div>
    </div>
  );
}
