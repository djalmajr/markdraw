import { onSettled } from "solid-js";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import * as m from "@markdraw/i18n";
import type { FSEntry } from "@markdraw/core/types.ts";
import { isSupportedFile } from "@markdraw/core/utils.ts";
import { showToast } from "@markdraw/ui/components/ui/toast.tsx";
import type { AppState } from "@markdraw/ui/composables/create-app-state.ts";
import { readTree } from "./fs.ts";

interface TauriDndDeps {
  addRoot: (path: string) => Promise<boolean>;
  loadFileContent: (entry: FSEntry, pushHistory?: boolean, force?: boolean, rootId?: string) => Promise<void>;
  state: AppState;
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
 * Only drags that carry files (`Files` or `text/uri-list` in
 * `dataTransfer.types`) are touched: every other drag — text into the editor,
 * anything else — passes through without `preventDefault`. `dragover` must
 * `preventDefault` or the browser never fires `drop`.
 *
 * `dragenter`/`dragleave` fire for every nested element the pointer crosses;
 * the depth counter keeps the highlight on until the drag really leaves the
 * window, so nested elements cannot flicker it off.
 */
export function createHtml5DropHandlers(deps: {
  onDropPath: (path: string) => void;
  setDragOver: (over: boolean) => void;
}): Html5DropHandlers {
  let depth = 0;

  const carriesFiles = (event: DragEvent): boolean => {
    const types = event.dataTransfer ? Array.from(event.dataTransfer.types) : [];
    return types.includes("Files") || types.includes("text/uri-list");
  };

  return {
    dragenter: (event) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      depth += 1;
      if (depth === 1) deps.setDragOver(true);
    },
    dragover: (event) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
    },
    dragleave: (event) => {
      if (!carriesFiles(event)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) deps.setDragOver(false);
    },
    drop: (event) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      depth = 0;
      deps.setDragOver(false);
      const uriList = event.dataTransfer?.getData("text/uri-list") ?? "";
      const paths = parseUriListPaths(uriList);
      if (paths.length > 0) deps.onDropPath(paths[0]);
    },
  };
}

/** Base name of a dropped path for the toast; tolerates backslashes and
 * trailing slashes (a root "/" then keeps the path itself as the name). */
function displayNameOf(droppedPath: string): string {
  const normalized = droppedPath.replace(/\\/g, "/").replace(/\/+$/, "");
  return normalized.split("/").pop() || droppedPath;
}

function toastOpenFailed(droppedPath: string) {
  showToast({ title: m.dnd_open_failed({ name: displayNameOf(droppedPath) }), variant: "error", duration: 8000 });
}

/**
 * Opens a dropped path: a readable folder becomes a workspace root
 * (`addRoot`); a supported file opens its parent folder and loads the file.
 * A failed open toasts the item's name — the silent no-op is how the
 * Wayland drop regression hid.
 *
 * Drops are serialized: a second drop landing while the first is still
 * probing/opening is queued behind it, so two opens cannot interleave root
 * state (`folder.ts` serializes root updates itself; this also covers the
 * `loadFileContent` tail). An unexpected throw still toasts instead of
 * failing silently, and never breaks the queue.
 */
export function createDroppedPathOpener(deps: TauriDndDeps): (path: string) => Promise<void> {
  const { addRoot, loadFileContent, state } = deps;
  let queue: Promise<void> = Promise.resolve();

  const open = async (droppedPath: string): Promise<void> => {
    try {
      // Try reading as a directory first: a successful read means the path is
      // a folder (read_dir rejects files), and a folder — even an empty one —
      // opens as a workspace root.
      let isDirectory = false;
      try {
        await readTree(droppedPath, state.showHiddenEntries());
        isDirectory = true;
      } catch {
        // Not a directory; fall through to the file branch.
      }
      if (isDirectory) {
        const opened = await addRoot(droppedPath);
        if (!opened) toastOpenFailed(droppedPath);
        return;
      }

      // Handle as a single file — use its parent directory as root.
      const normalized = droppedPath.replace(/\\/g, "/");
      const fileName = normalized.split("/").pop() ?? droppedPath;
      if (!isSupportedFile(fileName)) {
        toastOpenFailed(droppedPath);
        return;
      }
      const parentDir = normalized.substring(0, normalized.lastIndexOf("/"));
      const opened = await addRoot(parentDir);
      if (!opened) {
        toastOpenFailed(droppedPath);
        return;
      }
      const entry: FSEntry = { name: fileName, kind: "file", path: fileName };
      state.pushRecentFile({
        entry,
        rootName: state.rootName(),
        rootPath: parentDir,
      });
      await loadFileContent(entry, true, false, parentDir);
    } catch {
      toastOpenFailed(droppedPath);
    }
  };

  return (droppedPath: string) => {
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

    // Linux: the native drop is off (see lib.rs), so WebKitGTK delivers HTML5
    // drag events to the page instead — handle them here. Every other drag
    // (text into the editor, dnd-kit's pointer-based tab drags) is untouched.
    let removeHtml5Drop: (() => void) | undefined;
    if (usesHtml5Drop(navigator.platform)) {
      const handlers = createHtml5DropHandlers({
        onDropPath: (path) => void openDroppedPath(path),
        setDragOver: (over) => state.setDragOver(over),
      });
      window.addEventListener("dragenter", handlers.dragenter);
      window.addEventListener("dragover", handlers.dragover);
      window.addEventListener("dragleave", handlers.dragleave);
      window.addEventListener("drop", handlers.drop);
      removeHtml5Drop = () => {
        window.removeEventListener("dragenter", handlers.dragenter);
        window.removeEventListener("dragover", handlers.dragover);
        window.removeEventListener("dragleave", handlers.dragleave);
        window.removeEventListener("drop", handlers.drop);
      };
    }

    return () => {
      void unlisten.then((fn) => fn());
      removeHtml5Drop?.();
    };
  });
}