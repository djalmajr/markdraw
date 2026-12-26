import { type Accessor } from "solid-js";
import type { FSEntry, QualifiedPath } from "@markdraw/core/types.ts";
import type { AppState } from "@markdraw/ui/composables/create-app-state.ts";
import { documentRootId } from "@markdraw/ui/composables/create-pane-store.ts";
import type { TabStore } from "@markdraw/ui/composables/create-tab-store.ts";
import { showToast } from "@markdraw/ui/components/ui/toast.tsx";
import * as m from "@markdraw/i18n";
import { invoke } from "./chaos-invoke.ts";
import { readFileContent, readTree } from "./fs.ts";
import { resolveNavigationTarget } from "./navigation-target.ts";

interface NavigationDeps {
  loadFileContent: (entry: FSEntry, pushHistory?: boolean, force?: boolean, rootId?: string) => Promise<void>;
  rootPaths: Accessor<Map<string, string>>;
  state: AppState;
  /** Accessor returning the currently-active pane's TabStore. We pass a
   *  function (not a value) so navigation always operates on whichever
   *  pane is in focus when the user fires a back/forward / link click. */
  tabStore?: () => TabStore;
  onActivateTab?: (tabId: string) => void;
  /** No longer called: since MRK-71 history navigation shows a target
   *  that is not in a tab through `onOpenFile`'s preview path instead of
   *  opening a pinned tab. Kept optional so hosts that still wire it keep
   *  typechecking. */
  onOpenHistoryTab?: (entry: FSEntry, rootId: string) => void;
  /** Open a link target as a tab in the active pane. Injected as a thunk
   *  because tabActions is created after navigation in app.tsx. */
  onOpenFile: (entry: FSEntry, rootId: string, pinned: boolean, pushHistory: boolean) => void | Promise<void>;
  /** Adds a folder to the open ones, or selects it when it is open. Tells if it is open now. */
  onOpenFolder?: (path: string) => Promise<boolean>;
  /** Asks the person (`confirm` of confirm-dialog.tsx). Without it, a link of a
   *  reply never leaves the open folders. */
  confirm?: (question: { title: string; description: string; confirmLabel: string }) => Promise<boolean>;
}

/** Where a link of a reply of the assistant leads (`reply_link.rs`). */
interface ReplyLinkDestination {
  /** The whole real path. */
  path: string;
  folder: boolean;
  exists: boolean;
  /** In one of the open folders. */
  inside: boolean;
  /** From the folder at `root` in the list; null when none of them can name it. */
  place: { root: number; path: string } | null;
  /** As the link spells it, from the same folder. */
  spelled: string | null;
}

/** Null when the link has no open folder to start from. */
async function replyLinkDestination(link: {
  roots: string[];
  /** The folder that a relative link is of, by its position in `roots`. */
  base: number | null;
  links: string[];
  approved: string[];
}): Promise<ReplyLinkDestination | null> {
  return await invoke<ReplyLinkDestination | null>("reply_link_destination", link);
}

/** What a path can hide: control and direction characters, the ones with no
 *  shape, and spaces that a line of text would swallow. */
const UNSEEN = /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]|(?! )\p{Zs}|(?<= ) | $/gu;
const RIGHT_TO_LEFT = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;

/** A path to show to the person: what cannot be seen is written as its code, and
 *  a name written from right to left does not move the names around it. */
export function visiblePath(path: string): string {
  const shown = path.replace(UNSEEN, (char) => `\\u{${char.codePointAt(0)!.toString(16).toUpperCase()}}`);
  // A mark of direction at each side of a separator keeps the order of the names.
  return RIGHT_TO_LEFT.test(shown) ? shown.replace(/[\\/]/g, "\u200E$&\u200E") : shown;
}

function questionAbout({ folder, path, place }: ReplyLinkDestination) {
  const shown = { path: visiblePath(path) };
  // The app shows a file from an open folder. One that no open folder can reach
  // takes its own folder with it, and the person must know.
  const file = place ? m.reply_link_file(shown) : m.reply_link_file_and_folder(shown);
  return {
    title: folder ? m.reply_link_folder_title() : m.reply_link_file_title(),
    description: folder ? m.reply_link_folder(shown) : file,
    confirmLabel: m.reply_link_open(),
  };
}

/** Preview maps AsciiDoc's generated `.html` xref links back to `.adoc`.
 *  If that document is absent, try the literal `.html` file before failing. */
function linkedPaths(path: string): string[] {
  return path.endsWith(".adoc") ? [path, `${path.slice(0, -5)}.html`] : [path];
}

export function createNavigation(deps: NavigationDeps) {
  const { loadFileContent, rootPaths, state, tabStore: getTabStore, onActivateTab, onOpenFile, onOpenFolder, confirm } = deps;

  function emptyTabActive() {
    return state.emptyTabActive?.() ?? false;
  }

  function canGoBack() {
    return emptyTabActive() ? state.navStack().length > 0 : state.navIndex() > 0;
  }

  function canGoForward() {
    return state.navIndex() < state.navStack().length - 1;
  }

  async function openTarget(entry: FSEntry, rootId: string, fragment: string | null) {
    const paneId = state.paneManager.activePane().paneId;
    state.setPendingHtmlNavigation(paneId, fragment && /\.html?$/i.test(entry.path)
      ? { rootId, path: entry.path, fragment }
      : null);
    await onOpenFile(entry, rootId, false, true);
  }

  /** Try a single candidate path in the tree, then on the filesystem.
   *  Returns true when the navigation was handled (including a directory
   *  opened as a new root). */
  async function tryOpenTarget(targetPath: string, fragment: string | null, resolvedRootId?: string): Promise<boolean> {
    // A link is relative to the document it is in, whatever folder the tree shows.
    const currentRootId = documentRootId(state.paneManager.activePane());
    const preferredRootId = resolvedRootId ?? currentRootId;

    // Try finding in the current root first
    if (preferredRootId) {
      const entry = state.findEntryByPath(targetPath, preferredRootId);
      if (entry && entry.kind === "file") {
        await openTarget(entry, preferredRootId, fragment);
        return true;
      }
    }

    // Try finding in all roots
    for (const root of state.rootsList()) {
      const entry = state.findEntryByPath(targetPath, root.id);
      if (entry && entry.kind === "file") {
        await openTarget(entry, root.id, fragment);
        return true;
      }
    }

    // Not in any tree -- try filesystem fallback using the current root
    const fallbackRootId = preferredRootId ?? currentRootId;
    const currentRootPath = fallbackRootId ? rootPaths().get(fallbackRootId) : null;
    if (currentRootPath) {
      // Try as directory first
      try {
        const absolutePath = `${currentRootPath}/${targetPath}`;
        const entries = await readTree(absolutePath, state.showHiddenEntries());
        // A successful readTree means a directory even when it is empty —
        // read_dir rejects files before returning any entries.
        state.addRoot({
          collapsed: false,
          entries,
          id: absolutePath,
          name: targetPath.includes("/")
            ? targetPath.substring(targetPath.lastIndexOf("/") + 1)
            : targetPath,
        });
        state.setSelectedRootId(absolutePath);
        state.setSidebarVisible(true);
        state.setSelectedFile(null);
        state.setHtml("");
        return true;
      } catch {
        // Not a directory
      }

      // Try as file
      try {
        const absolutePath = `${currentRootPath}/${targetPath}`;
        await readFileContent(absolutePath);
        const name = targetPath.includes("/")
          ? targetPath.substring(targetPath.lastIndexOf("/") + 1)
          : targetPath;
        const syntheticEntry: FSEntry = { name, kind: "file", path: targetPath };
        await openTarget(syntheticEntry, fallbackRootId!, fragment);
        return true;
      } catch {
        // File doesn't exist at that path
      }
    }

    return false;
  }

  async function handleNavigate(targetPath: string | QualifiedPath, fragment?: string | null) {
    const ownerPaneId = state.paneManager.activePane().paneId;
    if (typeof targetPath !== "string") {
      const entry = state.findEntryByPath(targetPath.path, targetPath.rootId);
      if (entry?.kind === "file") {
        state.setPendingFragment(fragment ?? null, ownerPaneId);
        await openTarget(entry, targetPath.rootId, fragment ?? null);
      } else {
        showToast({ title: "File not found", description: targetPath.path, duration: 4000 });
      }
      return;
    }

    state.setPendingFragment(fragment ?? null, ownerPaneId);
    state.setPendingHtmlNavigation(ownerPaneId, null);
    const resolved = resolveNavigationTarget(targetPath, rootPaths());
    for (const candidate of linkedPaths(resolved.path)) {
      if (await tryOpenTarget(candidate, fragment ?? null, resolved.rootId)) return;
    }
    notFound(resolved.path);
  }

  function notFound(description: string) {
    showToast({ title: "File not found", description, duration: 4000 });
  }

  function openPlace(found: ReplyLinkDestination, rootIds: string[], fragment: string | null): Promise<boolean> {
    const { place, spelled } = found;
    const name = (path: string) => path.slice(path.lastIndexOf("/") + 1);
    const openFile = async (path: string, rootId: string) => {
      const listed = (at: string | null) => {
        const entry = at === null ? null : state.findEntryByPath(at, rootId);
        return entry?.kind === "file" ? entry : null;
      };
      state.setPendingFragment(fragment, state.paneManager.activePane().paneId);
      await openTarget(listed(spelled) ?? listed(path) ?? { name: name(path), kind: "file", path }, rootId, fragment);
      return true;
    };
    const openFolder = async (path: string) => await onOpenFolder?.(path) ?? false;

    const rootId = place && rootIds[place.root]!;
    if (found.folder) {
      const inside = found.inside && place && rootPaths().get(rootId!);
      return openFolder(!inside ? found.path : place.path ? `${inside}/${place.path}` : inside);
    }
    if (rootId) return openFile(place.path, rootId);

    const path = found.path.replace(/\\/g, "/");
    const above = path.slice(0, path.lastIndexOf("/"));
    // The top of a drive, or of the disk, keeps its slash.
    const parent = above === "" || /^[a-z]:$/i.test(above) ? `${above}/` : above;
    return openFolder(parent).then((open) => open && openFile(name(path), parent));
  }

  let lastReplyLink = 0;
  /** Opens what a reply of the assistant links to. Nobody wrote that link on
   *  purpose, so what is outside the open folders is asked about first, by its
   *  real path. The path is looked at again after the answer, and one that leads
   *  elsewhere by then is a new question: what opens is what was asked. Between
   *  that last look and the read of the file, only the disk can tell. */
  async function handleReplyLink(targetPath: string, fragment: string | null = null) {
    const turn = ++lastReplyLink;
    const approved: ReplyLinkDestination[] = [];
    for (;;) {
      const paths = rootPaths();
      const rootIds = [...paths.keys()];
      const resolved = resolveNavigationTarget(targetPath, paths);
      const base = rootIds.indexOf(resolved.rootId ?? documentRootId(state.paneManager.activePane()) ?? "");
      const nothingThere = () => notFound(visiblePath(resolved.path));
      let found: ReplyLinkDestination | null;
      try {
        found = await replyLinkDestination({
          roots: [...paths.values()],
          base: base < 0 ? null : base,
          links: linkedPaths(resolved.path),
          approved: approved.map(({ path }) => path),
        });
      } catch (error) {
        console.error("Failed to follow a link of a reply:", error);
        found = null;
      }
      // A later click owns the screen.
      if (turn !== lastReplyLink) return;
      if (!found) return nothingThere();
      const { folder, inside, path, place } = found;
      const asked = approved.some((one) => one.path === path && one.folder === folder && !one.place === !place);
      if (inside || asked) {
        if (!found.exists || !(await openPlace(found, rootIds, fragment))) nothingThere();
        return;
      }
      if (!(await confirm?.(questionAbout(found)))) return;
      approved.push(found);
    }
  }

  function navigateToStackEntry(newIdx: number) {
    const stack = state.navStack();
    const qp: QualifiedPath = stack[newIdx]!;
    const entry = state.findEntryByPath(qp.path, qp.rootId);
    if (!entry || entry.kind !== "file") return;

    state.setNavIndex(newIdx);

    // If tabs are active, check if the target is already in a tab
    if (getTabStore && onActivateTab) {
      const tabStore = getTabStore();
      // A tab moved onto the path while another held the name has a suffixed id.
      const tab = tabStore.findTabByFile(qp.path, qp.rootId);
      if (tab) {
        onActivateTab(tab.id);
        return;
      }
      // MRK-71: target not in a tab — show it through the same surface a
      // tree click uses (the pane's preview slot: the host's openFile
      // recycles the single non-pinned tab via `loadInActiveTab`), never
      // as a new pinned tab, so walking history does not grow the strip.
      // pushHistory stays false: history navigation moves through the
      // stack, it does not append to it.
      void onOpenFile(entry, qp.rootId, false, false);
      return;
    }

    loadFileContent(entry, false, false, qp.rootId);
  }

  function handleGoBack() {
    if (!canGoBack()) return;
    // An empty New Tab has no previous file entry: go back to the current
    // history entry and leave the real index untouched. File tabs keep the
    // original previous-entry behavior.
    navigateToStackEntry(emptyTabActive() ? state.navIndex() : state.navIndex() - 1);
  }

  function handleGoForward() {
    if (!canGoForward()) return;
    navigateToStackEntry(state.navIndex() + 1);
  }

  function resetStacks() {
    // No-op — nav state is fully managed by the core state signals
  }

  return {
    canGoBack,
    canGoForward,
    handleGoBack,
    handleGoForward,
    handleNavigate,
    handleReplyLink,
    resetStacks,
  };
}
