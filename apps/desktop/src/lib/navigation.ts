import { flush, type Accessor } from "solid-js";
import type { FSEntry, QualifiedPath } from "@markdraw/core/types.ts";
import { hasTextBuffer } from "@markdraw/core/utils.ts";
import type { AppState, NavPlace } from "@markdraw/ui/composables/create-app-state.ts";
import { isScratchPath } from "./scratch.ts";
import { documentRootId, type PaneStore } from "@markdraw/ui/composables/create-pane-store.ts";
import type { TabStore } from "@markdraw/ui/composables/create-tab-store.ts";
import { showToast } from "@markdraw/ui/components/ui/toast.tsx";
import * as m from "@markdraw/i18n";
import { invoke } from "./chaos-invoke.ts";
import { isOnDisk } from "./file-loader.ts";
import { readFileContent } from "./fs.ts";
import { resolveNavigationTarget, resolveWrittenTarget } from "./navigation-target.ts";

interface NavigationDeps {
  loadFileContent: (entry: FSEntry, pushHistory?: boolean, force?: boolean, rootId?: string) => Promise<void>;
  rootPaths: Accessor<Map<string, string>>;
  state: AppState;
  /** Accessor returning the currently-active pane's TabStore. We pass a
   *  function (not a value) so navigation always operates on whichever
   *  pane is in focus when the user fires a back/forward / link click. */
  tabStore?: () => TabStore;
  onActivateTab?: (tabId: string, paneId: string) => void;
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
  /** Asks the person (`confirm` of confirm-dialog.tsx). Without it, no link of a
   *  reply, and none to a folder, leaves the open folders. */
  confirm?: (question: { title: string; description: string; confirmLabel: string }) => Promise<boolean>;
}

/** Where a link leads: one of a reply of the assistant, or one of a document that
 *  the tree does not list (`reply_link.rs`). */
interface ReplyLinkDestination {
  /** The whole real path. */
  path: string;
  folder: boolean;
  exists: boolean;
  /** False when it is on a drive or a server that waits for the answer of the
   *  person: `exists` says nothing then. */
  looked: boolean;
  /** The disk did not say if something is there: `exists` is false, and nobody knows. */
  failed: boolean;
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

import { visiblePath } from "@markdraw/core/utils.ts";
export { visiblePath };

type Question = (found: ReplyLinkDestination) => { title: string; description: string; confirmLabel: string };

function questionWith(texts: Record<"file" | "fileAndFolder" | "folder", (shown: { path: string }) => string>): Question {
  return ({ folder, path, place }) => {
    // The app shows a file from an open folder. One that no open folder can reach
    // takes its own folder with it, and the person must know.
    const file = place ? texts.file : texts.fileAndFolder;
    return {
      title: folder ? m.reply_link_folder_title() : m.reply_link_file_title(),
      description: (folder ? texts.folder : file)({ path: visiblePath(path) }),
      confirmLabel: m.reply_link_open(),
    };
  };
}
const askAboutReplyLink = questionWith({
  file: m.reply_link_file, fileAndFolder: m.reply_link_file_and_folder, folder: m.reply_link_folder,
});
const askAboutDocumentLink = questionWith({
  file: m.document_link_file, fileAndFolder: m.document_link_file_and_folder, folder: m.document_link_folder,
});

/** Preview maps AsciiDoc's generated `.html` xref links back to `.adoc`.
 *  If that document is absent, try the literal `.html` file before failing. */
function linkedPaths(path: string): string[] {
  return path.endsWith(".adoc") ? [path, `${path.slice(0, -5)}.html`] : [path];
}

export function createNavigation(deps: NavigationDeps) {
  const { loadFileContent, rootPaths, state, tabStore: getTabStore, onActivateTab, onOpenFile, onOpenFolder, confirm } = deps;

  async function openTarget(entry: FSEntry, rootId: string, fragment: string | null) {
    const paneId = state.paneManager.activePane().paneId;
    state.setPendingHtmlNavigation(paneId, fragment && /\.html?$/i.test(entry.path)
      ? { rootId, path: entry.path, fragment }
      : null);
    await onOpenFile(entry, rootId, false, true);
  }

  /** Try a single candidate path in the tree. */
  async function openListed(targetPath: string, fragment: string | null, preferredRootId: string | null, onlyThere: boolean): Promise<boolean> {
    // Try finding in the preferred root first, then in all roots
    const others = onlyThere ? [] : state.rootsList().map((root) => root.id);
    for (const rootId of [preferredRootId, ...others]) {
      const entry = rootId ? state.findEntryByPath(targetPath, rootId) : null;
      if (entry?.kind !== "file") continue;
      await openTarget(entry, rootId!, fragment);
      return true;
    }
    return false;
  }

  /** The last link that was followed. A later click owns the screen. */
  let lastLink = 0;

  async function handleNavigate(targetPath: string | QualifiedPath, fragment: string | null = null) {
    const turn = ++lastLink;
    const pane = state.paneManager.activePane();
    const ownerPaneId = pane.paneId;
    if (typeof targetPath !== "string") {
      const { path, rootId } = targetPath;
      let entry = state.findEntryByPath(path, rootId);
      const rootPath = rootPaths().get(rootId);
      if (!entry && rootPath) {
        // The tree does not list what is ignored, or not read yet: the disk tells.
        const isGone = (await isOnDisk(rootPath, path)) === false;
        if (turn !== lastLink) return;
        if (!isGone) entry = { kind: "file", name: path.slice(path.lastIndexOf("/") + 1), path };
      }
      if (entry?.kind !== "file") return notFound(path);
      state.setPendingFragment(fragment, ownerPaneId);
      await openTarget(entry, rootId, fragment);
      return;
    }

    // A link is relative to the document it is in, whatever folder the tree shows.
    const documentRoot = documentRootId(pane);
    let target = resolveWrittenTarget(targetPath, rootPaths(), documentRoot);
    if (!target.stays) {
      const { text, whole } = target;
      if (whole === null) return notFound(visiblePath(text));
      const look: Look = (approved) => linkDestination(linkedPaths(whole), documentRoot, approved);
      const first = await look([]);
      if (turn !== lastLink) return;
      // `/docs/a.md` can be meant from the folder of the document too. It is so only
      // when nothing has that whole path.
      const beside = first.found?.looked && !first.found.exists ? besideDocument(text, pane, documentRoot) : null;
      if (!beside) return followLink(turn, look, () => notFound(visiblePath(text)), fragment, askAboutDocumentLink, first);
      target = { stays: true, exact: true, text: beside, path: beside, rootId: documentRoot! };
    }

    state.setPendingFragment(fragment, ownerPaneId);
    state.setPendingHtmlNavigation(ownerPaneId, null);
    const { exact, path, text } = target;
    const rootId = target.rootId ?? documentRoot;
    const asWritten = linkedPaths(text);
    /** What a link in the disk leads to, on a drive that waits for the answer. */
    let waiting: { look: Look; first: Seen } | null = null;
    for (const [i, candidate] of linkedPaths(path).entries()) {
      if (await openListed(candidate, fragment, rootId, exact)) return;

      // Not in any tree: the disk tells if it is a folder.
      const look: Look = (approved) => {
        // As the document writes it first: the name of its own folder can be the
        // name of an open one too.
        const links = exact ? [] : [asWritten[i]!];
        const named = target.rootId && rootPaths().get(target.rootId);
        if (named) links.push(`${named}/${candidate}`);
        return linkDestination(links, documentRoot, approved);
      };
      const first = await look([]);
      if (turn !== lastLink) return;
      if (first.found?.folder && first.found.exists) {
        // The document stays on the screen: the part is not one of its own.
        state.setPendingFragment(null, ownerPaneId);
        return followLink(turn, look, () => notFound(path), null, askAboutDocumentLink, first);
      }
      if (first.found?.looked === false) waiting ??= { look, first };

      // A file that the tree does not list. The text of the link stays in the open
      // folder, so it opens also when a link in the disk leads out.
      const rootPath = rootId && rootPaths().get(rootId);
      if (!rootPath) continue;
      // A picture, a PDF or a drawing has no text that can be read.
      const isThere = hasTextBuffer(candidate)
        ? await readFileContent(`${rootPath}/${candidate}`).then(() => true, () => false)
        : await isOnDisk(rootPath, candidate);
      if (!isThere) continue;
      if (turn !== lastLink) return;
      const name = candidate.slice(candidate.lastIndexOf("/") + 1);
      return openTarget({ name, kind: "file", path: candidate }, rootId, fragment);
    }
    if (turn !== lastLink) return;
    if (!waiting) return notFound(path);
    state.setPendingFragment(null, ownerPaneId);
    return followLink(turn, waiting.look, () => notFound(path), fragment, askAboutDocumentLink, waiting.first);
  }

  /** A path that starts with `/`, from the folder of the document, when the tree
   *  lists something there. */
  function besideDocument(text: string, pane: PaneStore, documentRoot: string | null): string | null {
    if (!text.startsWith("/") || documentRoot === null) return null;
    const document = pane.tabs.getActiveTab()?.filePath ?? "";
    const path = document.slice(0, document.lastIndexOf("/") + 1) + text.replace(/^\/+/, "");
    return linkedPaths(path).some((one) => state.findEntryByPath(one, documentRoot)) ? path : null;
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
      if (!found.inside || !place) return openFolder(found.path);
      // It is open already: one more open folder would give the assistant and the
      // index what they leave out of this one, as a hidden folder.
      if (!state.showFolder({ rootId: rootId!, path: place.path })) {
        showToast({ title: m.folder_link_hidden({ name: visiblePath(name(place.path)) }), duration: 4000 });
      }
      return Promise.resolve(true);
    }
    if (rootId) return openFile(place.path, rootId);

    const path = found.path.replace(/\\/g, "/");
    const above = path.slice(0, path.lastIndexOf("/"));
    // The top of a drive, or of the disk, keeps its slash.
    const parent = above === "" || /^[a-z]:$/i.test(above) ? `${above}/` : above;
    return openFolder(parent).then((open) => open && openFile(name(path), parent));
  }

  /** What the disk says of a link, and the open folders that it was asked with. */
  interface Seen { found: ReplyLinkDestination | null; rootIds: string[] }
  /** Looks at the disk; `approved` are the paths that the person said to open. */
  type Look = (approved: string[]) => Promise<Seen>;

  async function linkDestination(links: string[], rootId: string | null, approved: string[]): Promise<Seen> {
    const paths = rootPaths();
    const rootIds = [...paths.keys()];
    const base = rootIds.indexOf(rootId ?? "");
    try {
      const found = await replyLinkDestination({ roots: [...paths.values()], base: base < 0 ? null : base, links, approved });
      return { found, rootIds };
    } catch (error) {
      console.error("Failed to follow a link:", error);
      return { found: null, rootIds };
    }
  }

  /** Opens what a link leads to. What is outside the open folders is asked about
   *  first, by its real path. The path is looked at again after the answer, and one
   *  that leads elsewhere by then is a new question: what opens is what was asked.
   *  Between that last look and the read of the file, only the disk can tell. */
  async function followLink(turn: number, look: Look, nothingThere: () => void, fragment: string | null, ask: Question, first?: Seen) {
    const approved: ReplyLinkDestination[] = [];
    for (let seen = first; ; seen = undefined) {
      const { found, rootIds } = seen ?? await look(approved.map(({ path }) => path));
      // A later click owns the screen.
      if (turn !== lastLink) return;
      if (!found) return nothingThere();
      const { folder, inside, path, place } = found;
      const asked = approved.some((one) => one.path === path && one.folder === folder && !one.place === !place);
      if (inside || asked) {
        if (!found.exists || !(await openPlace(found, rootIds, fragment))) nothingThere();
        return;
      }
      if (!(await confirm?.(ask(found)))) return;
      approved.push(found);
    }
  }

  /** Opens what a reply of the assistant links to. Nobody wrote that link on
   *  purpose, so its real path decides, also of a file. */
  async function handleReplyLink(targetPath: string, fragment: string | null = null) {
    const resolve = () => resolveNavigationTarget(targetPath, rootPaths());
    const look: Look = (approved) => {
      const { path, rootId } = resolve();
      return linkDestination(linkedPaths(path), rootId ?? documentRootId(state.paneManager.activePane()), approved);
    };
    await followLink(++lastLink, look, () => notFound(visiblePath(resolve().path)), fragment, askAboutReplyLink);
  }

  /** Shows the entry at `at` of the history in the pane that keeps it: walking
   *  there takes that pane in use, and one whose pane closed goes to the one in
   *  use (MRK-202). */
  function showHistoryEntry(at: number, place: NavPlace, listed: FSEntry | null) {
    const entry: FSEntry = listed ?? { name: place.path.slice(place.path.lastIndexOf("/") + 1), kind: "file", path: place.path };
    state.setNavIndex(at);

    // The target may already be in a tab: in the pane of the entry first, then in
    // the other one, which then shows it (MRK-202). The entry goes with its
    // document, so the history tells where it is.
    if (getTabStore && onActivateTab) {
      const index = (pane: { paneId: string }) => state.paneManager.panes().findIndex((p) => p.paneId === pane.paneId);
      const panes = state.paneManager.panes();
      const home = panes.find((pane) => pane.paneId === place.paneId) ?? state.paneManager.activePane();
      // A tab moved onto the path while another held the name has a suffixed id.
      const holder = [home, ...panes].map((pane) => [pane, pane.tabs.findTabByFile(place.path, place.rootId)] as const)
        .find(([, tab]) => tab !== undefined);
      state.rehomeNavEntry(at, (holder?.[0] ?? home).paneId);
      state.withoutNavHistory(() => {
        const pane = holder?.[0] ?? home;
        state.paneManager.setActivePane(index(pane));
        if (holder) onActivateTab(holder[1]!.id, holder[0].paneId);
        // MRK-71: target not in a tab — show it through the same surface a
        // tree click uses (the pane's preview slot: the host's openFile
        // recycles the single non-pinned tab via `loadInActiveTab`), never
        // as a new pinned tab, so walking history does not grow the strip.
        // pushHistory stays false: history navigation moves through the
        // stack, it does not append to it.
        else void onOpenFile(entry, place.rootId, false, false);
      });
      return;
    }

    void loadFileContent(entry, false, false, place.rootId);
  }

  /** The look at the disk of "Go back" or "Go forward" that runs now, and whether the
   *  person still waits for what it finds. */
  let looking: { isWanted: () => boolean } | null = null;
  /** The clicks since then: one more step each. */
  let nextSteps: (-1 | 1)[] = [];

  /** Goes to the nearest entry that is still there. The ones between stay in the
   *  history, so the way back leads to where the person was. */
  function walkHistory(step: -1 | 1, turn: number, gone: ReadonlySet<number> = new Set()): void {
    const at = state.navTargets(step).find((target) => !gone.has(target));
    if (at === undefined) return;
    const stack = state.navStack();
    const index = state.navIndex();
    const place = stack[at]!;
    const listed = state.findEntryByPath(place.path, place.rootId);
    if (listed?.kind === "file") return showHistoryEntry(at, place, listed);
    // A draft is no file on any disk: the tree cannot list it and the disk cannot
    // answer for it. Its tab is open in some pane (the targets are only those the
    // panes still hold), so showing it is showing its tab (MRK-202).
    if (isScratchPath(place.path)) return showHistoryEntry(at, place, null);

    // Not in the tree: hidden, outside the folder, or gone. The disk tells. A
    // folder that has the name now is not the file.
    const pane = state.paneManager.activePane();
    const tabId = pane.tabs.getActiveTab()?.id;
    /** The entries are the same, or a rename in the app gave them other names. */
    const isWanted = () => {
      const now = state.navStack();
      return turn === lastLink && now.length === stack.length && state.navIndex() === index
        && state.paneManager.activePane() === pane && pane.tabs.getActiveTab()?.id === tabId;
    };
    const own = { isWanted };
    looking = own;
    const look = async () => {
      const rootPath = rootPaths().get(place.rootId);
      const exists = listed || rootPath === undefined ? false : await isOnDisk(rootPath, place.path);
      flush();
      if (!isWanted()) {
        // The clicks after it were steps from there too.
        if (looking === own) nextSteps = [];
        return;
      }
      if (state.navStack() !== stack) return walkHistory(step, turn);
      // Its folder can be closed by now.
      const isOpen = state.navTargets(step).includes(at);
      if (isOpen && exists !== false) return showHistoryEntry(at, place, null);
      if (isOpen) state.noteNavEntries([{ entry: place, exists: false }]);
      walkHistory(step, turn, new Set([...gone, at]));
    };
    void look().then(() => {
      // The walk goes on with another look, or a newer click started one.
      if (looking !== own) return;
      looking = null;
      flush();
      while (!looking && nextSteps.length > 0 && turn === lastLink) {
        walkHistory(nextSteps.shift()!, turn);
        flush();
      }
    });
  }

  function goInHistory(step: -1 | 1) {
    // A second click while the first one looks at the disk is one more step. When
    // the person went elsewhere meanwhile, nobody waits for that look any more.
    if (looking?.isWanted()) return void nextSteps.push(step);
    nextSteps = [];
    looking = null;
    walkHistory(step, ++lastLink);
  }

  function handleGoBack() {
    goInHistory(-1);
  }

  function handleGoForward() {
    goInHistory(1);
  }

  /** The last look at each entry that no tree lists. */
  const looks = new Map<string, object>();
  /** Looks on the disk for the entries of the history that no tree lists, so that
   *  "Go back" and "Go forward" are not active for files that are gone. Only for the
   *  new ones, and the ones that a change on the disk names (`isChanged`). */
  async function lookAtHistory(isChanged: (entry: QualifiedPath) => boolean = () => false) {
    const entries = new Map(state.navStack()
      .filter(({ rootId }) => rootPaths().has(rootId))
      .map((entry) => [`${entry.rootId}\0${entry.path}`, entry]));
    // Nothing is known of what left the history, or of a folder that closed.
    for (const key of looks.keys()) if (!entries.has(key)) looks.delete(key);
    const known: { entry: QualifiedPath; exists: boolean }[] = [];
    const asked: Promise<void>[] = [];
    for (const [key, entry] of entries) {
      const listed = state.findEntryByPath(entry.path, entry.rootId);
      if (listed) {
        looks.delete(key);
        known.push({ entry, exists: listed.kind === "file" });
      } else if (!looks.has(key) || isChanged(entry)) {
        const look = {};
        looks.set(key, look);
        asked.push(isOnDisk(rootPaths().get(entry.rootId)!, entry.path).then((exists) => {
          // A newer look, or the tree, knows better.
          if (looks.get(key) === look) state.noteNavEntries([{ entry, exists: exists !== false }]);
        }));
      }
    }
    state.noteNavEntries(known);
    await Promise.all(asked);
  }

  function resetStacks() {
    // No-op — nav state is fully managed by the core state signals
  }

  return {
    handleGoBack,
    handleGoForward,
    handleNavigate,
    handleReplyLink,
    lookAtHistory,
    resetStacks,
  };
}
