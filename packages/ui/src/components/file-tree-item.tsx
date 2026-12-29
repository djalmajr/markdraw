import { createMemo, createSignal, createUniqueId, Show, For, flush, onCleanup, onSettled, createEffect, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";
import type { FSEntry } from "@markdraw/core/types.ts";
import { fileKind, fileManagerKind, isChatReadableFile } from "@markdraw/core/utils.ts";
import * as m from "@markdraw/i18n";
import { useLocale } from "@markdraw/i18n/solid";
import IconChevronRight from "~icons/lucide/chevron-right";
import IconFolder from "~icons/lucide/folder";
import IconFile from "~icons/lucide/file-text";
import IconFileImage from "~icons/lucide/file-image";
import IconFilePlain from "~icons/lucide/file";
import IconEllipsisVertical from "~icons/lucide/ellipsis-vertical";
import IconClipboard from "~icons/lucide/clipboard-copy";
import IconClipboardPaste from "~icons/lucide/clipboard-paste";
import IconCopy from "~icons/lucide/copy";
import IconScissors from "~icons/lucide/scissors";
import IconPencil from "~icons/lucide/pencil";
import IconTrash from "~icons/lucide/trash-2";
import IconFolderOpen from "~icons/lucide/folder-open";
import IconExternalLink from "~icons/lucide/external-link";
import IconSparkles from "~icons/lucide/sparkles";
import IconFilePlus from "~icons/lucide/file-plus";
import IconFolderPlus from "~icons/lucide/folder-plus";
import { PointerSensor } from "@dnd-kit/dom";
import type { MenuController } from "@ui-sdk/solid/menu";
import { useDraggable, useDroppable } from "../lib/dnd/index.ts";
import { NewEntryRow } from "./create-row.tsx";
import { nameFieldOf, NameRefusalNote } from "./file-tree-name-field.tsx";
import { type ItemDndData, siblingDropParent, toItemDndId } from "./tree-dnd.ts";
import type { TreeMenuEntry, TreeMenuRequest } from "./tree-row-menu.ts";
import { useApp } from "../context/app-context.tsx";
import { documentRootId } from "../composables/create-pane-store.ts";

// Children render as `.tree-item` (margin-left: 4px) while the root renders
// as `.workspace-root-header` (no margin, padding-left: 8px). BASE_PADDING=4
// makes a child's leading edge land at 4 (margin) + 4 = 8 — the same x as the
// root header's content — so a child's chevron aligns with the parent folder
// icon at every depth, including the root.
const INDENT_PER_DEPTH = 20;
const BASE_PADDING = 4;

const IS_MAC = typeof navigator !== "undefined"
  && /Mac|iPod|iPhone|iPad/.test(navigator.platform);

/** Whether `src` can be moved into the directory `dstDir` (workspace-
 *  relative, "" = root): not a no-op (already its parent), not onto
 *  itself, and not a folder into its own subtree. */
function canMoveInto(src: FSEntry, dstDir: string): boolean {
  if (src.path === dstDir) return false;
  const srcParent = src.path.includes("/") ? src.path.slice(0, src.path.lastIndexOf("/")) : "";
  if (srcParent === dstDir) return false;
  if (src.kind === "directory" && (dstDir === src.path || dstDir.startsWith(src.path + "/"))) return false;
  return true;
}

/** Platform-conventional rename shortcut, formatted for display in menus. */
const RENAME_SHORTCUT_LABEL = IS_MAC ? "⌘↵" : "F2";
/** Copy-path shortcut: ⇧⌘C on macOS, Alt+Shift+C elsewhere. */
const COPY_SHORTCUT_LABEL = IS_MAC ? "⇧⌘C" : "Alt+Shift+C";
/** Cut / Copy / Paste (move clipboard) and create / trash shortcut labels. */
const CUT_SHORTCUT_LABEL = IS_MAC ? "⌘X" : "Ctrl+X";
const COPY_ENTRY_SHORTCUT_LABEL = IS_MAC ? "⌘C" : "Ctrl+C";
const PASTE_SHORTCUT_LABEL = IS_MAC ? "⌘V" : "Ctrl+V";
const NEW_FILE_SHORTCUT_LABEL = IS_MAC ? "⌘N" : "Ctrl+N";
const NEW_FOLDER_SHORTCUT_LABEL = IS_MAC ? "⇧⌘N" : "Ctrl+Shift+N";
const ADD_TO_CHAT_SHORTCUT_LABEL = IS_MAC ? "⇧⌘A" : "Ctrl+Shift+A";
const REVEAL_SHORTCUT_LABEL = IS_MAC ? "⇧⌘R" : "Ctrl+Shift+R";
const TRASH_SHORTCUT_LABEL = IS_MAC ? "⌘⌫" : "Del";

/** Middle-click affordance glyph shown next to "Open in New Tab". */
function MiddleClickGlyph() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <rect x="6" y="3" width="12" height="18" rx="6" />
      <line x1="12" y1="7" x2="12" y2="11" />
    </svg>
  );
}

interface FileTreeItemProps {
  depth: number;
  entry: FSEntry;
  /**
   * Set of paths that should currently be visible. Passed down so each item
   * can decide on its own whether to render — this lets us keep entry refs
   * stable across visibility toggles, so Solid's `<For>` reuses every
   * existing item instead of unmounting and remounting (which would
   * recreate every menu and freeze the UI).
   */
  visiblePaths: () => Set<string>;
  isExpanded: (path: string) => boolean;
  onSetExpanded: (path: string, expanded: boolean) => void;
  focusedPath: string | null;
  forceExpand?: boolean;
  rootId: string;
  selectedPath: string | null;
  /**
   * Platform-provided copy-path action. Should write the absolute filesystem
   * path to the clipboard. When omitted (web/extension without filesystem
   * access), the relative `entry.path` is copied as a fallback.
   */
  onCopyPath?: (entry: FSEntry, rootId: string) => void | Promise<void>;
  /** Platform-provided "reveal in OS file manager" action (Finder /
   *  Explorer / file manager). Desktop-only; omitted on web/extension,
   *  where the menu entry is hidden. */
  onRevealInFileManager?: (entry: FSEntry, rootId: string) => void | Promise<void>;
  onRename?: (entry: FSEntry, rootId: string, newName: string) => Promise<void>;
  onDelete?: (entry: FSEntry, rootId: string) => Promise<void>;
  onSelect: (entry: FSEntry) => void;
  /** Focus/select a folder row (without expanding it) so keyboard actions
   *  like ⌘V have a target. Files focus implicitly via `onSelect`. */
  onFocusEntry?: (entry: FSEntry) => void;
  /** Open file in a new pinned tab (right-click / middle-click). */
  onOpenInNewTab?: (entry: FSEntry) => void;
  /** Attach this file to the AI chat as context (desktop-only). rootId is
   *  injected by the parent, matching the onOpenInNewTab pattern. */
  onAddToChat?: (entry: FSEntry) => void;
  /** Double-click on file — pin the tab. */
  onDoubleClickFile?: (entry: FSEntry) => void;
  /** Desktop-only: commit a new file/folder created inline under
   *  `parentPath` (workspace-relative, "" = root). When omitted (web/
   *  extension), the New File / New Folder entries are hidden. */
  onCreate?: (parentPath: string, name: string, kind: "file" | "folder", rootId: string) => void | Promise<void>;
  /** Desktop-only: move `entry` into `targetDirRel` ("" = workspace root).
   *  Powers drag & drop and the Cut/Paste menu entries. When omitted
   *  (web/extension), dragging and Cut/Paste are disabled. */
  onMove?: (entry: FSEntry, targetDirRel: string, rootId: string, targetRootId?: string) => void | Promise<void>;
  /** Desktop-only: copy `entry` into `targetDirRel` ("" = workspace root),
   *  auto-numbering on collision. Powers the Copy/Paste menu + ⌘C/⌘V. */
  onCopy?: (entry: FSEntry, targetDirRel: string, rootId: string, targetRootId?: string) => void | Promise<void>;
  /**
   * Render the per-item context menu and the three-dot dropdown
   * (Copy path / Rename / Delete / Open in New Tab). When false, the
   * tree shows pure rows — no menus. Used by the browser extension
   * where the only action that would be available is "Copy path"
   * (a workspace-relative string) and a single-item menu is more
   * noise than value. Defaults to true so desktop keeps the menu.
   */
  showItemMenu?: boolean;
  /** The tree's one shared row menu, opened by whichever row asks. */
  rowMenu: MenuController<TreeMenuRequest>;
  /** Key (`rootId:path`) of the row whose menu is open, for aria-expanded. */
  menuOpenFor: () => string | null;
}

/** File-row icon, chosen by kind so images and PDFs read distinctly from
 *  text documents (which keep the default lined-file glyph). */
function FileIcon(props: { name: string }) {
  const kind = () => fileKind(props.name);
  return (
    <Show when={kind() === "image"} fallback={
      <Show when={kind() === "pdf"} fallback={<IconFile width={14} height={14} />}>
        <IconFilePlain width={14} height={14} />
      </Show>
    }>
      <IconFileImage width={14} height={14} />
    </Show>
  );
}

export function FileTreeItem(props: FileTreeItemProps) {
  const app = useApp();
  let rowEl: HTMLDivElement | undefined;
  let wrapperEl: HTMLDivElement | undefined;
  let nameRef: HTMLSpanElement | undefined;
  const refusalId = createUniqueId();
  let left = false;
  /** A row far from the screen is light; once it comes near, or something
   *  needs it, it stays full. Never downgrading keeps one element in place
   *  under the press. */
  const [stickyFull, setStickyFull] = createSignal(false);

  const expanded = createMemo(() => props.isExpanded(props.entry.path));
  const setExpanded = (value: boolean) => props.onSetExpanded(props.entry.path, value);
  const hasUnsavedTab = () =>
    app.isPathDirty?.(props.entry.path, props.rootId) ??
    (app.isDirty() && app.selectedFile()?.path === props.entry.path);

  const isFocused = () => props.focusedPath === props.entry.path;
  const isSelected = () => props.selectedPath === props.entry.path;
  const isDirectory = () => props.entry.kind === "directory";
  /** "Add to chat" availability for this row (MRK-55/Q10): folders always
   *  qualify — a folder mention carries a subtree listing, not file content —
   *  while files only when the chat can read them. Images are excluded by the
   *  shared `isChatReadableFile` predicate the desktop addFileMention handler
   *  also uses, so the row menu, the ⌘⇧A shortcut (which dispatches the
   *  `tree-add-to-chat` event guarded here) and the handler agree. */
  const addToChatAvailable = (): boolean =>
    !!props.onAddToChat && (isDirectory() || isChatReadableFile(props.entry.name));
  /** This entry is on the clipboard. Cut → italic/dimmed (it will move away);
   *  Copy → a subtle marked outline (the original stays put). */
  const onClipboard = (mode: "cut" | "copy") => {
    const c = app.moveClipboard();
    return !!c && c.mode === mode && c.rootId === props.rootId && c.entry.path === props.entry.path;
  };
  const isCut = () => onClipboard("cut");
  const isCopy = () => onClipboard("copy");

  /** Directory a paste lands in: this dir if it is one, else its parent. */
  function pasteTargetDir(): string {
    if (isDirectory()) return props.entry.path;
    return props.entry.path.includes("/")
      ? props.entry.path.slice(0, props.entry.path.lastIndexOf("/"))
      : "";
  }

  /** Whether the current clipboard can paste into `dir` of this row's root. */
  function pasteAllowed(clip: NonNullable<ReturnType<typeof app.moveClipboard>>, dir: string): boolean {
    // Cross-workspace paste is always allowed — the backend (handleMove /
    // handleCopy) is the source of truth and guards within-root edge cases.
    if (clip.rootId !== props.rootId) return true;
    if (clip.mode === "cut") return canMoveInto(clip.entry, dir);
    // Copy auto-numbers on collision, so same-parent is fine; only block
    // copying a folder into its own subtree (would recurse).
    return !(clip.entry.kind === "directory" && (dir === clip.entry.path || dir.startsWith(clip.entry.path + "/")));
  }

  /** Execute the pending Cut (move) or Copy into `pasteTargetDir()` — into
   *  this row's root, which may differ from the clipboard's (cross-workspace). */
  function doPaste() {
    const clip = app.moveClipboard();
    if (!clip) return;
    const dir = pasteTargetDir();
    if (!pasteAllowed(clip, dir)) return;
    app.setMoveClipboard(null);
    if (isDirectory()) setExpanded(true);
    const handler = clip.mode === "cut" ? props.onMove : props.onCopy;
    void Promise.resolve(handler?.(clip.entry, dir, clip.rootId, props.rootId)).catch(() => {});
  }
  /** The rename asked for on this row, null while its name is only shown. */
  const editRequest = () => {
    const editing = app.editingPath();
    return editing && editing.path === props.entry.path && editing.rootId === props.rootId ? editing : null;
  };
  const isEditing = () => editRequest() !== null;
  const editRefusal = () => {
    const request = editRequest();
    return request && nameFieldOf(request).refusal();
  };
  const editBusy = () => {
    const request = editRequest();
    return !!request && nameFieldOf(request).busy();
  };
  type EditRequest = NonNullable<ReturnType<typeof editRequest>>;

  /** The new entry asked for right inside this folder. */
  const createRequest = () => {
    const target = app.creatingAt();
    return target && target.parentPath === props.entry.path && target.rootId === props.rootId ? target : null;
  };

  /** A row far from the screen is light: the same element, class, data-*, name
   *  and icon, without the drag, the name field's effects or the shared menu's
   *  trigger state. It is full when it comes near the screen, or when the
   *  focus, a selection, a rename or a new entry needs it. */
  // The focus and a selection need no full row: the keyboard events the tree
  // dispatches land on the wrapper below, which never leaves the page.
  const full = createMemo(() => stickyFull() || isEditing() || !!createRequest());

  // A row that leaves the page (its folder closes, a refresh, a delete) with the
  // focus on it hands the focus to the tree: it would fall to `body`, where the
  // tree gets no key. Focus anywhere else stays there. A name being edited is
  // left out: its text waits in the request for the row that comes next.
  onCleanup(() => {
    left = true;
    const request = untrack(editRequest);
    const active = document.activeElement;
    if (request) {
      keepDraft(request);
      // A window without the focus told the name so; the name still has it.
      if (active === nameRef) nameFieldOf(request).focused = true;
    }
    if (active && active !== nameRef && rowEl?.contains(active)) focusNav();
    // The shared menu outlives its row: close it, and let its close take the
    // focus back to the tree.
    if (props.menuOpenFor() === menuKey()) props.rowMenu.close();
  });

  // Listen for custom expand/collapse/rename/copy-path events from the
  // keyboard handler, on whichever row element is up: light and full alike.
  function attachTreeEventListeners(el: HTMLDivElement) {
    const onExpand = () => setExpanded(true);
    const onCollapse = () => setExpanded(false);
    const onRenameEvt = () => {
      if (props.onRename) startRename();
    };
    const onCopyEvt = () => copyPath();
    const onCutEvt = () => {
      if (props.onMove) app.setMoveClipboard({ entry: props.entry, rootId: props.rootId, mode: "cut" });
    };
    const onCopyEntryEvt = () => {
      if (props.onCopy) app.setMoveClipboard({ entry: props.entry, rootId: props.rootId, mode: "copy" });
    };
    const onPasteEvt = () => doPaste();
    const onTrashEvt = () => props.onDelete?.(props.entry, props.rootId);
    const onAddToChatEvt = () => {
      if (addToChatAvailable()) props.onAddToChat?.(props.entry);
    };
    const onRevealEvt = () => revealInFileManager();
    el.addEventListener("tree-expand", onExpand);
    el.addEventListener("tree-collapse", onCollapse);
    el.addEventListener("tree-rename", onRenameEvt);
    el.addEventListener("tree-copy-path", onCopyEvt);
    el.addEventListener("tree-cut", onCutEvt);
    el.addEventListener("tree-copy", onCopyEntryEvt);
    el.addEventListener("tree-paste", onPasteEvt);
    el.addEventListener("tree-trash", onTrashEvt);
    el.addEventListener("tree-add-to-chat", onAddToChatEvt);
    el.addEventListener("tree-reveal", onRevealEvt);
    return () => {
      el.removeEventListener("tree-expand", onExpand);
      el.removeEventListener("tree-collapse", onCollapse);
      el.removeEventListener("tree-rename", onRenameEvt);
      el.removeEventListener("tree-copy-path", onCopyEvt);
      el.removeEventListener("tree-cut", onCutEvt);
      el.removeEventListener("tree-copy", onCopyEntryEvt);
      el.removeEventListener("tree-paste", onPasteEvt);
      el.removeEventListener("tree-trash", onTrashEvt);
      el.removeEventListener("tree-add-to-chat", onAddToChatEvt);
      el.removeEventListener("tree-reveal", onRevealEvt);
    };
  }

  // Near the screen: full, and it stays full. The wrapper never leaves the
  // page, so it is what the observer watches.
  onSettled(() => {
    if (typeof IntersectionObserver === "undefined" || !wrapperEl) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setStickyFull(true);
        observer.disconnect();
      }
    }, {
      root: wrapperEl.closest<HTMLElement>(".file-tree-list") ?? null,
      rootMargin: "400px",
      threshold: 0,
    });
    observer.observe(wrapperEl);
    return () => observer.disconnect();
  });

  /** Takes the text of the row into its request, which outlives the row. */
  function keepDraft(request: EditRequest) {
    const field = nameFieldOf(request);
    const text = nameRef?.textContent ?? "";
    if (!field.isOver() && text !== props.entry.name) field.draft = text;
  }
  const indent = () => props.depth * INDENT_PER_DEPTH + BASE_PADDING;

  function handleClick() {
    if (isEditing()) return;
    if (isDirectory()) {
      // A folder row click selects/focuses the folder (so keyboard actions
      // like ⌘V target it) — it does NOT expand. Expansion is the chevron's
      // job (or a double-click), keeping select and expand separate. Focus the
      // nav so its keydown handler (⌘V/⌘X/…) receives keys.
      props.onFocusEntry?.(props.entry);
      focusNav();
    } else {
      props.onSelect(props.entry);
    }
  }

  function handleChevronClick(e: MouseEvent) {
    e.stopPropagation();
    if (isEditing()) return;
    setExpanded(!expanded());
  }

  function handleDoubleClick() {
    if (isEditing()) return;
    if (isDirectory()) {
      setExpanded(!expanded());
      return;
    }
    props.onDoubleClickFile?.(props.entry);
  }

  function handleMouseDown(e: MouseEvent) {
    if (e.button === 1 && !isDirectory()) {
      e.preventDefault();
      props.onOpenInNewTab?.(props.entry);
    }
  }

  function copyPath() {
    if (props.onCopyPath) {
      void Promise.resolve(props.onCopyPath(props.entry, props.rootId)).catch(() => {
        // Platform implementation handles its own errors; ignore here.
      });
      return;
    }
    // Fallback for platforms without filesystem access (web/extension):
    // copy the workspace-relative path.
    void navigator.clipboard?.writeText(props.entry.path).catch(() => {
      // Clipboard access can fail in some contexts; nothing to do.
    });
  }

  function revealInFileManager() {
    void Promise.resolve(props.onRevealInFileManager?.(props.entry, props.rootId)).catch(() => {
      // Platform implementation handles its own errors; ignore here.
    });
  }

  // OS-appropriate label for the "reveal in file manager" entry. The menu
  // only renders this when `onRevealInFileManager` is provided (desktop),
  // where `navigator.userAgent` reliably identifies the host OS.
  function revealLabel(): string {
    useLocale();
    const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
    const kind = fileManagerKind(ua);
    if (kind === "finder") return m.tree_reveal_finder();
    if (kind === "explorer") return m.tree_reveal_explorer();
    return m.tree_reveal_file_manager();
  }

  function startRename() {
    if (isEditing()) {
      nameRef?.focus();
      return;
    }
    app.setEditingPath({ path: props.entry.path, rootId: props.rootId });
  }

  // The one menu of the item: a right click and the ⋮ button open the same.
  const menuEntries = (): TreeMenuEntry[] => {
    const list: TreeMenuEntry[] = [];
    if (props.onCreate) {
      const dir = isDirectory()
        ? props.entry.path
        : props.entry.path.includes("/")
          ? props.entry.path.slice(0, props.entry.path.lastIndexOf("/"))
          : "";
      const startCreate = (kind: "file" | "folder") => {
        opensField = true;
        if (isDirectory()) setExpanded(true);
        app.setCreatingAt({ parentPath: dir, rootId: props.rootId, kind });
      };
      list.push(
        {
          id: "new-file",
          icon: <IconFilePlus width={14} height={14} />,
          label: m.tree_new_file,
          onSelect: () => startCreate("file"),
          shortcut: NEW_FILE_SHORTCUT_LABEL,
          itemClass: "justify-between gap-3",
        },
        {
          id: "new-folder",
          icon: <IconFolderPlus width={14} height={14} />,
          label: m.tree_new_folder,
          onSelect: () => startCreate("folder"),
          shortcut: NEW_FOLDER_SHORTCUT_LABEL,
          itemClass: "justify-between gap-3",
        },
      );
    }
    if (!isDirectory() && props.onOpenInNewTab) {
      list.push({
        id: "open-in-new-tab",
        icon: <IconExternalLink width={14} height={14} />,
        label: m.tree_open_in_new_tab,
        onSelect: () => props.onOpenInNewTab?.(props.entry),
        shortcut: <MiddleClickGlyph />,
        itemClass: "justify-between gap-3",
      });
    }
    // Files AND folders: a folder mention attaches its subtree listing.
    // Images are not chat-readable (the AI layer sends no image parts), so
    // the command is not offered for them — shared predicate with the
    // desktop handler (MRK-55/Q10).
    if (addToChatAvailable()) {
      list.push({
        id: "add-to-chat",
        icon: <IconSparkles width={14} height={14} />,
        label: m.ai_add_to_chat,
        onSelect: () => props.onAddToChat?.(props.entry),
        shortcut: ADD_TO_CHAT_SHORTCUT_LABEL,
        itemClass: "justify-between gap-3",
      });
    }
    list.push({
      id: "copy-path",
      icon: <IconClipboard width={14} height={14} />,
      label: m.tree_copy_path,
      onSelect: copyPath,
      shortcut: COPY_SHORTCUT_LABEL,
      itemClass: "justify-between gap-3",
    });
    if (props.onRename) {
      list.push({
        id: "rename",
        icon: <IconPencil width={14} height={14} />,
        label: m.tree_rename,
        onSelect: () => {
          opensField = true;
          startRename();
        },
        shortcut: RENAME_SHORTCUT_LABEL,
        itemClass: "justify-between gap-3",
      });
    }
    if (props.onRevealInFileManager) {
      list.push({
        id: "reveal",
        icon: <IconFolderOpen width={14} height={14} />,
        label: revealLabel,
        onSelect: revealInFileManager,
        shortcut: REVEAL_SHORTCUT_LABEL,
        itemClass: "justify-between gap-3",
      });
    }
    if (props.onMove) {
      list.push({
        id: "cut",
        icon: <IconScissors width={14} height={14} />,
        label: m.tree_cut,
        onSelect: () => app.setMoveClipboard({ entry: props.entry, rootId: props.rootId, mode: "cut" }),
        shortcut: CUT_SHORTCUT_LABEL,
        separatorBefore: true,
        itemClass: "justify-between gap-3",
      });
    }
    if (props.onCopy) {
      list.push({
        id: "copy",
        icon: <IconCopy width={14} height={14} />,
        label: m.tree_copy,
        onSelect: () => app.setMoveClipboard({ entry: props.entry, rootId: props.rootId, mode: "copy" }),
        shortcut: COPY_ENTRY_SHORTCUT_LABEL,
        separatorBefore: !props.onMove,
        itemClass: "justify-between gap-3",
      });
    }
    if (props.onMove || props.onCopy) {
      const clip = app.moveClipboard();
      if (isDirectory() && clip && pasteAllowed(clip, props.entry.path)) {
        list.push({
          id: "paste",
          icon: <IconClipboardPaste width={14} height={14} />,
          label: m.tree_paste,
          onSelect: doPaste,
          shortcut: PASTE_SHORTCUT_LABEL,
          itemClass: "justify-between gap-3",
        });
      }
    }
    if (props.onDelete) {
      list.push({
        id: "trash",
        icon: <IconTrash width={14} height={14} />,
        label: m.tree_move_to_trash,
        onSelect: () => props.onDelete?.(props.entry, props.rootId),
        shortcut: TRASH_SHORTCUT_LABEL,
        separatorBefore: true,
        itemClass: "justify-between gap-3",
      });
    }
    return list;
  };

  /** The command chosen in the menu opens a name field, which takes the focus.
   *  The menu can close before the request of the field is there to read. */
  let opensField = false;
  const menuKey = () => `${props.rootId}:${props.entry.path}`;

  /** After a menu of the row the tree has the focus, on that row, so its keys
   *  go on from there. A command that opened a name field keeps it there. The
   *  row can be gone by then: the tree itself still takes the focus. */
  function focusAfterMenu() {
    if (opensField) return;
    const nav = rowEl?.closest<HTMLElement>("nav.file-tree")
      ?? document.querySelector<HTMLElement>("nav.file-tree");
    if (!nav?.isConnected) return;
    if (!left) props.onFocusEntry?.(props.entry);
    nav.focus();
  }

  /** Open the tree's one shared menu for this row, from a right click or the
   *  ⋮ button, whether the row is light or full. */
  function openRowMenu(anchor: HTMLElement | { x: number; y: number }) {
    if (!menuEnabled()) return;
    opensField = false;
    void props.rowMenu.open({
      payload: { key: menuKey(), build: () => menuEntries() },
      anchor,
    }).then(() => focusAfterMenu());
  }

  /**
   * Return focus to the file-tree `<nav>` so the user can keep navigating
   * with arrow keys after exiting edit mode. Without this the focus stays
   * on the (no-longer-editable) span and the nav's keydown handler stops
   * receiving events.
   */
  function focusNav() {
    const nav = rowEl?.closest<HTMLElement>("nav.file-tree") ?? nameRef?.closest<HTMLElement>("nav.file-tree");
    nav?.focus();
  }

  /** The tree takes the focus only from the name: the person can be elsewhere
   *  by the time a refused or slow rename ends. The page tells it, not the last
   *  `blur`: a window that loses the focus sends one and keeps the name active. */
  function closeRename(request: EditRequest) {
    const field = nameFieldOf(request);
    const inName = document.activeElement === nameRef;
    // Of a row that left the page, the request knows it (`onCleanup`).
    if (!left) field.focused = inName;
    app.setEditingPath(null);
    if (inName) focusNav();
  }

  function commitRename() {
    const request = editRequest();
    if (!request || !nameRef) return;
    const field = nameFieldOf(request);
    if (field.isOver()) return;
    const next = (nameRef.textContent ?? "").trim();
    const { onRename, entry, rootId } = props;
    if (!next || next === entry.name || !onRename) {
      cancelRename();
      return;
    }
    void field.submit(next, () => onRename(entry, rootId, next)).then((renamed) => {
      // By the time a slow rename ends, another row can be in edit mode: that
      // edit is not this one's to close.
      if (renamed && app.editingPath() === request) closeRename(request);
    });
  }

  function cancelRename() {
    const request = editRequest();
    if (!request) return;
    nameFieldOf(request).cancel();
    closeRename(request);
  }

  function handleNameKeyDown(e: KeyboardEvent) {
    if (!isEditing()) return;
    // Block bubbling so the parent FileTree keyboard handler doesn't
    // consume Arrow/Home/End/etc. while editing.
    e.stopPropagation();
    if (e.key === "Enter") {
      e.preventDefault();
      commitRename();
    } else if (e.key === "Escape") {
      e.preventDefault();
      cancelRename();
    }
  }

  function handleNamePaste(e: ClipboardEvent) {
    if (!isEditing()) return;
    // Force plain-text paste so users can't drop styled HTML or newlines.
    e.preventDefault();
    const text = e.clipboardData?.getData("text/plain") ?? "";
    const cleaned = text.replace(/[\r\n]+/g, "");
    document.execCommand("insertText", false, cleaned);
  }

  const isVisible = () => props.visiblePaths().has(props.entry.path);
  const menuEnabled = () => props.showItemMenu !== false;
  const rowClass = () =>
    `tree-item ${isSelected() ? "selected" : ""} ${isDirectory() ? "directory" : "file"} ${isFocused() ? "focused" : ""} ${isCut() ? "cut-pending" : ""} ${isCopy() ? "copy-pending" : ""}`;

  function MoreButton() {
    return (
      <button
        type="button"
        class="tree-item-more focus-visible:!opacity-100 aria-expanded:!opacity-100"
        aria-label={(useLocale(), m.ai_more_options())}
        aria-expanded={props.menuOpenFor() === menuKey() ? "true" : "false"}
        onClick={(e: MouseEvent) => {
          e.stopPropagation();
          setStickyFull(true);
          openRowMenu(e.currentTarget as HTMLElement);
        }}
      >
        <IconEllipsisVertical width={14} height={14} />
      </button>
    );
  }

  function rowIcon() {
    return (
      <>
        <span
          class={`tree-icon ${isDirectory() ? "tree-chevron" : ""}`}
          onClick={(e) => { if (isDirectory()) handleChevronClick(e); }}
        >
          <Show when={isDirectory()}>
            <IconChevronRight
              width={14}
              height={14}
              class={expanded() ? "chevron-expanded" : "chevron-collapsed"}
            />
          </Show>
        </span>
        <span class={`tree-icon ${isDirectory() ? "folder-icon" : ""}`}>
          <Show
            when={isDirectory()}
            fallback={<FileIcon name={props.entry.name} />}
          >
            <IconFolder width={14} height={14} />
          </Show>
        </span>
      </>
    );
  }

  // Drag source and drop target live with the full row; the light row's
  // press makes it full and fires the press again, so a drag still starts
  // on the first try.
  const dndId = toItemDndId(props.rootId, props.entry.path);
  const dndData = (): ItemDndData => ({
    rootId: props.rootId,
    path: props.entry.path,
    name: props.entry.name,
    kind: props.entry.kind,
  });
  function dragDisabled(): boolean {
    return !props.onMove || isEditing();
  }
  const setDragRef = (el: HTMLDivElement) => {
    rowEl = el;
  };

  // A row far from the screen. No drop target, no name field, no menu state:
  // the pointer entering it makes it full first.
  function LightRow() {
    onSettled(() => rowEl ? attachTreeEventListeners(rowEl) : undefined);
    return (
      <div
        class={rowClass()}
        data-expanded={isDirectory() ? String(expanded()) : undefined}
        data-kind={props.entry.kind}
        data-path={props.entry.path}
        data-root-id={props.rootId}
        ref={setDragRef}
        style={{ "padding-left": `${indent()}px` }}
        onPointerOver={() => setStickyFull(true)}
        onPointerDown={(e) => {
          handleMouseDown(e);
          if (e.button !== 0 || !e.isPrimary) return;
          // The drag sensor binds only on a full row, so make it full and
          // fire the press again on the new element: the sensor sees it.
          setStickyFull(true);
          flush();
          if (typeof PointerEvent === "function" && rowEl) {
            rowEl.dispatchEvent(new PointerEvent("pointerdown", {
              bubbles: true, cancelable: true, pointerId: e.pointerId,
              pointerType: e.pointerType, isPrimary: true, button: 0, buttons: 1,
              clientX: e.clientX, clientY: e.clientY,
            }));
          }
        }}
        onClick={handleClick}
        onDblClick={handleDoubleClick}
        onContextMenu={(e) => {
          e.preventDefault();
          setStickyFull(true);
          openRowMenu({ x: e.clientX, y: e.clientY });
        }}
      >
        {rowIcon()}
        <span class="tree-name" spellcheck={false}>
          {props.entry.name}
        </span>
        <Show when={!isEditing() && hasUnsavedTab()}>
          <span class="tree-dirty">*</span>
        </Show>
        <Show when={!isEditing() && menuEnabled()}>
          <MoreButton />
        </Show>
      </div>
    );
  }

  // A row near the screen, or one something needs. Drag, the name field and
  // the keyboard events live here; the menu itself is the tree's one shared
  // menu, opened by the same right click and ⋮ button as a light row.
  function FullRow() {
    // ── Drag & drop (move) ────────────────────────────────────────────
    // Reuse the same @dnd-kit provider that powers workspace-root reordering —
    // native HTML5 drag never initiates reliably for these rows under WKWebView
    // (the Kobalte trigger swallows the gesture). The actual move is dispatched
    // from FileTree's onDragEnd, which carries the source/target `data` here.
    const draggable = useDraggable({
      id: dndId,
      get data() {
        return dndData();
      },
      get disabled() {
        return dragDisabled();
      },
      // No keyboard sensor: a click leaves the focus on this row, and the sensor
      // would take Enter and Space there to pick the row up. They belong to the
      // tree (`handleKeyDown` in file-tree.tsx), which acts on the marked row.
      sensors: [PointerSensor],
    });
    // Both folders and files are drop targets: dropping onto a folder moves the
    // entry inside it; dropping onto a file moves it next to that file (into the
    // file's parent). FileTree.onDragEnd resolves the destination directory.
    const droppable = useDroppable({
      id: dndId,
      get data() {
        return dndData();
      },
      get disabled() {
        return !props.onMove;
      },
    });
    const setItemRef = (el: HTMLDivElement) => {
      rowEl = el;
      draggable.ref(el);
      droppable.ref(el);
    };
    onSettled(() => rowEl ? attachTreeEventListeners(rowEl) : undefined);

    // When entering edit mode, focus the .tree-name span and select the basename.
    // A request that already has a text comes from a row the tree mounted anew:
    // the text goes on in this one. Leaving edit mode shows the entry's own name.
    createEffect(() => editRequest(), (request, before) => {
      if (!nameRef) return;
      if (!request) {
        if (before && nameRef.textContent !== props.entry.name) nameRef.textContent = props.entry.name;
        return;
      }
      // Defer to next microtask so the contenteditable attribute is in the DOM
      queueMicrotask(() => {
        if (!nameRef || left || editRequest() !== request) return;
        const field = nameFieldOf(request);
        const text = field.draft ?? props.entry.name;
        if (field.draft !== null) {
          nameRef.textContent = text;
          if (!field.focused) return;
        }
        nameRef.focus();
        const dot = props.entry.kind === "file" ? text.lastIndexOf(".") : -1;
        const end = dot > 0 ? dot : text.length;
        const firstText = nameRef.firstChild;
        if (firstText && firstText.nodeType === Node.TEXT_NODE) {
          const range = document.createRange();
          range.setStart(firstText, field.draft === null ? 0 : text.length);
          range.setEnd(firstText, field.draft === null ? end : text.length);
          const sel = window.getSelection();
          sel?.removeAllRanges();
          sel?.addRange(range);
        }
      });
    });

    /** The document on screen, in its own folder: the one selected in the tree
     *  can be another. */
    const openDocument = () => {
      if (!app.paneManager) return null;
      const pane = app.paneManager.activePane();
      const file = pane.selectedFile();
      if (!file) return null;
      const tabId = pane.tabs.activeTabId();
      return {
        path: file.path,
        rootId: documentRootId(pane),
        tabId,
        tabs: pane.tabs,
        // An earlier document had this id, and its tab is still there under a new name.
        renamedBefore: tabId === null ? null : pane.tabs.resolveTabId(tabId),
        openTabs: pane.tabs.tabs().map((tab) => tab.id),
      };
    };
    type OpenDocument = ReturnType<typeof openDocument>;

    /** The same file, or the same tab under the new name a rename gave it. */
    function isSameDocument(before: OpenDocument, now: NonNullable<OpenDocument>): boolean {
      if (!before) return false;
      if (before.path === now.path && before.rootId === now.rootId) return true;
      const oldId = before.tabId;
      // That tab was beside this one already: it is the earlier document.
      if (before.renamedBefore === now.tabId && oldId !== now.tabId && before.openTabs.includes(now.tabId!)) return false;
      return oldId !== null
        && untrack(() => !now.tabs.getTab(oldId))
        && now.tabs.resolveTabId(oldId) === now.tabId;
    }

    // If the user moves to another document while editing, cancel the rename. A
    // document that was already open, or the edited file itself, does not.
    createEffect(
      () => (isEditing() ? { document: openDocument() } : null),
      (now, before) => {
        if (!now?.document || !before || isSameDocument(before.document, now.document)) return;
        if (now.document.path === props.entry.path && now.document.rootId === props.rootId) return;
        const request = editRequest();
        // While the disk works on the name, its answer ends the edit.
        if (!request || nameFieldOf(request).busy()) return;
        keepDraft(request);
        nameFieldOf(request).leave();
        closeRename(request);
      },
    );

    return (
      <div
        class={rowClass()}
        data-expanded={isDirectory() ? String(expanded()) : undefined}
        data-kind={props.entry.kind}
        data-path={props.entry.path}
        data-root-id={props.rootId}
        ref={setItemRef}
        style={{ "padding-left": `${indent()}px` }}
        title={props.entry.path}
        onPointerDown={handleMouseDown}
        onClick={handleClick}
        onDblClick={handleDoubleClick}
        onContextMenu={(e) => {
          e.preventDefault();
          openRowMenu({ x: e.clientX, y: e.clientY });
        }}
      >
        {rowIcon()}
        <span
          ref={(el) => (nameRef = el)}
          class={["tree-name", { "tree-name-editing": isEditing() }]}
          contenteditable={isEditing()}
          role={isEditing() ? "textbox" : undefined}
          aria-readonly={editBusy() ? "true" : undefined}
          aria-invalid={editRefusal() ? "true" : undefined}
          aria-describedby={editRefusal() ? refusalId : undefined}
          spellcheck={false}
          onBeforeInput={(e) => {
            if (editBusy()) e.preventDefault();
          }}
          onInput={(e) => {
            const request = editRequest();
            if (!request) return;
            const field = nameFieldOf(request);
            // Text composed by an input method cannot be prevented above.
            if (!field.typed(e.currentTarget.textContent ?? "")) e.currentTarget.textContent = field.draft;
          }}
          onFocus={() => {
            const request = editRequest();
            if (request) nameFieldOf(request).focused = true;
          }}
          onKeyDown={handleNameKeyDown}
          onPaste={handleNamePaste}
          onBlur={() => {
            const request = editRequest();
            // Some engines send a blur when the focused row leaves the page.
            if (!request || left) return;
            const field = nameFieldOf(request);
            // The end of the field takes the focus away itself.
            if (field.isOver()) return;
            field.focused = false;
            // A name already refused is not asked for again by leaving it.
            if (!field.isRefused()) commitRename();
          }}
          onClick={(e) => {
            if (isEditing()) e.stopPropagation();
          }}
          onMouseDown={(e) => {
            if (isEditing()) e.stopPropagation();
          }}
        >
          {props.entry.name}
        </span>
        <Show when={!isEditing() && hasUnsavedTab()}>
          <span class="tree-dirty">*</span>
        </Show>
        <Show when={!isEditing() && menuEnabled()}>
          <MoreButton />
        </Show>
      </div>
    );
  }

  return (
    <div
      class={["tree-item-wrapper", { "drop-into": siblingDropParent() !== null && isDirectory() && siblingDropParent()!.path === props.entry.path && siblingDropParent()!.rootId === props.rootId }]}
      ref={(el) => (wrapperEl = el)}
      style={isVisible() ? undefined : { display: "none" }}
    >
      <Show when={full()} fallback={<LightRow />}>
        <FullRow />
      </Show>
      <Show when={editRequest()} keyed>
        {(request) => (
          <NameRefusalNote field={nameFieldOf(request)} id={refusalId} indent={indent()} />
        )}
      </Show>
      <Show when={isDirectory() && (expanded() || props.forceExpand)}>
        <Show when={createRequest()} keyed>
          {(request) => (
            <NewEntryRow
              request={request}
              indent={(props.depth + 1) * INDENT_PER_DEPTH + BASE_PADDING}
              onCreate={props.onCreate}
            />
          )}
        </Show>
        <For each={props.entry.children ?? []}>
          {(child) => (
            <FileTreeItem
              depth={props.depth + 1}
              entry={child}
              visiblePaths={props.visiblePaths}
              isExpanded={props.isExpanded}
              onSetExpanded={props.onSetExpanded}
              focusedPath={props.focusedPath}
              forceExpand={props.forceExpand}
              rootId={props.rootId}
              selectedPath={props.selectedPath}
              onCopyPath={props.onCopyPath}
              onRevealInFileManager={props.onRevealInFileManager}
              onRename={props.onRename}
              onDelete={props.onDelete}
              onSelect={props.onSelect}
              onFocusEntry={props.onFocusEntry}
              onOpenInNewTab={props.onOpenInNewTab}
              onAddToChat={props.onAddToChat}
              onDoubleClickFile={props.onDoubleClickFile}
              onCreate={props.onCreate}
              onMove={props.onMove}
              onCopy={props.onCopy}
              showItemMenu={props.showItemMenu}
              rowMenu={props.rowMenu}
              menuOpenFor={props.menuOpenFor}
            />
          )}
        </For>
      </Show>
    </div>
  );
}
