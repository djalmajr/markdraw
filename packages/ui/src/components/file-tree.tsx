import { createSignal, createUniqueId, createMemo, For, onCleanup, Show, createEffect, onSettled, untrack, flush } from "solid-js";
import { DragDropProvider, DragOverlay, useDraggable, useDroppable } from "../lib/dnd/index.ts";
import { isInputMethodKey } from "../lib/input-method.ts";
import * as m from "@markdraw/i18n";
import { useLocale } from "@markdraw/i18n/solid";
import {
  ADD_TO_CHAT_SHORTCUT_LABEL,
  COPY_SHORTCUT_LABEL,
  FileTreeItem,
  isIntoItself,
  NEW_FILE_SHORTCUT_LABEL,
  NEW_FOLDER_SHORTCUT_LABEL,
  PASTE_SHORTCUT_LABEL,
  REVEAL_SHORTCUT_LABEL,
  runTreePaste,
} from "./file-tree-item.tsx";
import type { TreeMenuRequest } from "./tree-row-menu.ts";
import { createMenuController } from "@ui-sdk/solid/menu";
import { activeDragItem, setActiveDragItem, type ItemDndData, isItemDndId, setSiblingDropParent, siblingDropParent } from "./tree-dnd.ts";
import { collectRowKeys, countAllRows, createTreeRowsController, SMALL_TREE_ROWS, TreeRows, TreeRowsContext } from "./tree-rows.tsx";
import { NewEntryRow } from "./create-row.tsx";
import { nameFieldOf, shortEntryName } from "./file-tree-name-field.tsx";
import { lastOpenedFolder, provideCreatePlace, setOpenedFolder } from "./file-tree-selection.ts";
import { useApp } from "../context/app-context.tsx";
import {
  createFileTreeExpansion,
  createFileTreeView,
  type FileTreeExpansion,
  type FileTreeView,
} from "../composables/create-file-tree-expansion.ts";
import { computeVisiblePaths, findEntryInTree, unreadAncestors } from "../composables/create-app-state.ts";
import { MenuCheckboxItem } from "@ui-sdk/solid/menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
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
import type { FSEntry, WorkspaceRoot } from "@markdraw/core/types.ts";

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
  /** The document on the screen, and its own folder: not the folder selected in
   *  the tree, which can be another. */
  selectedPath: string | null;
  selectedRootId: string | null;
  /** MRK-116: host-owned expansion state (create-file-tree-expansion). The
   *  app shell passes one so folder expansion survives the sidebar's
   *  `<Show>` unmounting this tree; when omitted, standalone mounts fall
   *  back to a per-instance store — the pre-MRK-116 behaviour. */
  expansion?: FileTreeExpansion;
  /** MRK-122: host-owned view state (the filter text, the focused row, the
   *  scroll place) kept beside the expansion. The same `<Show>` hides and
   *  shows the sidebar; with this store the tree comes back as it was
   *  left. When omitted, standalone mounts keep a per-instance one. */
  view?: FileTreeView;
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
  /** Desktop-only: open a file in the program of the system. */
  onOpenInDefaultApp?: (entry: FSEntry, rootId: string) => void | Promise<void>;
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
  /** Desktop-only: an unread folder is opened — read its first level.
   *  When omitted (web/extension) unread folders never occur. */
  onOpenUnreadFolder?: (rootId: string, path: string) => void | Promise<void>;
  /** Desktop-only: a folder that was read only because it was opened is
   *  closed — page only, its entry goes back to `unread` with no disk
   *  read. `path` is the closed folder ("" = the whole root). */
  onCollapseOnDemand?: (rootId: string, path: string) => void;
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

/** The folders of a tree, at every level. Unread folders are not listed:
 *  "Expand all" must not enter (or read) them. */
function folderPaths(entries: FSEntry[]): string[] {
  return entries.flatMap((entry) =>
    entry.kind === "directory" && !entry.unread
      ? [entry.path, ...folderPaths(entry.children ?? [])]
      : [],
  );
}

/** The folder a path is in, "" at the top of a workspace. */
function parentOf(path: string): string {
  return path.slice(0, Math.max(path.lastIndexOf("/"), 0));
}

/** The keys that move the current row to the Trash: Delete alone, but on macOS,
 *  and ⌘ or Ctrl with it or with Backspace. */
function isTrashKey(e: KeyboardEvent): boolean {
  if (e.metaKey || e.ctrlKey) return true;
  const isMac = /Mac|iPod|iPhone|iPad/.test(navigator.platform);
  return e.key === "Delete" && !isMac && !e.shiftKey && !e.altKey;
}

/** A setting in the menu of options. The item is the control: it answers to the
 *  mouse and the keys, and says whether it is on. The switch is only drawn. */
function TreeOption(props: { label: string; checked: boolean; onToggle: () => void }) {
  const id = createUniqueId();
  return (
    <MenuCheckboxItem
      value={id}
      checked={props.checked}
      class="group relative flex cursor-default select-none items-center gap-1.5 rounded-sm px-2 py-1 text-xs outline-none transition-colors focus:bg-accent focus:text-accent-foreground data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground"
      onCheckedChange={() => props.onToggle()}
    >
      <span class="flex-1">{props.label}</span>
      <span
        aria-hidden="true"
        class="file-tree-switch inline-flex h-4 w-7 shrink-0 items-center rounded-[2px] border border-input bg-input p-[1px] transition-colors group-data-[checked]:border-primary group-data-[checked]:bg-primary"
      >
        <span class="block size-3 rounded-[2px] bg-background transition-transform group-data-[checked]:translate-x-3" />
      </span>
    </MenuCheckboxItem>
  );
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

/** The requests for a name field, and for a folder, whose place was already
 *  opened. Outside the tree: hiding and showing the sidebar mounts a new one. */
const openedRequests = new WeakSet<object>();

/** The document the tree followed last. Outside the tree, for the same reason:
 *  the one that is there when the sidebar shows again did not just open. */
let followed = "";

/** What the drag library writes on what is dragged, besides its role. */
const DRAG_ATTRIBUTES = ["aria-describedby", "aria-disabled", "aria-grabbed", "aria-pressed", "aria-roledescription", "tabindex"];

/** The question of every "Close All Workspaces". */
export function askCloseAllWorkspaces(count: number): Promise<boolean> {
  return confirm({
    title: m.tree_close_all_workspaces(),
    description: count === 1
      ? m.tree_close_all_workspaces_count_one()
      : m.tree_close_all_workspaces_count({ count }),
    confirmLabel: m.tree_close_all_workspaces_confirm(),
    cancelLabel: m.dialog_cancel(),
    variant: "destructive",
  });
}

/** After a workspace closed: the button that had the focus may have gone with it. With
 *  none open there is no tree, and the focus goes to the first recent one: left with
 *  nobody, the dialog gives it to "Clear". */
export function focusAfterClosing(): void {
  if (document.activeElement && document.activeElement !== document.body) return;
  document.querySelector<HTMLElement>("nav.file-tree, .empty-home .recent-item-main")?.focus();
}

export function FileTree(props: FileTreeProps) {
  const app = useApp();
  // MRK-122: the filter text, the focused row and the scroll place live in the
  // host-owned view store (beside the expansion), so hiding the sidebar —
  // which unmounts this component — no longer drops them.
  const view = props.view ?? createFileTreeView();
  const filterText = () => view.filterText();
  const setFilterText = (text: string) => view.setFilterText(text);
  /** What is looked for. The field keeps the spaces that the person typed. */
  const filterSearch = () => filterText().trim();
  const isFiltering = () => filterSearch().length > 0;
  let filterRef: HTMLInputElement | undefined;
  // The single "active" tree node — a file OR a folder. Drives the `.selected`
  // highlight and keyboard target alike, so a folder selects exactly like a
  // file (and can be selected with no file open). Synced from the open file
  // and updated on click / keyboard navigation.
  // MRK-122: a row that left while the sidebar was hidden is not remembered.
  const kept = view.focused;
  if (kept && !(kept.path === "" ? findRoot(kept.rootId) : isListed(kept))) view.focused = null;
  const [focusedPath, setFocusedPath] = createSignal<string | null>(
    view.focused?.path ?? null,
  );
  const [activeRootId, setActiveRootId] = createSignal<string | null>(
    view.focused?.rootId ?? null,
  );
  /** The current row is there because its document opened: nobody chose it. */
  let followsDocument = view.focused?.byDocument ?? false;
  const selectNode = (path: string | null, rootId: string | null, byDocument = false) => {
    followsDocument = byDocument;
    if (!byDocument) setOpenedFolder(null);
    setFocusedPath(path);
    setActiveRootId(rootId);
    view.focused = path !== null && rootId !== null ? { path, rootId, byDocument } : null;
  };
  /** The current row leaves with its workspace or its entry: the tree keeps no
   *  row, and the store forgets it too (MRK-122). */
  const clearFocus = () => {
    setFocusedPath(null);
    setActiveRootId(null);
    view.focused = null;
  };
  const [activeDragRootId, setActiveDragRootId] = createSignal<string | null>(null);
  // MRK-116: the expanded-set bookkeeping (a frozen Set per root, replaced
  // to trigger reactivity — outside FileTreeItem so it survives entry
  // reconciliation) now lives in the host-owned store, so hiding the
  // sidebar — which unmounts this component — no longer drops it. The
  // fallback keeps standalone mounts on the old per-instance behaviour.
  const expansion = props.expansion ?? createFileTreeExpansion();
  /** Expand `paths`, then read the root once if any of them is unread.
   *  The read goes on a microtask: Solid groups the writes, so the
   *  opened list is ready only after the batch settles — a read started
   *  right after `expandPaths` would send the old list and wait for ever
   *  on the unread folders. */
  function expandThenRead(rootId: string, paths: string[]): void {
    expansion.expandPaths(rootId, paths);
    queueMicrotask(() => {
      const root = findRoot(rootId);
      if (!root) return;
      if (paths.some((path) => findEntryInTree(root.entries, path)?.unread)) {
        void props.onOpenUnreadFolder?.(rootId, paths[0]!);
      }
    });
  }
  // The one menu of every row: a row opens it by the right button or its ⋮
  // button, with its own entries as payload. Light rows mount no menu state.
  const rowMenu = createMenuController<TreeMenuRequest>();
  const [menuOpenFor, setMenuOpenFor] = createSignal<string | null>(null);
  // The controller forgets it when the menu leaves the page with the last row.
  let lastMenuRequest: TreeMenuRequest | undefined;

  /** The host gave a folder a new path, and read the tree again. Without that,
   *  as after a refusal, what is open stays as it is. */
  function keepOpen(entry: FSEntry, from: string, to: string, target: string) {
    if (entry.kind !== "directory" || (from === to && entry.path === target)) return;
    const listed = (rootId: string, path: string) =>
      findEntryInTree(findRoot(rootId)?.entries ?? [], path)?.kind === "directory";
    if (listed(from, entry.path) || !listed(to, target)) return;
    expansion.movePath({ rootId: from, path: entry.path }, { rootId: to, path: target });
  }
  const inFolder = (folder: string, name: string) => (folder ? `${folder}/${name}` : name);

  const onRename = createMemo((): FileTreeProps["onRename"] => {
    const rename = props.onRename;
    return rename && (async (entry, rootId, name) => {
      await rename(entry, rootId, name);
      keepOpen(entry, rootId, rootId, inFolder(parentOf(entry.path), name));
    });
  });
  const onMove = createMemo((): FileTreeProps["onMove"] => {
    const move = props.onMove;
    return move && (async (entry, folder, rootId, targetRootId = rootId) => {
      await move(entry, folder, rootId, targetRootId);
      keepOpen(entry, rootId, targetRootId, inFolder(folder, entry.name));
    });
  });

  // When selection changes (e.g. tab activation), ensure all ancestor
  // directories are expanded and scroll into view. Only runs when the
  // selectedPath actually changes, so manual collapse isn't undone.
  // MRK-122: seeded from the store, so a tree shown again with the SAME
  // document on the screen keeps the scroll place the person left instead of
  // scrolling back to the document; a document that opened while the tree was
  // away is new to the reveal and still brings the tree to it.
  let lastRevealedPath: string | null = view.revealed?.path ?? null;
  let lastRevealedRootId: string | null = view.revealed?.rootId ?? null;
  createEffect(
    () => ({ path: props.selectedPath, root: props.selectedRootId }),
    ({ path: sel, root: rootId }) => {
      if (!sel || !rootId) {
        lastRevealedPath = sel;
        lastRevealedRootId = rootId;
        view.revealed = null;
        return;
      }
      if (sel === lastRevealedPath && rootId === lastRevealedRootId) return;
      lastRevealedPath = sel;
      lastRevealedRootId = rootId;
      view.revealed = { path: sel, rootId };

      if (sel.includes("/")) {
        const parts = sel.split("/");
        const ancestors: string[] = [];
        for (let i = 1; i < parts.length; i++) {
          ancestors.push(parts.slice(0, i).join("/"));
        }
        // Reveal of a document reads the unread folders on the way.
        untrack(() => expandThenRead(rootId, ancestors));
      }

      queueMicrotask(() => {
        // The name field of a new entry scrolls to itself when it takes the
        // focus; scrolling to the open file could push it out of view.
        if (!navRef || navRef.querySelector(".tree-create-input")) return;
        revealRow(sel, rootId, "center", "smooth");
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

  /** A name field closed, by a name the disk took or by Escape. The current row
   *  keeps its place under its new name. With the focus in the field, the tree
   *  has it now, on the row of the field; a person who left keeps theirs. */
  function goOnFrom(request: NonNullable<typeof nameRequest> | NonNullable<typeof renameRequest>) {
    const { draft, focused, outcome } = nameFieldOf(request);
    if (!outcome) return;
    const { rootId } = request;
    const before = "path" in request ? request.path : null;
    let path = before;
    if (outcome === "done") {
      const parent = "path" in request ? parentOf(request.path) : request.parentPath;
      const named = inFolder(parent, draft!);
      const entries = findRoot(rootId)?.entries ?? [];
      // The host gives a new file with no extension this one.
      path = "kind" in request && request.kind === "file" && findEntryInTree(entries, `${named}.md`)
        ? `${named}.md`
        : named;
    }
    const current = focusedPath();
    if (before && path && current && activeRootId() === rootId
      && (current === before || current.startsWith(`${before}/`))) {
      selectNode(path + current.slice(before.length), rootId);
    }
    const nav = navRef?.closest<HTMLElement>("nav.file-tree");
    const active = document.activeElement;
    if (!focused || !nav || (active && active !== document.body && !nav.contains(active))) return;
    if (path) {
      selectNode(path, rootId);
      const parts = path.split("/");
      expansion.expandPaths(rootId, parts.slice(1).map((_, i) => parts.slice(0, i + 1).join("/")));
      // After the row is on the page.
      queueMicrotask(() => {
        if (path) revealRow(path, rootId, "nearest");
      });
    }
    nav.focus();
  }

  const askedToReadForCreate = new WeakSet<object>();
  createEffect(
    () => ({ target: app.creatingAt(), roots: props.roots }),
    ({ target }) => {
      const ended = nameRequest !== target ? nameRequest : null;
      nameRequest = target;
      if (ended) {
        nameFieldOf(ended).leave();
        untrack(() => goOnFrom(ended));
      }
      if (!target || openedRequests.has(target)) return;
      untrack(() => {
        const dirs = createTargetDirs();
        if (!dirs) {
          // A new entry under an unread folder: expand the folders on
          // the way and read them first, and keep the request for when
          // they come back.
          const root = findRoot(target.rootId);
          const unread = target.parentPath && root
            ? unreadAncestors(root.entries, target.parentPath)
            : [];
          if (unread.length > 0) {
            if (!askedToReadForCreate.has(target)) {
              askedToReadForCreate.add(target);
              expandThenRead(target.rootId, unread);
            }
            return;
          }
          openedRequests.add(target);
          app.setCreatingAt(null);
          const name = shortEntryName(target.parentPath || target.rootId);
          showToast({ title: m.tree_create_no_place({ name }), variant: "error", duration: 8000 });
          return;
        }
        openedRequests.add(target);
        if (findRoot(target.rootId)?.collapsed) props.onToggleRootCollapsed?.(target.rootId);
        expandThenRead(target.rootId, dirs);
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
      const ended = renameRequest !== request ? renameRequest : null;
      renameRequest = request;
      if (ended) {
        nameFieldOf(ended).leave();
        untrack(() => goOnFrom(ended));
      }
      if (gone) app.setEditingPath(null);
    },
  );

  const reorderHintId = createUniqueId();
  let suppressRootClickUntil = 0;
  let navRef: HTMLDivElement | undefined;

  /** A row asked for by an effect (a link, a reveal, a name field): its block
   *  stays drawn across the scroll, and is released by the next reveal. */
  const [revealPin, setRevealPin] = createSignal<string | null>(null);

  /** The paths whose blocks must have their rows on the page. An ancestor of a
   *  pinned path is pinned too, so a nested row can always be reached. */
  const pinnedPaths = createMemo(() => {
    const pinned = new Set<string>();
    const add = (path: string | null | undefined, rootId: string | null | undefined) => {
      if (path !== null && path !== undefined && rootId) pinned.add(`${rootId}\0${path}`);
    };
    add(props.selectedPath, props.selectedRootId);
    add(focusedPath(), activeRootId());
    const editing = app.editingPath();
    add(editing?.path, editing?.rootId);
    const creating = app.creatingAt();
    add(creating?.parentPath, creating?.rootId);
    const menu = menuOpenFor();
    if (menu) pinned.add(menu);
    const drag = activeDragItem();
    add(drag?.path, drag?.rootId);
    const drop = siblingDropParent();
    add(drop?.path, drop?.rootId);
    const revealed = revealPin();
    if (revealed) pinned.add(revealed);
    return pinned;
  });

  const visiblePathsForRoot = (rootId: string): Set<string> => {
    const root = findRoot(rootId);
    if (!root) return new Set<string>();
    const matching = computeVisiblePaths(
      root.entries,
      props.showAllDirs ?? false,
      props.showAllFiles ?? false,
      filterSearch(),
    );
    const field = fieldDirs();
    if (field?.rootId !== rootId || field.dirs.length === 0) return matching;
    return new Set([...matching, ...field.dirs]);
  };

  /** Every row the data shows, in the order of the screen — never read from
   *  the page, where far rows have no element. MRK-418: the header of a root
   *  stays on the screen when nothing else does, so it is a row of the keys
   *  too — the workspace itself, at the one path no entry has (`""`). */
  const rowKeys = createMemo(() => {
    const out: Array<{
      path: string; rootId: string; kind: FSEntry["kind"]; expanded: boolean; entry: FSEntry; header?: boolean;
    }> = [];
    for (const root of props.roots) {
      out.push({
        path: "",
        rootId: root.id,
        kind: "directory",
        expanded: !root.collapsed,
        entry: { kind: "directory", name: root.name, path: "" },
        header: true,
      });
      const visible = visiblePathsForRoot(root.id);
      collectRowKeys(root.entries, root.id, {
        visiblePaths: () => visible,
        isExpanded: (path) => expansion.isPathExpanded(root.id, path),
        forceExpand: isFiltering(),
      }, out);
    }
    return out;
  });

  /** Counted from the unfiltered data, so a filter that hides thousands of
   *  entries never turns the virtualized tree back into a full one. */
  const allRowCount = createMemo(() => props.roots.reduce(
    (sum, root) => sum + countAllRows(
      root.entries,
      (path) => expansion.isPathExpanded(root.id, path),
      isFiltering(),
    ),
    0,
  ));

  const virtualize = createMemo(() =>
    typeof IntersectionObserver !== "undefined" && allRowCount() > SMALL_TREE_ROWS);

  const controller = createTreeRowsController({
    root: () => navRef ?? null,
    virtualize,
    pinned: pinnedPaths,
  });

  // MRK-122: the list comes back at the place the person left it. Written once,
  // when the list first renders, before the observer looks for blocks, so a
  // virtualized tree mounts the rows around that place and not at the top.
  onSettled(() => {
    if (view.scrollTop > 0 && navRef) navRef.scrollTop = view.scrollTop;
  });

  let stopReveal: (() => void) | null = null;
  onCleanup(() => stopReveal?.());

  /** Pin the row's block, then scroll to it once it is on the page. A read that
   *  ends after this call (an unread folder) brings the row later. */
  function revealRow(
    path: string,
    rootId: string | null,
    position: ScrollLogicalPosition = "nearest",
    behavior?: ScrollBehavior,
  ): void {
    stopReveal?.();
    if (rootId) setRevealPin(`${rootId}\0${path}`);
    flush();
    const find = () => navRef?.querySelector<HTMLElement>(
      `.tree-item[data-path="${CSS.escape(path)}"]${rootId ? `[data-root-id="${CSS.escape(rootId)}"]` : ""}`,
    );
    const scroll = (el: HTMLElement) => {
      if (behavior === "smooth") el.scrollIntoView({ behavior: "smooth", block: position, inline: "nearest" });
      else el.scrollIntoView({ block: position });
    };
    const el = find();
    if (el) {
      scroll(el);
      return;
    }
    const container = navRef;
    if (!container || typeof MutationObserver === "undefined") return;
    let done = false;
    // The person goes to another place before the row is there.
    const leaves = ["wheel", "touchmove", "pointerdown"] as const;
    const leave = () => {
      stop();
      setRevealPin(null);
    };
    const stop = () => {
      done = true;
      for (const event of leaves) container.removeEventListener(event, leave);
      observer.disconnect();
      clearTimeout(timer);
      if (stopReveal === stop) stopReveal = null;
    };
    const observer = new MutationObserver(() => {
      if (done) return;
      const found = find();
      if (found) {
        scroll(found);
        stop();
      }
    });
    observer.observe(container, { childList: true, subtree: true });
    for (const event of leaves) container.addEventListener(event, leave, { passive: true });
    const timer = setTimeout(stop, 2000);
    stopReveal = stop;
  }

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
    // A menu of a row is one shared popup, not inside its row: a right click
    // in it is the menu's own, not the free area's.
    if ((e.target as Element | null)?.closest(".tree-item, .workspace-root-block, [role='menu']")) return;
    e.preventDefault();
    openFreeAreaMenu({ x: e.clientX, y: e.clientY });
  }

  function openFreeAreaMenuFromKeyboard() {
    // Anchor to the list itself: the menu opens beside the tree area.
    if (navRef) openFreeAreaMenu(navRef);
  }

  async function handleCloseAll() {
    if (!(await askCloseAllWorkspaces(props.roots.length))) return;
    await props.onCloseAllWorkspaces?.();
    focusAfterClosing();
  }

  const canReorderRoots = createMemo(() => !!props.onReorderRoots && props.roots.length > 1);

  // ── Root drag-and-drop reordering ──────────────────────────────────────

  function handleProviderDragStart(event: any) {
    if (isItemDndId(event?.operation?.source?.id)) {
      setActiveDragItem((event?.operation?.source?.data as ItemDndData | undefined) ?? null);
      return;
    }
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
        // MRK-398: while a folder is dragged, itself and the folders inside
        // it, at any depth, are no targets — and the rule is the menu's
        // (`isIntoItself`), not a second one: `docs-old`, or a same-path
        // folder of another open folder, stay targets. A dragged file, and
        // the folder that already holds the dragged one, keep the marking of
        // today; a cross-workspace drop is the host's guard.
        const src = event?.operation?.source?.data as ItemDndData | undefined;
        const intoItself = !!src && src.rootId === tgt.rootId && isIntoItself(src, dir);
        setSiblingDropParent(intoItself ? null : { path: dir, rootId: tgt.rootId });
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
    setActiveDragItem(null);
    // Entry move (drag a file/folder onto a folder, a sibling file, or a
    // workspace root). Distinct from root reordering by the source id
    // namespace. Resolves the destination dir + root, then forwards to
    // handleMove (which guards no-ops, folder-into-itself, and overwrites,
    // and handles cross-workspace moves).
    if (isItemDndId(event?.operation?.source?.id)) {
      const src = event?.operation?.source?.data as ItemDndData | undefined;
      const targetId = event?.operation?.target?.id;
      const move = onMove();
      if (!event?.canceled && src && move && targetId) {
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
            move({ name: src.name, path: src.path, kind: src.kind }, targetDir, src.rootId, targetRootId),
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

    // What the drag wrote on the header while the header was what is dragged
    // stays there when a handle takes its place.
    let headerEl: HTMLDivElement | undefined;
    createEffect(canReorderRoots, (hasHandle) => {
      if (hasHandle) for (const name of DRAG_ATTRIBUTES) headerEl?.removeAttribute(name);
    });

    const isDropTarget = () => {
      // Root reorder hover, OR a sibling drop whose parent is this root's top
      // level (path "") — same dashed affordance as a folder sibling drop.
      if (droppable.isDropTarget() && activeDragRootId() !== rootId) return true;
      const s = siblingDropParent();
      return !!s && s.path === "" && s.rootId === rootId;
    };
    const isRootCollapsed = () => propsRoot.root().collapsed;

    /** "Collapse All" once every folder the tree lists is open. */
    const nextRootBulkAction = (): "expand" | "collapse" => {
      const { entries, collapsed } = propsRoot.root();
      if (collapsed) return "expand";
      const listed = computeVisiblePaths(entries, props.showAllDirs ?? false, props.showAllFiles ?? false, "");
      const folders = folderPaths(entries).filter((path) => listed.has(path));
      return folders.length > 0 && folders.every((path) => expansion.isPathExpanded(rootId, path))
        ? "collapse"
        : "expand";
    };

    /** As in the menu of a row: the tree goes on from this workspace, unless
     *  the command opens a name field or closes the workspace. */
    let opensField = false;
    let closes = false;
    /** Puts back the row from before the menu. */
    let goBack = () => {};
    /** The menu shows keys, and they act on the current row: it is this one from
     *  the moment the menu opens. */
    function onMenuOpen() {
      opensField = closes = false;
      const [path, root, byDocument, opened] = [focusedPath(), activeRootId(), followsDocument, lastOpenedFolder()];
      goBack = () => {
        selectNode(path, root, byDocument);
        setOpenedFolder(opened);
      };
      selectNode("", rootId);
    }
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
      props.onToggleRootCollapsed?.(rootId);
    }

    return (
      <div
        class={["workspace-root-block", {
          "drag-over": isDropTarget(),
          "dragging": draggable.isDragging(),
        }]}
        
      >
        <DropdownMenu onOpenChange={(open: boolean) => { if (open) onMenuOpen(); }}>
          <div
            class={["workspace-root-header", {
              "workspace-root-active": activeRootId() === rootId && focusedPath() === "",
              "focused": activeRootId() === rootId && focusedPath() === "",
              "draggable-root": canReorderRoots(),
            }]}
            // MRK-118: the header says open or closed, as the row of a folder
            // does. With more than one workspace it holds two buttons, which a
            // screen reader does not find inside a button: the name says it.
            role={canReorderRoots() ? "group" : "button"}
            aria-expanded={canReorderRoots() ? undefined : isRootCollapsed() ? "false" : "true"}
            data-root-id={rootId}
            data-path=""
            ref={(el: HTMLDivElement) => {
              headerEl = el;
              draggable.ref(el);
              droppable.ref(el);
            }}
            onClick={() => {
              if (Date.now() < suppressRootClickUntil) return;
              // Match child folders: a row click selects the root (so ⌘V targets
              // its top level); expand/collapse is the chevron's (or dbl-click's)
              // job.
              selectNode("", rootId);
            }}
            onDblClick={() => toggleRoot()}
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
              {/* The pointer's copy of what the header says and does (MRK-144). */}
              <span
                class="tree-icon tree-chevron"
                aria-hidden="true"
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
              <span
                class="workspace-root-name"
                role={canReorderRoots() ? "button" : undefined}
                aria-expanded={canReorderRoots() ? (isRootCollapsed() ? "false" : "true") : undefined}
              >
                {propsRoot.root().name}
              </span>
            </div>
            <div class="workspace-root-actions has-[[aria-expanded=true]]:!pointer-events-auto has-[[aria-expanded=true]]:!opacity-100">
              <DropdownMenuTrigger
                as="button"
                class="workspace-root-btn"
                aria-label={(useLocale(), m.tree_workspace_actions())}
                title={(useLocale(), m.tree_workspace_actions())}
                onClick={(e: MouseEvent) => e.stopPropagation()}
              >
                <IconEllipsisVertical width={14} height={14} />
              </DropdownMenuTrigger>
            </div>
          </div>
          {/* Outside the header, as the menu of a row is outside the row (MRK-46). */}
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
                <kbd class="menu-shortcut-kbd ml-0" aria-hidden="true">{NEW_FILE_SHORTCUT_LABEL}</kbd>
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
                <kbd class="menu-shortcut-kbd ml-0" aria-hidden="true">{NEW_FOLDER_SHORTCUT_LABEL}</kbd>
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
                  if (c) runTreePaste(app, c, "", rootId, onMove(), props.onCopy);
                }}
              >
                <span class="flex items-center gap-2"><IconClipboardPaste width={14} height={14} /> {(useLocale(), m.tree_paste())}</span>
                <kbd class="menu-shortcut-kbd ml-0" aria-hidden="true">{PASTE_SHORTCUT_LABEL}</kbd>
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
                <kbd class="menu-shortcut-kbd ml-0" aria-hidden="true">{ADD_TO_CHAT_SHORTCUT_LABEL}</kbd>
              </DropdownMenuItem>
            </Show>
            <DropdownMenuItem
              class="gap-2"
              onSelect={() => {
                // One write for all: writes in the same batch read the state
                // from before it, and only the last one stays.
                if (nextRootBulkAction() === "expand") {
                  if (isRootCollapsed()) props.onToggleRootCollapsed?.(rootId);
                  expansion.expandPaths(rootId, folderPaths(propsRoot.root().entries));
                } else {
                  expansion.dropRoot(rootId);
                  // Every onDemand entry of the root goes back to
                  // unread on the page, with no disk read.
                  props.onCollapseOnDemand?.(rootId, "");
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
                <kbd class="menu-shortcut-kbd ml-0" aria-hidden="true">{REVEAL_SHORTCUT_LABEL}</kbd>
              </DropdownMenuItem>
            </Show>
            <Show when={props.onCopyPath}>
              <DropdownMenuItem
                class="gap-2"
                onSelect={() => props.onCopyPath!({ name: propsRoot.root().name, kind: "directory", path: "" }, rootId)}
              >
                <span class="flex items-center gap-2"><IconClipboard width={14} height={14} /> {(useLocale(), m.tree_copy_path())}</span>
                <kbd class="menu-shortcut-kbd ml-0" aria-hidden="true">{COPY_SHORTCUT_LABEL}</kbd>
              </DropdownMenuItem>
            </Show>
            <Show when={props.onCloseRoot}>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                class="gap-2"
                onSelect={() => {
                  closes = true;
                  goBack();
                  props.onCloseRoot!(rootId);
                }}
              >
                <span class="flex items-center gap-2"><IconFolderX width={14} height={14} /> {(useLocale(), m.tree_close_workspace())}</span>
              </DropdownMenuItem>
              <Show when={props.roots.length > 1 && props.onCloseAllWorkspaces}>
                <DropdownMenuItem class="gap-2" onSelect={() => void handleCloseAll()}>
                  <span class="flex items-center gap-2"><IconFolderX width={14} height={14} /> {(useLocale(), m.tree_close_all_workspaces())}</span>
                </DropdownMenuItem>
              </Show>
            </Show>
          </DropdownMenuContent>
        </DropdownMenu>
        <Show when={!propsRoot.root().collapsed}>
          <Show when={createRequest()} keyed>
            {(request) => <NewEntryRow request={request} indent={24} onCreate={props.onCreate} />}
          </Show>
          <TreeRows
            entries={propsRoot.root().entries}
            depth={1}
            rootId={rootId}
            parentPath=""
            visiblePaths={propsRoot.visiblePaths}
            isExpanded={(path) => expansion.isPathExpanded(rootId, path)}
            forceExpand={isFiltering()}
            renderItem={(entry) => (
              <FileTreeItem
                depth={1}
                entry={entry()}
                visiblePaths={propsRoot.visiblePaths}
                isExpanded={(path) => expansion.isPathExpanded(rootId, path)}
                onSetExpanded={(path, exp) => {
                  if (exp) {
                    // Opening reads the unread ones (the arrow turns
                    // while it reads); the expansion is set first, so
                    // the read already sends this folder.
                    expandThenRead(rootId, [path]);
                    return;
                  }
                  // The folders inside keep their state, for when it opens again.
                  expansion.setPathExpanded(rootId, path, false);
                  props.onCollapseOnDemand?.(rootId, path);
                }}
                focusedPath={propsRoot.rootFocusedPath()}
                forceExpand={isFiltering()}
                rootId={rootId}
                selectedPath={propsRoot.rootSelectedPath()}
                onCopyPath={props.onCopyPath}
                onRevealInFileManager={props.onRevealInFileManager}
                onOpenInDefaultApp={props.onOpenInDefaultApp}
                onRename={onRename()}
                onDelete={props.onDelete}
                onSelect={(e) => { selectNode(e.path, rootId); props.onSelect(e, rootId); }}
                onFocusEntry={(e) => selectNode(e.path, rootId)}
                onOpenInNewTab={props.onOpenInNewTab ? (e) => props.onOpenInNewTab!(e, rootId) : undefined}
                onAddToChat={props.onAddToChat ? (e) => props.onAddToChat!(e, rootId) : undefined}
                onDoubleClickFile={props.onDoubleClickFile ? (e) => props.onDoubleClickFile!(e, rootId) : undefined}
                onCreate={props.onCreate}
                onMove={onMove()}
                onCopy={props.onCopy}
                showItemMenu={props.showItemMenu}
                rowMenu={rowMenu}
                menuOpenFor={() => menuOpenFor()}
              />
            )}
          />
        </Show>
      </div>
    );
  }

  // ── Focus / keyboard ───────────────────────────────────────────────────

  /** Every way to a document selects its folder, also the way to the one that is
   *  on the screen already. With the folder just opened no longer the selected
   *  one, the person went back to the document. */
  function isBackAtDocument(root: string | null, selected: string | null | undefined): boolean {
    const opened = lastOpenedFolder();
    return opened !== null && !!findRoot(opened) && root !== null && !!findRoot(root)
      && selected === root && opened !== root;
  }

  // The current row follows the document: another one on the screen, or the same
  // one that the person went back to. That ends the folder just opened as the
  // target of a new entry.
  createEffect(
    () => ({ path: props.selectedPath, root: props.selectedRootId, selected: app.selectedRootId?.() }),
    ({ path: sel, root, selected }) => {
      const shown = JSON.stringify([root, sel]);
      const another = shown !== followed;
      followed = shown;
      if (!sel) return;
      if (another || isBackAtDocument(root, selected)) setOpenedFolder(null);
      else if (focusedPath() !== null) return; // only a folder was selected
      selectNode(sel, root ?? activeRootId(), true);
    },
  );

  // A link to a folder. After the effects of the document: with the sidebar just
  // shown, they take the tree to the document first.
  createEffect(
    () => app.folderToShow?.() ?? null,
    (target) => {
      if (!target || openedRequests.has(target)) return;
      openedRequests.add(target);
      untrack(() => {
        const { rootId, path } = target;
        const root = findRoot(rootId);
        if (!root) return;
        if (path && isFiltering() && !computeVisiblePaths(
          root.entries, props.showAllDirs ?? false, props.showAllFiles ?? false, filterSearch(),
        ).has(path)) setFilterText("");
        if (root.collapsed) props.onToggleRootCollapsed?.(rootId);
        const folders = path ? path.split("/") : [];
        expandThenRead(rootId, folders.map((_, i) => folders.slice(0, i + 1).join("/")));
        selectNode(path, rootId);
      });
      // After the row is on the page.
      queueMicrotask(() => {
        if (target.path) {
          revealRow(target.path, target.rootId, "center", "smooth");
        } else {
          navRef?.querySelector(".workspace-root-header.workspace-root-active")
            ?.scrollIntoView({ behavior: "smooth", block: "center", inline: "nearest" });
        }
      });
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
        if (open !== null && rootIds().includes(open)) selectNode(props.selectedPath, open, true);
        else clearFocus();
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

  // New File and New Folder start from the current row. A folder opened after the
  // row was chosen, or selected after the document of the row opened, comes first.
  onSettled(() => provideCreatePlace(() => {
    const opened = lastOpenedFolder();
    if (opened !== null && findRoot(opened)) return { rootId: opened, parentPath: "" };
    const path = focusedPath();
    const rootId = activeRootId();
    const root = rootId !== null && findRoot(rootId);
    if (path === null || !root) return null;
    if (followsDocument && rootId !== (app.selectedRootId?.() ?? rootId)) return null;
    if (path === "") return { rootId: root.id, parentPath: "" };
    const entry = findEntryInTree(root.entries, path);
    return entry && { rootId: root.id, parentPath: entry.kind === "directory" ? path : parentOf(path) };
  }));

  const hasAnyEntries = createMemo(() => {
    const showAllDirs = props.showAllDirs ?? false;
    const showAllFiles = props.showAllFiles ?? false;
    const text = filterSearch();
    return props.roots.some(
      (r) => computeVisiblePaths(r.entries, showAllDirs, showAllFiles, text).size > 0,
    );
  });

  /** The second look at the filter (MRK-415): with "Show All Files" and
   *  "Show All Folders" on, would the text show anything? Asked only when
   *  nothing shows — a tree that already lists its matches never re-walks. */
  const filterMatchesWithTreeOptionsOn = createMemo(() => {
    if (!isFiltering() || hasAnyEntries()) return false;
    const text = filterSearch();
    return props.roots.some(
      (r) => computeVisiblePaths(r.entries, true, true, text).size > 0,
    );
  });

  /** What the empty tree says (MRK-415): with a filter, it names the reason
   *  — the text matches nothing, or the tree options hide what matches. With
   *  no filter, the text of today. */
  const emptyTreeMessage = createMemo(() => {
    if (!isFiltering()) return m.tree_no_files_found;
    return filterMatchesWithTreeOptionsOn() ? m.tree_filter_hidden_by_options : m.tree_filter_no_match;
  });

  type KeyRow = (ReturnType<typeof rowKeys>)[number];

  function findFocusedIndex(items: KeyRow[]): number {
    const fp = focusedPath();
    // MRK-418: "" is the workspace's own row (its header) — a real position,
    // not "no row"; only a null path means the keyboard is on no row.
    if (fp === null) return -1;
    const root = activeRootId();
    return items.findIndex(
      (row) => row.path === fp && (!root || row.rootId === root),
    );
  }

  /** The workspace itself as the menus and the keys see it: a directory at
   *  path "", the one path no entry has (MRK-83). */
  function rootEntry(rootId: string): FSEntry {
    return { kind: "directory", name: findRoot(rootId)?.name ?? rootId, path: "" };
  }

  /** Pin the row's block and return its element, so keyboard actions reach a
   *  row even when it had no element on the page a moment ago. The header of a
   *  root is always on the page and has no block to pin (MRK-418). */
  function showRow(row: KeyRow): HTMLElement | undefined {
    if (row.header) {
      return navRef?.querySelector<HTMLElement>(
        `.workspace-root-header[data-root-id="${CSS.escape(row.rootId)}"]`,
      ) ?? undefined;
    }
    revealRow(row.path, row.rootId);
    return navRef?.querySelector<HTMLElement>(
      `.tree-item[data-path="${CSS.escape(row.path)}"][data-root-id="${CSS.escape(row.rootId)}"]`,
    ) ?? undefined;
  }

  function moveFocus(items: KeyRow[], index: number) {
    const row = items[index];
    if (!row) return;
    selectNode(row.path, row.rootId);
    showRow(row);
  }

  /** What Enter and Space do on a row, and Enter in the filter. */
  function activateRow(e: KeyboardEvent, row: KeyRow): void {
    const el = showRow(row);
    if (!el) return;
    // macOS rename shortcut: Cmd+Enter dispatches a rename event instead
    // of activating the item.
    if (e.metaKey && e.key === "Enter") {
      if (!row.header) el.dispatchEvent(new Event("tree-rename"));
    } else if (row.kind === "directory") {
      // As the click on its arrow does.
      if (row.header) props.onToggleRootCollapsed?.(row.rootId);
      else el.dispatchEvent(new Event(row.expanded ? "tree-collapse" : "tree-expand"));
    } else {
      el.click();
    }
  }

  /** The first file that the filter found or, with none, the first folder.
   *  With no filter, the first row. */
  function firstFoundRow(): KeyRow | undefined {
    const items = rowKeys();
    if (!isFiltering()) return items[0];
    return items.find((row) => row.kind === "file") ?? items.find((row) => !row.header);
  }

  /** From the filter to the list (MRK-423): ArrowDown goes to the first row
   *  found, and Enter opens it when it is a file. */
  function onFilterKeys(e: KeyboardEvent): void {
    if (isInputMethodKey(e) || e.ctrlKey || e.altKey || e.shiftKey || e.metaKey) return;
    const opens = e.key === "Enter" && isFiltering();
    if (e.key !== "ArrowDown" && !opens) return;
    const row = firstFoundRow();
    if (opens && row?.kind !== "file") return;
    e.preventDefault();
    if (!row) return;
    moveFocus(rowKeys(), rowKeys().indexOf(row));
    navRef?.closest<HTMLElement>("nav.file-tree")?.focus();
    if (opens) activateRow(e, row);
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

    const items = rowKeys();
    if (items.length === 0) return;

    const idx = findFocusedIndex(items);
    const rowOf = (i: number) => items[i]!;

    switch (e.key) {
      case "ArrowDown": {
        e.preventDefault();
        const next = idx < items.length - 1 ? idx + 1 : idx;
        moveFocus(items, next);
        break;
      }
      case "ArrowUp": {
        e.preventDefault();
        // Above the first row is the filter (MRK-423).
        if (idx === 0 && filterRef) {
          const end = filterRef.value.length;
          filterRef.focus();
          filterRef.setSelectionRange(end, end);
          break;
        }
        const prev = idx > 0 ? idx - 1 : 0;
        moveFocus(items, prev);
        break;
      }
      case "ArrowRight": {
        e.preventDefault();
        if (idx < 0) break;
        const row = items[idx]!;
        if (row.kind === "directory") {
          if (!row.expanded) {
            if (row.header) props.onToggleRootCollapsed?.(row.rootId);
            else showRow(row)?.dispatchEvent(new Event("tree-expand"));
          } else if (idx + 1 < items.length) {
            moveFocus(items, idx + 1);
          }
        }
        break;
      }
      case "ArrowLeft": {
        e.preventDefault();
        if (idx < 0) break;
        const row = items[idx]!;
        if (row.kind === "directory" && row.expanded) {
          if (row.header) props.onToggleRootCollapsed?.(row.rootId);
          else showRow(row)?.dispatchEvent(new Event("tree-collapse"));
        } else if (!row.header) {
          // Move to parent directory — the root's header for a top-level row.
          const parentPath = row.path.includes("/")
            ? row.path.substring(0, row.path.lastIndexOf("/"))
            : "";
          const parentIdx = items.findIndex(
            (it) => it.path === parentPath && it.rootId === row.rootId,
          );
          if (parentIdx >= 0) moveFocus(items, parentIdx);
        }
        break;
      }
      case "Enter":
      case " ": {
        e.preventDefault();
        if (idx < 0) break;
        activateRow(e, items[idx]!);
        break;
      }
      case "F2": {
        // Cross-platform rename shortcut (primary on Windows/Linux).
        e.preventDefault();
        // The root has no name to rename here: as with every key that does
        // not do the header's thing, the header row lets it pass.
        if (idx < 0 || items[idx]!.header) break;
        showRow(items[idx]!)?.dispatchEvent(new Event("tree-rename"));
        break;
      }
      case "a":
      case "A": {
        // ⇧⌘A / Ctrl+Shift+A → attach the focused file/folder to the chat.
        if (!(e.metaKey || e.ctrlKey) || !e.shiftKey || e.altKey) return;
        if (idx < 0 || !props.onAddToChat) return;
        e.preventDefault();
        // MRK-83: on the header the key does the menu's: the workspace itself.
        if (items[idx]!.header) props.onAddToChat(rootEntry(rowOf(idx).rootId), rowOf(idx).rootId);
        else showRow(items[idx]!)?.dispatchEvent(new Event("tree-add-to-chat"));
        break;
      }
      case "c":
      case "C": {
        const isMac = /Mac|iPod|iPhone|iPad/.test(navigator.platform);
        // ⌘C / Ctrl+C → copy the focused entry onto the tree clipboard.
        if ((e.metaKey || e.ctrlKey) && !e.shiftKey) {
          if (idx < 0 || items[idx]!.header) return;
          e.preventDefault();
          showRow(items[idx]!)?.dispatchEvent(new Event("tree-copy"));
          break;
        }
        // ⇧⌘C / Alt+Shift+C → copy the focused item's absolute path.
        if (!e.shiftKey) return;
        const modifierOk = isMac ? e.metaKey : e.altKey;
        if (!modifierOk) return;
        if (idx < 0 || (items[idx]!.header && !props.onCopyPath)) return;
        e.preventDefault();
        // MRK-83: on the header the key does the menu's: the root's path.
        if (items[idx]!.header) {
          void Promise.resolve(
            props.onCopyPath!(rootEntry(rowOf(idx).rootId), rowOf(idx).rootId),
          ).catch(() => {});
        } else showRow(items[idx]!)?.dispatchEvent(new Event("tree-copy-path"));
        break;
      }
      case "x":
      case "X": {
        // ⌘X / Ctrl+X → cut (move clipboard).
        if (!(e.metaKey || e.ctrlKey) || e.shiftKey) return;
        if (idx < 0 || items[idx]!.header) return;
        e.preventDefault();
        showRow(items[idx]!)?.dispatchEvent(new Event("tree-cut"));
        break;
      }
      case "v":
      case "V": {
        // ⌘V / Ctrl+V → paste the clipboard into the focused dir (or the
        // focused file's parent), or — when a workspace root is selected
        // (focusedPath === "", so no tree-item is focused) — into that root's
        // top level, since the root header isn't a `.tree-item`.
        if (!(e.metaKey || e.ctrlKey) || e.shiftKey) return;
        if (idx >= 0 && !items[idx]!.header) {
          e.preventDefault();
          showRow(items[idx]!)?.dispatchEvent(new Event("tree-paste"));
          break;
        }
        // The root's header row: the workspace's top is the paste's target,
        // as the header's menu does.
        const root = activeRootId();
        const clip = app.moveClipboard();
        if (focusedPath() === "" && root && clip) {
          e.preventDefault();
          // The keyboard shares the one paste and the one rule of the menus
          // (MRK-398, MRK-413): a target the rule does not allow starts
          // nothing, and the entry stays on the clipboard.
          runTreePaste(app, clip, "", root, onMove(), props.onCopy);
        }
        break;
      }
      case "r":
      case "R": {
        // ⇧⌘R / Ctrl+Shift+R → reveal the focused file/folder in the OS file manager.
        if (!(e.metaKey || e.ctrlKey) || !e.shiftKey || e.altKey) return;
        if (idx < 0 || !props.onRevealInFileManager) return;
        e.preventDefault();
        // MRK-83: on the header the key does the menu's: reveal the workspace.
        if (items[idx]!.header) {
          void Promise.resolve(
            props.onRevealInFileManager(rootEntry(rowOf(idx).rootId), rowOf(idx).rootId),
          ).catch(() => {});
        } else showRow(items[idx]!)?.dispatchEvent(new Event("tree-reveal"));
        break;
      }
      case "Backspace":
      case "Delete": {
        // ⌘⌫ (macOS) / Del or Ctrl+Del → move the focused entry to Trash (the
        // host still confirms before deleting).
        if (!isTrashKey(e)) return;
        if (idx < 0 || items[idx]!.header) return;
        e.preventDefault();
        showRow(items[idx]!)?.dispatchEvent(new Event("tree-trash"));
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
              if (e.key === "Escape" && !isInputMethodKey(e)) {
                setFilterText("");
                e.currentTarget.blur();
              }
              onFilterKeys(e);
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
                <TreeOption
                  label={(useLocale(), m.file_tree_respect_gitignore())}
                  checked={props.respectGitignore ?? false}
                  onToggle={() => props.onToggleRespectGitignore?.()}
                />
              </Show>
              <Show when={props.onToggleShowHiddenEntries}>
                <TreeOption
                  label={(useLocale(), m.tree_show_hidden())}
                  checked={props.showHiddenEntries ?? false}
                  onToggle={() => props.onToggleShowHiddenEntries?.()}
                />
              </Show>
              <Show when={props.onToggleShowAllDirs}>
                <TreeOption
                  label={(useLocale(), m.tree_show_all_dirs())}
                  checked={props.showAllDirs ?? false}
                  onToggle={() => props.onToggleShowAllDirs?.()}
                />
              </Show>
              <Show when={props.onToggleShowAllFiles}>
                <TreeOption
                  label={(useLocale(), m.tree_show_all_files())}
                  checked={props.showAllFiles ?? false}
                  onToggle={() => props.onToggleShowAllFiles?.()}
                />
              </Show>
            </Show>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <div
        class="file-tree-list"
        ref={navRef}
        onContextMenu={handleListContextMenu}
        // MRK-122: the place of the scroll is the person's; the store keeps it.
        onScroll={(e) => { view.scrollTop = e.currentTarget.scrollTop; }}
      >
        <TreeRowsContext value={controller}>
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
                // The folders of the name field show while it is open, even
                // when the filter leaves them out; the filter text stays.
                const visiblePaths = createMemo(() => visiblePathsForRoot(rootId));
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
            {/* MRK-418: what the empty tree says (MRK-415) sits below the
                headers, which stay with their menus; it no longer takes the
                place of the list. */}
            <Show when={!hasAnyEntries() && !fieldDirs()}>
              <div class="file-tree-empty">{(useLocale(), emptyTreeMessage()())}</div>
            </Show>
            <ContextMenu
              controller={rowMenu}
              onOpenChange={(open: boolean) => setMenuOpenFor(open ? rowMenu.getPayload()?.key ?? null : null)}
              // Another row takes the open menu, which does not close for it.
              onPayloadChange={(payload: unknown) => {
                lastMenuRequest = payload as TreeMenuRequest | undefined;
                if (rowMenu.isOpen()) setMenuOpenFor(lastMenuRequest?.key ?? null);
              }}
            >
              <ContextMenuContent class="tree-context-menu min-w-48" finalFocus={() => lastMenuRequest?.finalFocus() ?? "none"}>
                {(state: { payload: TreeMenuRequest | undefined }) => {
                  const payload = state.payload;
                  if (!payload) return null;
                  return (
                    <For each={payload.build()}>
                      {(entry) => (
                        <>
                          <Show when={entry.separatorBefore}><ContextMenuSeparator /></Show>
                          <ContextMenuItem class={entry.itemClass} onSelect={entry.onSelect}>
                            <span class="flex items-center gap-2">{entry.icon} {(useLocale(), entry.label())}</span>
                            <Show when={entry.shortcut !== undefined}>
                              <Show
                                when={typeof entry.shortcut === "string"}
                                fallback={<ContextMenuShortcut class="ml-0">{entry.shortcut}</ContextMenuShortcut>}
                              >
                                <ContextMenuShortcut class="ml-0">{entry.shortcut as string}</ContextMenuShortcut>
                              </Show>
                            </Show>
                          </ContextMenuItem>
                        </>
                      )}
                    </For>
                  );
                }}
              </ContextMenuContent>
            </ContextMenu>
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
        </TreeRowsContext>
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
            <ContextMenuItem class="gap-2" onSelect={() => void handleCloseAll()}>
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
