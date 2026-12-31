import { onSettled } from "solid-js";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import * as m from "@markdraw/i18n";
import type { FSEntry } from "@markdraw/core/types.ts";
import { isListedInTree } from "@markdraw/core/file-type-visibility.ts";
import { showToast } from "@markdraw/ui/components/ui/toast.tsx";
import type { AppState } from "@markdraw/ui/composables/create-app-state.ts";
import { readTree } from "./fs.ts";
import { isNoPermission } from "./save-failure.ts";

interface TauriDndDeps {
  /** `folder.openFolderPath`: with `tell: false` the folder asks for no
   *  notice of its own — the file branch answers for the file (MRK-397). */
  addRoot: (path: string, opts?: { tell?: boolean }) => Promise<boolean>;
  /** Opens a dropped file the way a tree click does — through the tab
   * actions' `openFile`, so the file gets its own tab (the pane's preview
   * slot when unpinned) instead of loading into the active tab's buffer
   * (MRK-113). Same signature as `tabActions.openFile`. */
  openFile: (entry: FSEntry, rootId: string, pinned?: boolean, pushHistory?: boolean) => Promise<void>;
  state: AppState;
  /** Test seams (optional; the default is this module's own function).
   * `packages/ui-races/tests/dropped-path-opener.tear.ts` injects controllable
   * fakes so the drop queue can be driven one pending step at a time; no app
   * caller passes them. */
  readTree?: typeof readTree;
  toastOpenFailed?: (droppedPath: string) => void;
}

/**
 * Parses an HTML5 `text/uri-list` drop payload into local absolute paths.
 *
 * Entries are one URI per line (RFC 2483): comment lines starting with `#`
 * and blank lines are skipped, and non-`file` URIs are ignored. A `file://`
 * URI must carry an empty host or `localhost`; its path is percent-decoded
 * (`%20` → space, `%C3%A9` → é). A URI that cannot be parsed, carries another
 * host or holds a malformed percent escape is skipped instead of guessed at.
 * Entries keep their order; the caller opens the first one.
 */
export function parseUriListPaths(uriList: string): string[] {
  const paths: string[] = [];
  for (const line of uriList.split(/\r?\n/)) {
    const entry = line.trim();
    if (entry === "" || entry.startsWith("#")) continue;
    let url: URL;
    try {
      url = new URL(entry);
    } catch {
      continue;
    }
    if (url.protocol !== "file:") continue;
    if (url.host !== "" && url.host !== "localhost") continue;
    try {
      paths.push(decodeURIComponent(url.pathname));
    } catch {
      continue;
    }
  }
  return paths;
}

export interface Html5DropHandlers {
  dragenter: (event: DragEvent) => void;
  dragover: (event: DragEvent) => void;
  dragleave: (event: DragEvent) => void;
  drop: (event: DragEvent) => void;
}

/**
 * Builds the HTML5 drag-and-drop handlers for the webview page.
 *
 * Only drags that may carry files (`Files` or `text/uri-list` in
 * `dataTransfer.types`) are touched: every other drag — text into the editor,
 * anything else — passes through without `preventDefault`. `dragover` must
 * `preventDefault` or the browser never fires `drop`.
 *
 * The payload is unreadable on enter/over, so a `text/uri-list` drag keeps
 * the highlight and `preventDefault` there — but is not stopped: only a drag
 * that lists `Files` is definitely a file drag. On `drop`, where the payload
 * is readable, the drop is handled (and stopped at the window) only when it
 * really is a file drop: `Files` listed, or a uri-list entry decoding to a
 * local path. Everything else — a link or image drag carrying an `https:`
 * (or other non-file) uri-list and no `Files` — is released: the highlight
 * resets and the event bubbles untouched, so CodeMirror inserts the link.
 *
 * File drags are stopped at the window (`stopPropagation()` after
 * `preventDefault()`). Installed in the capture phase (`installHtml5Drop`),
 * the window is the first node every event passes, so nothing below it ever
 * sees a file drag: CodeMirror's own drop handler above all, which would
 * read the dropped file and insert its text into the open document while the
 * drop also opens the file as a workspace root. Non-file drags keep bubbling
 * untouched.
 *
 * `dragenter`/`dragleave` fire for every nested element the pointer crosses;
 * the depth counter keeps the highlight on until the drag really leaves the
 * window, so nested elements cannot flicker it off. While the highlight is
 * on, embedded frames are `pointer-events: none` (`packages/ui` `index.css`),
 * so a drag crossing where a frame sits produces no leave/enter pair for it
 * and the counter stays correct.
 *
 * A file drag whose drop yields no usable path (empty or unparseable
 * `text/uri-list`) reports through `onDropFailed` — with the first dropped
 * file's name when the platform lists one — so the caller can say so instead
 * of doing nothing silently.
 */
export function createHtml5DropHandlers(deps: {
  onDropPath: (path: string) => void;
  onDropFailed: (fileName?: string) => void;
  setDragOver: (over: boolean) => void;
}): Html5DropHandlers {
  let depth = 0;

  const typesOf = (event: DragEvent): string[] =>
    event.dataTransfer ? Array.from(event.dataTransfer.types) : [];

  /** True for drags whose payload may be files: `Files` listed, or a
   * `text/uri-list` whose contents are unreadable before the drop. */
  const carriesFiles = (event: DragEvent): boolean => {
    const types = typesOf(event);
    return types.includes("Files") || types.includes("text/uri-list");
  };

  /** True only when the drag definitely carries files (`Files` listed). A
   * uri-list-only drag may be a link or an image, so it is not one. */
  const listsFiles = (event: DragEvent): boolean => typesOf(event).includes("Files");

  return {
    dragenter: (event) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      // Stop only the drags that are definitely files. A uri-list-only drag
      // keeps bubbling — the payload is unreadable here, and on drop the
      // handler below decides whether the page or this window owns it.
      if (listsFiles(event)) event.stopPropagation();
      depth += 1;
      if (depth === 1) deps.setDragOver(true);
    },
    dragover: (event) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      if (listsFiles(event)) event.stopPropagation();
    },
    dragleave: (event) => {
      if (!carriesFiles(event)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) deps.setDragOver(false);
    },
    drop: (event) => {
      const types = typesOf(event);
      const uriList = event.dataTransfer?.getData("text/uri-list") ?? "";
      const paths = parseUriListPaths(uriList);
      // Handle — and stop — the drop only when it is a file drop: `Files`
      // listed, or a uri-list entry decoding to a local path. A link drag
      // carries `text/uri-list` with a non-file URI and no `Files`; its
      // payload belongs to the page, so clear the highlight (the enter of
      // the same drag turned it on, uri-list alone looking file-ish) and
      // let the event through untouched — CodeMirror then inserts the link.
      if (!types.includes("Files") && paths.length === 0) {
        if (depth > 0) {
          depth = 0;
          deps.setDragOver(false);
        }
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      depth = 0;
      deps.setDragOver(false);
      if (paths.length > 0) {
        deps.onDropPath(paths[0]);
        return;
      }
      // No usable path survived parsing: report the drop so the caller can
      // toast instead of failing silently. Name the first dropped file when
      // the platform lists one.
      const files = event.dataTransfer?.files;
      deps.onDropFailed(files && files.length > 0 ? files[0].name : undefined);
    },
  };
}

/**
 * Registers the four HTML5 drag handlers on `target` in the capture phase
 * and returns the disposer that removes exactly the same four listeners
 * (same function references, same capture flag).
 *
 * Capture is the point: the window is the first node every event passes on
 * its way down, so a capture-phase window listener sees file drags before
 * any page handler below — and its `stopPropagation` (in the handlers, for
 * the drags that are definitely files) keeps them from CodeMirror and the
 * rest of the page. A bubble-phase window listener would run after
 * CodeMirror's own `drop` handling had already inserted the file's text.
 */
export function installHtml5Drop(target: EventTarget, handlers: Html5DropHandlers): () => void {
  const entries: Array<[type: string, handler: (event: DragEvent) => void]> = [
    ["dragenter", handlers.dragenter],
    ["dragover", handlers.dragover],
    ["dragleave", handlers.dragleave],
    ["drop", handlers.drop],
  ];
  for (const [type, handler] of entries) {
    target.addEventListener(type, handler as EventListener, true);
  }
  return () => {
    for (const [type, handler] of entries) {
      target.removeEventListener(type, handler as EventListener, true);
    }
  };
}

/** Base name of a dropped path for the toast; tolerates backslashes and
 * trailing slashes (a root "/" then keeps the path itself as the name). */
function displayNameOf(droppedPath: string): string {
  const normalized = droppedPath.replace(/\\/g, "/").replace(/\/+$/, "");
  return normalized.split("/").pop() || droppedPath;
}

/** The file at a dropped path, and its folder. */
function droppedFile(droppedPath: string): { entry: FSEntry; parentDir: string } {
  const normalized = droppedPath.replace(/\\/g, "/");
  const name = normalized.split("/").pop() ?? droppedPath;
  return { entry: { name, kind: "file", path: name }, parentDir: normalized.substring(0, normalized.lastIndexOf("/")) };
}

function toastOpenFailed(droppedPath: string) {
  showToast({ title: m.dnd_open_failed({ name: displayNameOf(droppedPath) }), variant: "error", duration: 8000 });
}

/** Toast for a file drop that yielded no usable path: names the first
 * dropped file when the platform lists one, otherwise a generic key. */
function toastDropWithoutPath(fileName?: string) {
  showToast({
    title: fileName ? m.dnd_open_failed({ name: fileName }) : m.dnd_open_failed_generic(),
    variant: "error",
    duration: 8000,
  });
}

/**
 * Opens a dropped path: a readable folder becomes a workspace root
 * (`addRoot`); a supported file opens its parent folder as a root and opens
 * the file in its own tab through `openFile` — the way a tree click opens
 * it. Loading it into the active tab's buffer instead (MRK-113) left the tab
 * and the status bar naming the previously open file while its content was
 * already replaced. A failed FILE open toasts the item's name — the silent
 * no-op is how the Wayland drop regression hid. A dropped FOLDER that does
 * not open is told once by the workspace code itself, with its name and the
 * reason in plain words (MRK-397), so this loader says nothing on top of it.
 * A folder the disk will not even let us read (no permission) is treated as
 * one — unless its name is one the tree lists as a file: a file behind an
 * unenterable folder is refused the same way and goes on as a file, told by
 * this loader under its own name, never as a folder (MRK-397).
 *
 * Drops are serialized: a second drop landing while the first is still
 * probing/opening is queued behind it, so two opens cannot interleave root
 * state (`folder.ts` serializes root updates itself; this also covers the
 * `openFile` tail). A file enters the recent files at the drop, before that
 * wait, and leaves them when it does not open; the loader tells the state of a
 * read that fails. An unexpected throw still toasts instead of
 * failing silently, and never breaks the queue.
 */
export function createDroppedPathOpener(deps: TauriDndDeps): (path: string) => Promise<void> {
  const { addRoot, openFile, state } = deps;
  const probeDirectory = deps.readTree ?? readTree;
  const toastFailed = deps.toastOpenFailed ?? toastOpenFailed;
  let queue: Promise<void> = Promise.resolve();

  // Tests give the opener a partial state, hence the optional call.
  const failed = ({ entry, parentDir }: ReturnType<typeof droppedFile>) =>
    state.handleRecentFileFailed?.(parentDir, entry.path);

  const open = async (droppedPath: string): Promise<void> => {
    const file = droppedFile(droppedPath);
    const { entry, parentDir } = file;
    try {
      // Try reading as a directory first: a successful read means the path is
      // a folder (read_dir rejects files), and a folder — even an empty one —
      // opens as a workspace root. A read the system refused for permission is
      // a folder the person cannot read — unless the name is one the tree
      // lists as a file: a file inside a folder that cannot be entered is
      // refused for permission just the same, and must not be called a folder
      // (MRK-397). A folder the name cannot speak for — the common ones —
      // still opens as one, so the notice of the workspace code names it with
      // its reason.
      let isDirectory = false;
      let refusedBy: unknown;
      try {
        await probeDirectory(droppedPath, state.showHiddenEntries());
        isDirectory = true;
      } catch (e) {
        refusedBy = e;
      }
      if (isDirectory || (isNoPermission(refusedBy, navigator.platform)
        && !isListedInTree(entry.name, false))) {
        state.handleRemoveRecentFile?.(entry.path, parentDir);
        // A folder that then does not open is told by the workspace code,
        // with its name and the reason: one notice, not two.
        await addRoot(droppedPath);
        return;
      }

      // Handle as a single file — use its parent directory as root. The
      // tree's rule, with "Show All Files" as it stands: .html and
      // .excalidraw drop as they open from the tree.
      if (!isListedInTree(entry.name, state.showAllFiles())) {
        toastFailed(droppedPath);
        return;
      }
      // The file branch answers for the file itself — its name is the toast
      // when the open fails: the folder of it asks for no notice of its own
      // (MRK-397). A folder that will not open behind a dropped file
      // would otherwise be the second notice of one action.
      const opened = await addRoot(parentDir, { tell: false });
      if (!opened) {
        failed(file);
        toastFailed(droppedPath);
        return;
      }
      // Open the file the way a tree click does: its own tab — the preview
      // slot while unpinned. A drop is a single "open this" gesture like a
      // single click, not the explicit "keep it around" gesture that pins
      // (double-click / middle-click / new tab), and pushHistory matches the
      // click. MRK-113: loading into the active tab's buffer instead left
      // the tab and the status bar naming the previously open file.
      await openFile(entry, parentDir, false, true);
    } catch {
      failed(file);
      toastFailed(droppedPath);
    }
  };

  return (droppedPath: string) => {
    const { entry, parentDir } = droppedFile(droppedPath);
    if (isListedInTree(entry.name, state.showAllFiles())) {
      state.pushRecentFile({ entry, rootName: displayNameOf(parentDir), rootPath: parentDir });
    }
    const run = queue.then(() => open(droppedPath));
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

/**
 * Whether the webview handles HTML5 file drops itself. Linux only: there the
 * native drag-and-drop is turned off before the window is built (lib.rs),
 * because WebKitGTK's GTK drag signals deliver no external file drops on
 * Wayland; macOS and Windows keep the native drop. `navigator.platform` is
 * the codebase's platform probe (`tray.ts`).
 */
export function usesHtml5Drop(platform: string): boolean {
  return platform.startsWith("Linux");
}

/**
 * The Linux HTML5 wiring: on Linux (native drop off — see lib.rs) registers
 * the drop handlers on `window` and returns the disposer; off Linux it
 * installs nothing and returns undefined. Every other drag (text into the
 * editor, dnd-kit's pointer-based tab drags) is untouched. The listeners go
 * in on the capture phase and file drags are stopped at the window, so
 * CodeMirror and the rest of the page never see one (it would insert the
 * dropped file's text into the open document).
 */
export function installHtml5DropIfSupported(
  openDroppedPath: (path: string) => Promise<void>,
  setDragOver: (over: boolean) => void,
): (() => void) | undefined {
  if (!usesHtml5Drop(navigator.platform)) return undefined;
  const handlers = createHtml5DropHandlers({
    onDropPath: (path) => void openDroppedPath(path),
    onDropFailed: (fileName) => toastDropWithoutPath(fileName),
    setDragOver,
  });
  return installHtml5Drop(window, handlers);
}

export function setupTauriDnd(deps: TauriDndDeps) {
  const { state } = deps;
  const openDroppedPath = createDroppedPathOpener(deps);

  onSettled(() => {
    const webview = getCurrentWebviewWindow();
    const unlisten = webview.onDragDropEvent(async (event) => {
      if (event.payload.type === "over") {
        state.setDragOver(true);
      } else if (event.payload.type === "leave") {
        state.setDragOver(false);
      } else if (event.payload.type === "drop") {
        state.setDragOver(false);
        const paths = event.payload.paths;
        if (!paths || paths.length === 0) return;
        await openDroppedPath(paths[0]);
      }
    });

    const removeHtml5Drop = installHtml5DropIfSupported(
      openDroppedPath,
      (over) => state.setDragOver(over),
    );

    return () => {
      void unlisten.then((fn) => fn());
      removeHtml5Drop?.();
    };
  });
}