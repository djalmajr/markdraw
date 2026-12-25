import { createSignal, createUniqueId, createMemo, For, onCleanup, Show, createEffect, untrack } from "solid-js";
import { DragDropProvider, DragOverlay, useDraggable, useDroppable } from "../lib/dnd/index.ts";
import * as m from "@markdraw/i18n";
import { useLocale } from "@markdraw/i18n/solid";
import { FileTreeItem } from "./file-tree-item.tsx";
import { type ItemDndData, isItemDndId, setSiblingDropParent, siblingDropParent } from "./tree-dnd.ts";
import { NewEntryRow } from "./create-row.tsx";
import { nameFieldOf, shortEntryName } from "./file-tree-name-field.tsx";
import { useApp } from "../context/app-context.tsx";
import {
  createFileTreeExpansion,
  type FileTreeExpansion,
} from "../composables/create-file-tree-expansion.ts";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import { Switch, SwitchControl, SwitchThumb } from "./ui/switch.tsx";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
} from "./ui/context-menu.tsx";
import { showToast } from "./ui/toast.tsx";
import { confirm } from "./confirm-dialog.tsx";
import IconChevronRight from "~icons/lucide/chevron-right";
import CollapseIcon from "~icons/fluent/arrow-between-up-20-filled";
import ExpandIcon from "~icons/fluent/arrow-between-down-20-filled";
import IconSlidersHorizontal from "~icons/lucide/sliders-horizontal";
import IconX from "~icons/lucide/x";
import IconFolderOpen from "~icons/lucide/folder-open";
import IconFolder from "~icons/lucide/folder";
import IconFile from "~icons/lucide/file";
import IconEllipsisVertical from "~icons/lucide/ellipsis-vertical";
import IconFilePlus from "~icons/lucide/file-plus";
import IconFolderPlus from "~icons/lucide/folder-plus";
import IconClipboard from "~icons/lucide/clipboard-copy";
import IconClipboardPaste from "~icons/lucide/clipboard-paste";
import IconSparkles from "~icons/lucide/sparkles";
import IconFolderX from "~icons/lucide/folder-x";
import { isTreeVisibleFileType } from "@markdraw/core/file-type-visibility.ts";
import type { FSEntry, WorkspaceRoot } from "@markdraw/core/types.ts";

export interface ExpandAction {
  action: "expand" | "collapse";
  version: number;
}

const TEXT_EDITING_KEYS = new Set([
  "ArrowDown", "ArrowLeft", "ArrowRight", "ArrowUp", "Backspace", "Delete", "End", "Home", "Insert",
]);
const TEXT_EDITING_LETTERS = new Set(["a", "c", "v", "x", "y", "z"]);
const TEXT_EDITING_SHIFT_LETTERS = new Set(["v", "z"]);

/** A key a text field uses itself: what is typed, and the keys that move in,
 *  select, copy or undo text. Every other combination is the app's. */
function isTextFieldKey(e: KeyboardEvent): boolean {
  if (TEXT_EDITING_KEYS.has(e.key)) return true;
  if (e.metaKey || e.ctrlKey) {
    const letters = e.shiftKey ? TEXT_EDITING_SHIFT_LETTERS : TEXT_EDITING_LETTERS;
    return !e.altKey && letters.has(e.key.toLowerCase());
  }
  return !e.altKey && !/^F\d+$/.test(e.key);
}

interface FileTreeProps {
  roots: WorkspaceRoot[];
  selectedPath: string | null;
  selectedRootId: string | null;
  /** MRK-116: host-owned expansion state (create-file-tree-expansion). The
   *  app shell passes one so folder expansion survives the sidebar's
   *  `<Show>` unmounting this tree; when omitted, standalone mounts fall
   *  back to a per-instance store — the pre-MRK-116 behaviour. */
  expansion?: FileTreeExpansion;
  showHiddenEntries?: boolean;
  showAllDirs?: boolean;
  showAllFiles?: boolean;
  /** Desktop-only: paired with `onToggleRespectGitignore`, drives a
   *  new dropdown item that filters tree entries through the
   *  workspace's `.gitignore`. The Chrome extension passes nothing
   *  (no FS access) and the toggle is hidden. */
  respectGitignore?: boolean;
  onCloseRoot?: (rootId: string) => void;
  /** MRK-106: runs the existing Open Folder command from the tree's
   *  free-area context menu. When omitted the item is hidden. */
  onOpenFolder?: () => void;
  /** MRK-106: closes every workspace root — the free-area menu confirms
   *  with the workspace count first. Desktop-only; when omitted, or with
   *  no workspace open, the Close All Workspaces item is hidden. */
  onCloseAllWorkspaces?: () => void | Promise<void>;
  onCopyPath?: (entry: FSEntry, rootId: string) => void | Promise<void>;
  onRevealInFileManager?: (entry: FSEntry, rootId: string) => void | Promise<void>;
  onRename?: (entry: FSEntry, rootId: string, newName: string) => Promise<void>;
  /** Desktop-only: commit an inline-created file/folder under `parentPath`
   *  ("" = workspace root). When omitted, New File/Folder entries are hidden. */
  onCreate?: (parentPath: string, name: string, kind: "file" | "folder", rootId: string) => void | Promise<void>;
  /** Desktop-only: move an entry into a directory ("" = workspace root).
   *  Powers tree drag & drop and the Cut/Paste menu entries. */
  onMove?: (entry: FSEntry, targetDirRel: string, rootId: string, targetRootId?: string) => void | Promise<void>;
  /** Desktop-only: copy an entry into a directory ("" = workspace root),
   *  auto-numbering on collision. Powers Copy/Paste + ⌘C/⌘V. */
  onCopy?: (entry: FSEntry, targetDirRel: string, rootId: string, targetRootId?: string) => void | Promise<void>;
  onDelete?: (entry: FSEntry, rootId: string) => Promise<void>;
  onReorderRoots?: (newOrder: string[]) => void;
  onSelect: (entry: FSEntry, rootId: string) => void;
  onOpenInNewTab?: (entry: FSEntry, rootId: string) => void;
  /** Attach a file to the AI chat as context (desktop-only). */
  onAddToChat?: (entry: FSEntry, rootId: string) => void;
  onDoubleClickFile?: (entry: FSEntry, rootId: string) => void;
  onToggleRootCollapsed?: (rootId: string) => void;
  onToggleShowHiddenEntries?: () => void;
  onToggleShowAllDirs?: () => void;
  onToggleShowAllFiles?: () => void;
  /** Desktop-only: flips the `respectGitignore` preference. When
   *  undefined the dropdown item is hidden — matches the existing
   *  pattern with the other three visibility toggles. */
  onToggleRespectGitignore?: () => void;
  /** Forwarded to each `FileTreeItem`. Hides the per-item three-dot
   *  dropdown and the right-click context menu when false. Used by the
   *  extension where the only menu entry would be "Copy path" of a
   *  workspace-relative string. Defaults to true. */
  showItemMenu?: boolean;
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
function computeVisiblePaths(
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
        const dirAllowed = showAllDirs || childrenVisible;
        const lowerPath = entry.path.toLowerCase();
        const dirMatchesSearch =
          !lowerSearch ||
          entry.name.toLowerCase().includes(lowerSearch) ||
          lowerPath.includes(lowerSearch);
        if (dirAllowed && (!lowerSearch || childrenVisible || dirMatchesSearch)) {
          result.add(entry.path);
          anyVisible = true;
        }
      } else {
        // MRK-96: the visible-type rule lives in the shared predicate so
        // Quick Open (app-shell.tsx `quickOpenFiles`) honours the same
        // "Show All Files" preference instead of re-listing extensions.
        const typeAllowed = showAllFiles || isTreeVisibleFileType(entry.name);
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

const ROOT_DND_PREFIX = "root::";

function toRootDndId(rootId: string): string {
  return `${ROOT_DND_PREFIX}${rootId}`;
}

function fromRootDndId(dndId: unknown): string | null {
  if (typeof dndId !== "string") return null;
  if (!dndId.startsWith(ROOT_DND_PREFIX)) return null;
  return dndId.slice(ROOT_DND_PREFIX.length);
}

/** The requests for a name field whose place was already opened. Outside the
 *  tree: hiding and showing the sidebar mounts a new one. */
const openedRequests = new WeakSet<object>();

export function FileTree(props: FileTreeProps) {
  const app = useApp();
  const [filterText, setFilterText] = createSignal("");
  const isFiltering = () => filterText().length > 0;
  let filterRef: HTMLInputElement | undefined;
  // The single "active" tree node — a file OR a folder. Drives the `.selected`
  // highlight and keyboard target alike, so a folder selects exactly like a
  // file (and can be selected with no file open). Synced from the open file
  // and updated on click / keyboard navigation.
  const [focusedPath, setFocusedPath] = createSignal<string | null>(null);
  const [activeRootId, setActiveRootId] = createSignal<string | null>(null);
  const selectNode = (path: string | null, rootId: string | null) => {
    setFocusedPath(path);
    setActiveRootId(rootId);
  };
  const [expandActions, setExpandActions] = createSignal<Record<string, ExpandAction>>({});
  const [activeDragRootId, setActiveDragRootId] = createSignal<string | null>(null);
  // MRK-116: the expanded-set bookkeeping (a frozen Set per root, replaced
  // to trigger reactivity — outside FileTreeItem so it survives entry
  // reconciliation) now lives in the host-owned store, so hiding the
  // sidebar — which unmounts this component — no longer drops it. The
  // fallback keeps standalone mounts on the old per-instance behaviour.
  const expansion = props.expansion ?? createFileTreeExpansion();

  // When selection changes (e.g. tab activation), ensure all ancestor
  // directories are expanded and scroll into view. Only runs when the
  // selectedPath actually changes, so manual collapse isn't undone.
  let lastRevealedPath: string | null = null;
  let lastRevealedRootId: string | null = null;
  createEffect(
    () => ({ path: props.selectedPath, root: props.selectedRootId }),
    ({ path: sel, root: rootId }) => {
      if (!sel || !rootId) {
        lastRevealedPath = sel;
        lastRevealedRootId = rootId;
        return;
      }
      if (sel === lastRevealedPath && rootId === lastRevealedRootId) return;
      lastRevealedPath = sel;
      lastRevealedRootId = rootId;

      if (sel.includes("/")) {
        const parts = sel.split("/");
        const ancestors: string[] = [];
        for (let i = 1; i < parts.length; i++) {
          ancestors.push(parts.slice(0, i).join("/"));
        }
        untrack(() => expansion.expandPaths(rootId, ancestors));
      }

      queueMicrotask(() => {
        // The name field of a new entry scrolls to itself when it takes the
        // focus; scrolling to the open file could push it out of view.
        if (!navRef || navRef.querySelector(".tree-create-input")) return;
        const el = navRef.querySelector<HTMLElement>(
          `.tree-item[data-path="${CSS.escape(sel)}"][data-root-id="${CSS.escape(rootId)}"]`,
        );
        el?.scrollIntoView({ behavior: "smooth", block: "center", inline: "nearest" });
      });
    },
  );

  /** The folders the name field of a new entry sits in, outermost first (none
   *  at the top of a workspace). Null when the tree has no place for it: the
   *  workspace is closed, or its folder is not listed. */
  function createTargetDirs(): string[] | null {
    const target = app.creatingAt();
    const root = target && findRoot(target.rootId);
    if (!target || !root) return null;
    if (!target.parentPath) return [];
    const parts = target.parentPath.split("/");
    const dirs = parts.map((_, i) => parts.slice(0, i + 1).join("/"));
    let entries = root.entries;
    for (const path of dirs) {
      const dir = entries.find((entry) => entry.kind === "directory" && entry.path === path);
      if (!dir) return null;
      entries = dir.children ?? [];
    }
    return dirs;
  }

  // The name field is a row inside its folder: open that folder, the folders
  // above it and the workspace, or the field has no place on the screen. Once
  // for each request: what the person opens or closes after it stays.
  let nameRequest: ReturnType<typeof app.creatingAt> = null;
  let renameRequest: ReturnType<typeof app.editingPath> = null;
  createEffect(
    () => app.creatingAt(),
    (target) => {
      if (nameRequest && nameRequest !== target) nameFieldOf(nameRequest).leave();
      nameRequest = target;
      if (!target || openedRequests.has(target)) return;
      openedRequests.add(target);
      untrack(() => {
        const dirs = createTargetDirs();
        if (!dirs) {
          app.setCreatingAt(null);
          const name = shortEntryName(target.parentPath || target.rootId);
          showToast({ title: m.tree_create_no_place({ name }), variant: "error", duration: 8000 });
          return;
        }
        if (findRoot(target.rootId)?.collapsed) props.onToggleRootCollapsed?.(target.rootId);
        expansion.expandPaths(target.rootId, dirs);
      });
    },
  );

  /** The folders of the name field while the tree draws it, null otherwise. */
  const fieldDirs = createMemo(() => {
    const target = app.creatingAt();
    const dirs = createTargetDirs();
    if (!target || !dirs || findRoot(target.rootId)?.collapsed) return null;
    const open = isFiltering() || dirs.every((path) => expansion.isPathExpanded(target.rootId, path));
    return open ? { rootId: target.rootId, dirs } : null;
  });

  // A request whose field was on the screen ends when its place goes away: the
  // folder is deleted or closed, or its workspace is.
  const drawnRequests = new WeakSet<object>();
  createEffect(
    () => ({ target: app.creatingAt(), drawn: fieldDirs() !== null }),
    ({ target, drawn }) => {
      if (!target) return;
      if (drawn) drawnRequests.add(target);
      else if (drawnRequests.has(target)) app.setCreatingAt(null);
    },
  );

  // The tree leaves the page with its sidebar or with the last workspace, and
  // takes both fields with it. The app state ends the request for a new entry.
  onCleanup(() => {
    const requests = [nameRequest, renameRequest];
    queueMicrotask(() => {
      for (const request of requests) if (request) nameFieldOf(request).leave();
      if (renameRequest && app.editingPath() === renameRequest) app.setEditingPath(null);
    });
  });

  function isListed(target: { path: string; rootId: string }): boolean {
    let entries = findRoot(target.rootId)?.entries;
    while (entries) {
      const entry: FSEntry | undefined = entries.find(
        ({ path }) => path === target.path || target.path.startsWith(`${path}/`),
      );
      if (entry?.path === target.path) return true;
      entries = entry?.children;
    }
    return false;
  }

  // A rename ends with its workspace or its entry. The disk gives the new name
  // before it answers, so an entry missing then is the rename at work.
  createEffect(
    () => {
      const request = app.editingPath();
      const gone = !!request
        && (!findRoot(request.rootId) || (!nameFieldOf(request).busy() && !isListed(request)));
      return { request, gone };
    },
    ({ request, gone }) => {
      if (renameRequest && renameRequest !== request) nameFieldOf(renameRequest).leave();
      renameRequest = request;
      if (gone) app.setEditingPath(null);
    },
  );

  const reorderHintId = createUniqueId();
  let suppressRootClickUntil = 0;
  let navRef: HTMLDivElement | undefined;

  // ── Free-area context menu (MRK-106) ─────────────────────────────────
  // Right-click outside every row and root header (or Shift+F10 / the Menu
  // key with the tree focused) opens this menu: Open Folder… and — with at
  // least one workspace open — Close All Workspaces behind a confirmation
  // dialog. Rows and root headers keep their own right-click behaviour.
  const [freeAreaMenuOpen, setFreeAreaMenuOpen] = createSignal(false);
  const [freeAreaMenuAnchor, setFreeAreaMenuAnchor] = createSignal<
    HTMLElement | { x: number; y: number } | null
  >(null);

  function openFreeAreaMenu(anchor: HTMLElement | { x: number; y: number }) {
    setFreeAreaMenuAnchor(anchor);
    setFreeAreaMenuOpen(true);
  }

  function handleListContextMenu(e: MouseEvent) {
    // The row's own ContextMenu (and the root header's absence of one)
    // wins inside rows and root blocks; only the free area opens this menu.
    if ((e.target as Element | null)?.closest(".tree-item, .workspace-root-block")) return;
    e.preventDefault();
    openFreeAreaMenu({ x: e.clientX, y: e.clientY });
  }

  function openFreeAreaMenuFromKeyboard() {
    // Anchor to the list itself: the menu opens beside the tree area.
    if (navRef) openFreeAreaMenu(navRef);
  }

  async function handleFreeAreaCloseAll() {
    const count = props.roots.length;
    const confirmed = await confirm({
      title: m.tree_close_all_workspaces(),
      description: count === 1
        ? m.tree_close_all_workspaces_count_one()
        : m.tree_close_all_workspaces_count({ count }),
      confirmLabel: m.tree_close_all_workspaces_confirm(),
      cancelLabel: m.dialog_cancel(),
      variant: "destructive",
    });
    // Cancel (or a dismissed dialog) changes nothing.
    if (!confirmed) return;
    await props.onCloseAllWorkspaces?.();
  }

  const defaultExpandAction: ExpandAction = { action: "collapse", version: 0 };

  const canReorderRoots = createMemo(() => !!props.onReorderRoots && props.roots.length > 1);

  // ── Root drag-and-drop reordering ──────────────────────────────────────

  function handleProviderDragStart(event: any) {
    if (!canReorderRoots()) return;
    const sourceRootId = fromRootDndId(event?.operation?.source?.id);
    setActiveDragRootId(sourceRootId);
  }

  // While dragging an entry, mark the *parent folder* of a hovered sibling file
  // as the drop zone (dashed) — not the sibling row itself. Dropping straight
  // onto a folder leaves siblingDropParent null (that folder shows its own
  // solid highlight instead).
  function handleProviderDragOver(event: any) {
    if (!isItemDndId(event?.operation?.source?.id)) {
      setSiblingDropParent(null);
      return;
    }
    const tgtId = event?.operation?.target?.id;
    // Resolve the *destination folder* — a folder hovered directly, the parent
    // of a hovered sibling file, or a workspace root's top level. Highlighting
    // that single folder (not the hovered row) keeps the indicator stable: a
    // folder and the files inside it all map to the same destination, so there
    // is no flicker as the pointer moves between them.
    if (isItemDndId(tgtId)) {
      const tgt = event?.operation?.target?.data as ItemDndData | undefined;
      if (tgt) {
        const dir = tgt.kind === "directory"
          ? tgt.path
          : (tgt.path.includes("/") ? tgt.path.slice(0, tgt.path.lastIndexOf("/")) : "");
        setSiblingDropParent({ path: dir, rootId: tgt.rootId });
        return;
      }
    }
    const rootId = fromRootDndId(tgtId);
    if (rootId) {
      setSiblingDropParent({ path: "", rootId });
      return;
    }
    setSiblingDropParent(null);
  }

  function handleProviderDragEnd(event: any) {
    setSiblingDropParent(null);
    // Entry move (drag a file/folder onto a folder, a sibling file, or a
    // workspace root). Distinct from root reordering by the source id
    // namespace. Resolves the destination dir + root, then forwards to
    // handleMove (which guards no-ops, folder-into-itself, and overwrites,
    // and handles cross-workspace moves).
    if (isItemDndId(event?.operation?.source?.id)) {
      const src = event?.operation?.source?.data as ItemDndData | undefined;
      const targetId = event?.operation?.target?.id;
      if (!event?.canceled && src && props.onMove && targetId) {
        let targetRootId: string | null = null;
        let targetDir: string | null = null;
        if (isItemDndId(targetId)) {
          const tgt = event?.operation?.target?.data as ItemDndData | undefined;
          if (tgt) {
            targetRootId = tgt.rootId;
            // Onto a folder → inside it; onto a file → its parent dir.
            targetDir = tgt.kind === "directory"
              ? tgt.path
              : (tgt.path.includes("/") ? tgt.path.slice(0, tgt.path.lastIndexOf("/")) : "");
          }
        } else {
          // Dropped on a workspace-root header → that root's top level.
          const rootId = fromRootDndId(targetId);
          if (rootId) {
            targetRootId = rootId;
            targetDir = "";
          }
        }
        if (targetRootId !== null && targetDir !== null) {
          void Promise.resolve(
            props.onMove({ name: src.name, path: src.path, kind: src.kind }, targetDir, src.rootId, targetRootId),
          ).catch(() => {});
        }
      }
      return;
    }

    const sourceRootId =
      fromRootDndId(event?.operation?.source?.id) ??
      activeDragRootId();
    const targetRootId = fromRootDndId(event?.operation?.target?.id);
    setActiveDragRootId(null);

    if (sourceRootId) {
      suppressRootClickUntil = Date.now() + 150;
    }

    if (event?.canceled) return;
    if (!sourceRootId || !targetRootId || sourceRootId === targetRootId || !props.onReorderRoots) {
      return;
    }

    const newOrder = props.roots.map((r) => r.id);
    const sourceIdx = newOrder.indexOf(sourceRootId);
    const targetIdx = newOrder.indexOf(targetRootId);

    if (sourceIdx === -1 || targetIdx === -1) return;

    const sourceVal = newOrder[sourceIdx];
    const targetVal = newOrder[targetIdx];
    newOrder[sourceIdx] = targetVal;
    newOrder[targetIdx] = sourceVal;
    props.onReorderRoots(newOrder);
  }

  function getRootNameByDndId(dndId: unknown): string {
    const rootId = fromRootDndId(dndId);
    if (!rootId) return "";
    return props.roots.find((root) => root.id === rootId)?.name ?? rootId;
  }

  interface RootHeaderProps {
    rootId: string;
    root: () => WorkspaceRoot;
    visiblePaths: () => Set<string>;
    rootFocusedPath: () => string | null;
    rootSelectedPath: () => string | null;
  }

  function RootHeader(propsRoot: RootHeaderProps) {
    const rootId = propsRoot.rootId;
    const dndId = toRootDndId(rootId);
    function dragDisabled(): boolean {
      return !canReorderRoots();
    }
    function dropDisabled(): boolean {
      return !canReorderRoots() && !props.onMove;
    }
    const dndData = () => ({ name: propsRoot.root().name });
    // Keeps the default sensors: the keyboard drag starts only on the handle,
    // whose one purpose is to reorder.
    const draggable = useDraggable({
      id: dndId,
      get data() {
        return dndData();
      },
      get disabled() {
        return dragDisabled();
      },
    });
    // Droppable for BOTH root reordering and as a destination for entries
    // dragged onto the workspace header (move to that root's top level).
    const droppable = useDroppable({
      id: dndId,
      get data() {
        return dndData();
      },
      get disabled() {
        return dropDisabled();
      },
    });

    const isDropTarget = () => {
      // Root reorder hover, OR a sibling drop whose parent is this root's top
      // level (path "") — same dashed affordance as a folder sibling drop.
      if (droppable.isDropTarget() && activeDragRootId() !== rootId) return true;
      const s = siblingDropParent();
      return !!s && s.path === "" && s.rootId === rootId;
    };
    const isRootCollapsed = () => propsRoot.root().collapsed;
    const currentExpandAction = () => expandActions()[rootId] ?? null;

    const nextRootBulkAction = (): ExpandAction["action"] => {
      const current = currentExpandAction();
      if (!current) return "expand";
      return current.action === "expand" ? "collapse" : "expand";
    };

    function triggerRootExpandAll() {
      setExpandActions((prev) => {
        const current = prev[rootId] ?? defaultExpandAction;
        return {
          ...prev,
          [rootId]: { action: "expand", version: current.version + 1 },
        };
      });
    }

    function triggerRootCollapseAll() {
      setExpandActions((prev) => {
        const current = prev[rootId] ?? defaultExpandAction;
        return {
          ...prev,
          [rootId]: { action: "collapse", version: current.version + 1 },
        };
      });
    }

    /** As in the menu of a row: the tree goes on from this workspace, unless
     *  the command opens a name field or closes the workspace. */
    let opensField = false;
    let closes = false;
    function focusAfterMenu(): HTMLElement | "none" {
      const nav = navRef?.closest<HTMLElement>("nav.file-tree");
      if (opensField || !nav) return "none";
      if (!closes) selectNode("", rootId);
      return nav;
    }

    /** The new entry asked for at the top of this workspace. */
    const createRequest = () => {
      const target = app.creatingAt();
      return target && target.parentPath === "" && target.rootId === rootId ? target : null;
    };

    function toggleRoot() {
      setExpandActions((prev) => {
        if (!(rootId in prev)) return prev;
        const next = { ...prev };
        delete next[rootId];
        return next;
      });
      props.onToggleRootCollapsed?.(rootId);
    }

    return (
      <div
        class={["workspace-root-block", {
          "drag-over": isDropTarget(),
          "dragging": draggable.isDragging(),
        }]}
        
      >
        <div
          class={["workspace-root-header", {
            "workspace-root-active": activeRootId() === rootId && focusedPath() === "",
            "draggable-root": canReorderRoots(),
          }]}
          
          ref={(el: HTMLDivElement) => {
            draggable.ref(el);
            droppable.ref(el);
          }}
          onClick={(e) => {
            // The menu of the workspace is outside its row in the page.
            if (!e.currentTarget.contains(e.target as Node)) return;
            if (Date.now() < suppressRootClickUntil) return;
            // Match child folders: a row click selects the root (so ⌘V targets
            // its top level); expand/collapse is the chevron's (or dbl-click's)
            // job.
            selectNode("", rootId);
          }}
          onDblClick={(e) => { if (e.currentTarget.contains(e.target as Node)) toggleRoot(); }}
        >
          <div class="workspace-root-main">
            <Show when={canReorderRoots()}>
              <span
                class="workspace-root-drag-handle"
                aria-label={(useLocale(), m.tree_reorder_root())}
                title={(useLocale(), m.tree_drag_to_reorder())}
                aria-describedby={reorderHintId}
                ref={draggable.handleRef}
                onKeyDown={(e: KeyboardEvent) => {
                  // The keyboard drag already used this key (an arrow, the key
                  // that drops): the tree must not act on it too.
                  if (e.defaultPrevented) e.stopPropagation();
                }}
                onClick={(e: MouseEvent) => e.stopPropagation()}
              />
            </Show>
            <span
              class="tree-icon tree-chevron"
              onClick={(e: MouseEvent) => {
                e.stopPropagation();
                toggleRoot();
              }}
            >
              <IconChevronRight
                width={14}
                height={14}
                class={!propsRoot.root().collapsed ? "chevron-expanded" : "chevron-collapsed"}
              />
            </span>
            <span class="tree-icon workspace-root-icon">
              <IconFolderOpen width={14} height={14} />
            </span>
            <span class="workspace-root-name">{propsRoot.root().name}</span>
          </div>
          <div class="workspace-root-actions">
            <DropdownMenu onOpenChange={(open: boolean) => { if (open) opensField = closes = false; }}>
              <DropdownMenuTrigger
                as="button"
                class="workspace-root-btn"
                aria-label={(useLocale(), m.tree_workspace_actions())}
                title={(useLocale(), m.tree_workspace_actions())}
                onClick={(e: MouseEvent) => e.stopPropagation()}
              >
                <IconEllipsisVertical width={14} height={14} />
              </DropdownMenuTrigger>
              <DropdownMenuContent class="min-w-48" finalFocus={focusAfterMenu}>
                <Show when={props.onCreate}>
                  <DropdownMenuItem
                    class="gap-2"
                    onSelect={() => {
                      opensField = true;
                      if (propsRoot.root().collapsed) props.onToggleRootCollapsed?.(rootId);
                      app.setCreatingAt({ parentPath: "", rootId, kind: "file" });
                    }}
                  >
                    <span class="flex items-center gap-2"><IconFilePlus width={14} height={14} /> {(useLocale(), m.tree_new_file())}</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    class="gap-2"
                    onSelect={() => {
                      opensField = true;
                      if (propsRoot.root().collapsed) props.onToggleRootCollapsed?.(rootId);
                      app.setCreatingAt({ parentPath: "", rootId, kind: "folder" });
                    }}
                  >
                    <span class="flex items-center gap-2"><IconFolderPlus width={14} height={14} /> {(useLocale(), m.tree_new_folder())}</span>
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                </Show>
                <Show when={(() => {
                  const c = app.moveClipboard();
                  if (!c) return false;
                  if (c.mode === "copy") return !!props.onCopy;
                  // Cut to this root's top makes sense unless it is already a
                  // top-level entry of THIS same root (a no-op).
                  return props.onMove && (c.rootId !== rootId || c.entry.path.includes("/"));
                })()}>
                  <DropdownMenuItem
                    class="gap-2"
                    onSelect={() => {
                      const c = app.moveClipboard();
                      if (!c) return;
                      app.setMoveClipboard(null);
                      const handler = c.mode === "cut" ? props.onMove : props.onCopy;
                      void Promise.resolve(handler?.(c.entry, "", c.rootId, rootId)).catch(() => {});
                    }}
                  >
                    <span class="flex items-center gap-2"><IconClipboardPaste width={14} height={14} /> {(useLocale(), m.tree_paste())}</span>
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                </Show>
                <Show when={props.onAddToChat}>
                  {/* The whole workspace as a chat context chip — the host
                      builds a subtree listing for the pseudo-entry (path ""). */}
                  <DropdownMenuItem
                    class="gap-2"
                    onSelect={() =>
                      props.onAddToChat?.(
                        { kind: "directory", name: propsRoot.root().name, path: "" },
                        rootId,
                      )
                    }
                  >
                    <span class="flex items-center gap-2"><IconSparkles width={14} height={14} /> {(useLocale(), m.ai_add_to_chat())}</span>
                  </DropdownMenuItem>
                </Show>
                <DropdownMenuItem
                  class="gap-2"
                  onSelect={() => {
                    if (nextRootBulkAction() === "expand") {
                      if (isRootCollapsed()) props.onToggleRootCollapsed?.(rootId);
                      triggerRootExpandAll();
                    } else {
                      triggerRootCollapseAll();
                    }
                  }}
                >
                  <span class="flex items-center gap-2">
                    <Show when={nextRootBulkAction() === "expand"} fallback={<CollapseIcon width={14} height={14} />}>
                      <ExpandIcon width={14} height={14} />
                    </Show>
                    {(useLocale(), nextRootBulkAction() === "expand" ? m.tree_expand_all() : m.tree_collapse_all())}
                  </span>
                </DropdownMenuItem>
                <Show when={props.onRevealInFileManager}>
                  <DropdownMenuItem
                    class="gap-2"
                    onSelect={() => props.onRevealInFileManager!({ name: propsRoot.root().name, kind: "directory", path: "" }, rootId)}
                  >
                    <span class="flex items-center gap-2"><IconFolderOpen width={14} height={14} /> {(useLocale(), m.tree_reveal_file_manager())}</span>
                  </DropdownMenuItem>
                </Show>
                <Show when={props.onCopyPath}>
                  <DropdownMenuItem
                    class="gap-2"
                    onSelect={() => props.onCopyPath!({ name: propsRoot.root().name, kind: "directory", path: "" }, rootId)}
                  >
                    <span class="flex items-center gap-2"><IconClipboard width={14} height={14} /> {(useLocale(), m.tree_copy_path())}</span>
                  </DropdownMenuItem>
                </Show>
                <Show when={props.onCloseRoot}>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    class="gap-2"
                    onSelect={() => {
                      closes = true;
                      props.onCloseRoot!(rootId);
                    }}
                  >
                    <span class="flex items-center gap-2"><IconFolderX width={14} height={14} /> {(useLocale(), m.tree_close_workspace())}</span>
                  </DropdownMenuItem>
                </Show>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
        <Show when={!propsRoot.root().collapsed}>
          <Show when={createRequest()} keyed>
            {(request) => <NewEntryRow request={request} indent={24} onCreate={props.onCreate} />}
          </Show>
          <For each={propsRoot.root().entries}>
            {(entry) => (
              <FileTreeItem
                depth={1}
                entry={entry}
                visiblePaths={propsRoot.visiblePaths}
                expandAction={expandActions()[rootId] ?? defaultExpandAction}
                isExpanded={(path) => expansion.isPathExpanded(rootId, path)}
                onSetExpanded={(path, exp) => expansion.setPathExpanded(rootId, path, exp)}
                focusedPath={propsRoot.rootFocusedPath()}
                forceExpand={isFiltering()}
                rootId={rootId}
                selectedPath={propsRoot.rootSelectedPath()}
                onCopyPath={props.onCopyPath}
                onRevealInFileManager={props.onRevealInFileManager}
                onRename={props.onRename}
                onDelete={props.onDelete}
                onSelect={(e) => { selectNode(e.path, rootId); props.onSelect(e, rootId); }}
                onFocusEntry={(e) => selectNode(e.path, rootId)}
                onOpenInNewTab={props.onOpenInNewTab ? (e) => props.onOpenInNewTab!(e, rootId) : undefined}
                onAddToChat={props.onAddToChat ? (e) => props.onAddToChat!(e, rootId) : undefined}
                onDoubleClickFile={props.onDoubleClickFile ? (e) => props.onDoubleClickFile!(e, rootId) : undefined}
                onCreate={props.onCreate}
                onMove={props.onMove}
                onCopy={props.onCopy}
                showItemMenu={props.showItemMenu}
              />
            )}
          </For>
        </Show>
      </div>
    );
  }

  // ── Focus / keyboard ───────────────────────────────────────────────────

  // Sync the active node when the open file changes (e.g. opened elsewhere).
  createEffect(
    () => ({ path: props.selectedPath, root: props.selectedRootId }),
    ({ path: sel, root }) => {
      if (sel) selectNode(sel, root ?? activeRootId());
    },
  );

  const rootIds = createMemo(() => props.roots.map((r) => r.id));

  // The current row leaves with its workspace: go on from the open file.
  createEffect(
    () => {
      const current = activeRootId();
      return current !== null && !rootIds().includes(current);
    },
    (gone) => {
      if (!gone) return;
      untrack(() => {
        const open = props.selectedRootId;
        if (open !== null && rootIds().includes(open)) selectNode(props.selectedPath, open);
        else selectNode(null, null);
      });
    },
  );

  // MRK-116 (review F1): pruning a closed root's expansion entry belongs to
  // the store's owner (AppShell), not this component — closing the LAST
  // workspace unmounts the sidebar (and this tree) before a tree-owned
  // effect could run, which used to leave the closed root's entry behind.

  function findRoot(rootId: string): WorkspaceRoot | undefined {
    return props.roots.find((r) => r.id === rootId);
  }

  const hasAnyEntries = createMemo(() => {
    const showAllDirs = props.showAllDirs ?? false;
    const showAllFiles = props.showAllFiles ?? false;
    const text = filterText();
    return props.roots.some(
      (r) => computeVisiblePaths(r.entries, showAllDirs, showAllFiles, text).size > 0,
    );
  });

  function getVisibleItems(): HTMLElement[] {
    if (!navRef) return [];
    // offsetParent is null when the element (or any ancestor) has display:none,
    // which is how we hide entries that don't pass the current filter.
    return Array.from(navRef.querySelectorAll<HTMLElement>(".tree-item"))
      .filter((el) => el.offsetParent !== null);
  }

  function findFocusedIndex(items: HTMLElement[]): number {
    const fp = focusedPath();
    if (!fp) return -1;
    const root = activeRootId();
    return items.findIndex(
      (el) => el.dataset.path === fp && (!root || el.dataset.rootId === root),
    );
  }

  function moveFocus(items: HTMLElement[], index: number) {
    const el = items[index];
    if (el?.dataset.path) {
      selectNode(el.dataset.path, el.dataset.rootId ?? null);
      el.scrollIntoView({ block: "nearest" });
    }
  }

  /** The keys of the tree belong to the tree and its rows. A control inside it
   *  (the filter, a button, an open menu) answers to its own keys. */
  function isTreeKey(e: KeyboardEvent): boolean {
    const target = e.target as HTMLElement;
    return target === e.currentTarget || target.matches(".tree-item, .workspace-root-header");
  }

  function handleKeyDown(e: KeyboardEvent) {
    if (!isTreeKey(e)) return;

    // Escape clears a pending Cut (move clipboard) — mirrors the file
    // manager convention where Esc abandons a queued cut/copy.
    if (e.key === "Escape" && app.moveClipboard()) {
      e.preventDefault();
      app.setMoveClipboard(null);
      return;
    }

    // MRK-106: Shift+F10 / the Menu key open the free-area context menu
    // from the keyboard. Handled before the empty-tree bail-out below:
    // with no workspace open the menu still offers Open Folder….
    if (
      e.key === "ContextMenu"
      || (e.key === "F10" && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey)
    ) {
      e.preventDefault();
      openFreeAreaMenuFromKeyboard();
      return;
    }

    const items = getVisibleItems();
    if (items.length === 0) return;

    let idx = findFocusedIndex(items);

    switch (e.key) {
      case "ArrowDown": {
        e.preventDefault();
        const next = idx < items.length - 1 ? idx + 1 : idx;
        moveFocus(items, next);
        break;
      }
      case "ArrowUp": {
        e.preventDefault();
        const prev = idx > 0 ? idx - 1 : 0;
        moveFocus(items, prev);
        break;
      }
      case "ArrowRight": {
        e.preventDefault();
        if (idx < 0) break;
        const el = items[idx];
        if (el.dataset.kind === "directory") {
          if (el.dataset.expanded === "false") {
            el.dispatchEvent(new Event("tree-expand"));
          } else if (idx + 1 < items.length) {
            moveFocus(items, idx + 1);
          }
        }
        break;
      }
      case "ArrowLeft": {
        e.preventDefault();
        if (idx < 0) break;
        const el = items[idx];
        if (el.dataset.kind === "directory" && el.dataset.expanded === "true") {
          el.dispatchEvent(new Event("tree-collapse"));
        } else {
          // Move to parent directory
          const currentPath = el.dataset.path;
          if (currentPath && currentPath.includes("/")) {
            const parentPath = currentPath.substring(0, currentPath.lastIndexOf("/"));
            const parentIdx = items.findIndex(
              (it) => it.dataset.path === parentPath && it.dataset.rootId === el.dataset.rootId,
            );
            if (parentIdx >= 0) moveFocus(items, parentIdx);
          }
        }
        break;
      }
      case "Enter":
      case " ": {
        e.preventDefault();
        if (idx < 0) break;
        // macOS rename shortcut: Cmd+Enter dispatches a rename event instead
        // of activating the item.
        if (e.metaKey && e.key === "Enter") {
          items[idx].dispatchEvent(new Event("tree-rename"));
        } else if (items[idx].dataset.kind === "directory") {
          // As the click on its arrow does.
          const open = items[idx].dataset.expanded === "true";
          items[idx].dispatchEvent(new Event(open ? "tree-collapse" : "tree-expand"));
        } else {
          items[idx].click();
        }
        break;
      }
      case "F2": {
        // Cross-platform rename shortcut (primary on Windows/Linux).
        e.preventDefault();
        if (idx < 0) break;
        items[idx].dispatchEvent(new Event("tree-rename"));
        break;
      }
      case "a":
      case "A": {
        // ⇧⌘A / Ctrl+Shift+A → attach the focused file/folder to the chat.
        if (!(e.metaKey || e.ctrlKey) || !e.shiftKey || e.altKey) return;
        if (idx < 0 || !props.onAddToChat) return;
        e.preventDefault();
        items[idx].dispatchEvent(new Event("tree-add-to-chat"));
        break;
      }
      case "c":
      case "C": {
        const isMac = /Mac|iPod|iPhone|iPad/.test(navigator.platform);
        // ⌘C / Ctrl+C → copy the focused entry onto the tree clipboard.
        if ((e.metaKey || e.ctrlKey) && !e.shiftKey) {
          if (idx < 0) return;
          e.preventDefault();
          items[idx].dispatchEvent(new Event("tree-copy"));
          break;
        }
        // ⇧⌘C / Alt+Shift+C → copy the focused item's absolute path.
        if (!e.shiftKey) return;
        const modifierOk = isMac ? e.metaKey : e.altKey;
        if (!modifierOk) return;
        if (idx < 0) return;
        e.preventDefault();
        items[idx].dispatchEvent(new Event("tree-copy-path"));
        break;
      }
      case "x":
      case "X": {
        // ⌘X / Ctrl+X → cut (move clipboard).
        if (!(e.metaKey || e.ctrlKey) || e.shiftKey) return;
        if (idx < 0) return;
        e.preventDefault();
        items[idx].dispatchEvent(new Event("tree-cut"));
        break;
      }
      case "v":
      case "V": {
        // ⌘V / Ctrl+V → paste the clipboard into the focused dir (or the
        // focused file's parent), or — when a workspace root is selected
        // (focusedPath === "", so no tree-item is focused) — into that root's
        // top level, since the root header isn't a `.tree-item`.
        if (!(e.metaKey || e.ctrlKey) || e.shiftKey) return;
        if (idx >= 0) {
          e.preventDefault();
          items[idx].dispatchEvent(new Event("tree-paste"));
          break;
        }
        const root = activeRootId();
        const clip = app.moveClipboard();
        if (focusedPath() === "" && root && clip) {
          e.preventDefault();
          app.setMoveClipboard(null);
          const handler = clip.mode === "cut" ? props.onMove : props.onCopy;
          void Promise.resolve(handler?.(clip.entry, "", clip.rootId, root)).catch(() => {});
        }
        break;
      }
      case "r":
      case "R": {
        // ⇧⌘R / Ctrl+Shift+R → reveal the focused file/folder in the OS file manager.
        if (!(e.metaKey || e.ctrlKey) || !e.shiftKey || e.altKey) return;
        if (idx < 0 || !props.onRevealInFileManager) return;
        e.preventDefault();
        items[idx].dispatchEvent(new Event("tree-reveal"));
        break;
      }
      case "Backspace":
      case "Delete": {
        // ⌘⌫ (macOS) / Ctrl+Del → move the focused entry to Trash (the host
        // still confirms before deleting).
        if (!(e.metaKey || e.ctrlKey)) return;
        if (idx < 0) return;
        e.preventDefault();
        items[idx].dispatchEvent(new Event("tree-trash"));
        break;
      }
      case "Home": {
        e.preventDefault();
        moveFocus(items, 0);
        break;
      }
      case "End": {
        e.preventDefault();
        moveFocus(items, items.length - 1);
        break;
      }
      default:
        return;
    }
  }

  return (
    <nav
      class="file-tree"
      tabindex="0"
      onKeyDown={handleKeyDown}
    >
      <div class="file-tree-search-wrapper">
        <div class="file-tree-search-field">
          <input
            class="file-tree-search"
            placeholder={(useLocale(), m.tree_filter_files())}
            type="text"
            value={filterText()}
            ref={filterRef}
            onInput={(e) => setFilterText(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setFilterText("");
                e.currentTarget.blur();
              }
              if (isTextFieldKey(e)) e.stopPropagation();
            }}
          />
          <Show when={filterText()}>
            <button
              class="file-tree-search-clear"
              aria-label={(useLocale(), m.tree_filter_clear())}
              onClick={() => {
                setFilterText("");
                // The button leaves the page with the text.
                filterRef?.focus();
              }}
            >
              <IconX width={12} height={12} />
            </button>
          </Show>
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger
            as="button"
            class="file-tree-levels"
            aria-label={(useLocale(), m.tree_options())}
            title={(useLocale(), m.tree_options())}
          >
            <IconSlidersHorizontal width={16} height={16} />
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            <Show
              when={
                props.onToggleShowAllDirs
                || props.onToggleShowAllFiles
                || props.onToggleShowHiddenEntries
                || props.onToggleRespectGitignore
              }
            >
              <Show when={props.onToggleRespectGitignore}>
                <DropdownMenuItem
                  closeOnSelect={false}
                  onSelect={() => props.onToggleRespectGitignore?.()}
                >
                  <span class="flex-1">{(useLocale(), m.file_tree_respect_gitignore())}</span>
                  <Switch checked={props.respectGitignore ?? false} class="file-tree-switch">
                    <SwitchControl class="h-4 w-7">
                      <SwitchThumb class="size-3 data-[checked]:translate-x-3" />
                    </SwitchControl>
                  </Switch>
                </DropdownMenuItem>
              </Show>
              <Show when={props.onToggleShowHiddenEntries}>
                <DropdownMenuItem
                  closeOnSelect={false}
                  onSelect={() => props.onToggleShowHiddenEntries?.()}
                >
                  <span class="flex-1">{(useLocale(), m.tree_show_hidden())}</span>
                  <Switch checked={props.showHiddenEntries ?? false} class="file-tree-switch">
                    <SwitchControl class="h-4 w-7">
                      <SwitchThumb class="size-3 data-[checked]:translate-x-3" />
                    </SwitchControl>
                  </Switch>
                </DropdownMenuItem>
              </Show>
              <Show when={props.onToggleShowAllDirs}>
                <DropdownMenuItem
                  closeOnSelect={false}
                  onSelect={() => props.onToggleShowAllDirs?.()}
                >
                  <span class="flex-1">{(useLocale(), m.tree_show_all_dirs())}</span>
                  <Switch checked={props.showAllDirs ?? false} class="file-tree-switch">
                    <SwitchControl class="h-4 w-7">
                      <SwitchThumb class="size-3 data-[checked]:translate-x-3" />
                    </SwitchControl>
                  </Switch>
                </DropdownMenuItem>
              </Show>
              <Show when={props.onToggleShowAllFiles}>
                <DropdownMenuItem
                  closeOnSelect={false}
                  onSelect={() => props.onToggleShowAllFiles?.()}
                >
                  <span class="flex-1">{(useLocale(), m.tree_show_all_files())}</span>
                  <Switch checked={props.showAllFiles ?? false} class="file-tree-switch">
                    <SwitchControl class="h-4 w-7">
                      <SwitchThumb class="size-3 data-[checked]:translate-x-3" />
                    </SwitchControl>
                  </Switch>
                </DropdownMenuItem>
              </Show>
            </Show>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <div class="file-tree-list" ref={navRef} onContextMenu={handleListContextMenu}>
        <Show when={hasAnyEntries() || !!fieldDirs()} fallback={<div class="file-tree-empty">{(useLocale(), m.tree_no_files_found())}</div>}>
          <Show when={canReorderRoots()}>
            <span id={reorderHintId} hidden>{(useLocale(), m.tree_reorder_root_hint())}</span>
          </Show>
          <DragDropProvider
            onDragStart={handleProviderDragStart}
            onDragOver={handleProviderDragOver}
            onDragEnd={handleProviderDragEnd}
          >
            <For each={rootIds()}>
              {(rootId) => {
                const root = createMemo(() => findRoot(rootId)!);
                const matchingPaths = createMemo(() => {
                  const r = root();
                  if (!r) return new Set<string>();
                  return computeVisiblePaths(
                    r.entries,
                    props.showAllDirs ?? false,
                    props.showAllFiles ?? false,
                    filterText(),
                  );
                });
                // The folders of the name field show while it is open, even
                // when the filter leaves them out; the filter text stays.
                const visiblePaths = createMemo(() => {
                  const field = fieldDirs();
                  if (field?.rootId !== rootId || field.dirs.length === 0) return matchingPaths();
                  return new Set([...matchingPaths(), ...field.dirs]);
                });
                const isActiveRoot = () => activeRootId() === rootId;
                const rootSelectedPath = () => isActiveRoot() ? focusedPath() : null;
                const rootFocusedPath = () => isActiveRoot() ? focusedPath() : null;

                return (
                  <Show when={root()}>
                    <RootHeader
                      rootId={rootId}
                      root={root}
                      visiblePaths={visiblePaths}
                      rootFocusedPath={rootFocusedPath}
                      rootSelectedPath={rootSelectedPath}
                    />
                  </Show>
                );
              }}
            </For>
            <DragOverlay dropAnimation={null}>
              {(source: any) => (
                <div class="workspace-root-overlay">
                  {isItemDndId(source?.id)
                    ? (source?.data?.name ?? "")
                    : getRootNameByDndId(source?.id)}
                </div>
              )}
            </DragOverlay>
          </DragDropProvider>
        </Show>
      </div>
      <ContextMenu
        open={freeAreaMenuOpen()}
        onOpenChange={(open: boolean) => setFreeAreaMenuOpen(open)}
      >
        <ContextMenuContent
          class="tree-context-menu min-w-48"
          anchor={freeAreaMenuAnchor() ?? undefined}
        >
          <Show when={props.onOpenFolder}>
            <ContextMenuItem class="gap-2" onSelect={() => props.onOpenFolder?.()}>
              <span class="flex items-center gap-2">
                <IconFolderOpen width={14} height={14} /> {(useLocale(), m.command_open_folder())}
              </span>
            </ContextMenuItem>
          </Show>
          <Show when={props.roots.length > 0 && props.onCloseAllWorkspaces}>
            <ContextMenuItem class="gap-2" onSelect={() => void handleFreeAreaCloseAll()}>
              <span class="flex items-center gap-2">
                <IconFolderX width={14} height={14} /> {(useLocale(), m.tree_close_all_workspaces())}
              </span>
            </ContextMenuItem>
          </Show>
        </ContextMenuContent>
      </ContextMenu>
    </nav>
  );
}
