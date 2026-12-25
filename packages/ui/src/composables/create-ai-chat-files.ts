// The files that the assistant created or changed: where each one is, recorded
// when the tool call ends, and how a click on its row opens it.
//
// A row opens a file only when the app knows which one it is, and it is inside
// a folder that is open now. A tool path is not a link: `notes.md` can exist in
// every open folder, and the open folders change while the chat stays in the
// history. So the place is recorded once, nothing looks for a file of the same
// name elsewhere, and the kept place is checked again at the click: the storage
// it comes from is not trusted.

import type { ChatFileLocation } from "./create-ai-chat-store.ts";

export interface AiChatFilesDeps {
  /** The open folders, id → absolute path. */
  roots: () => ReadonlyMap<string, string>;
  /** How the app's own tools read a path (with several folders open, the first
   *  segment names one); null when it names none. */
  resolveToolPath: (path: string) => ChatFileLocation | null;
  /** True only when the file is confirmed gone from the disk. */
  isGone: (file: ChatFileLocation) => Promise<boolean>;
  openFile: (path: string, rootId: string) => void | Promise<void>;
  /** The file is not there: say so. */
  onGone: (path: string) => void;
  /** No open folder has the file: say so. */
  onFolderClosed: (path: string) => void;
}

export interface AiChatFiles {
  /** Where a tool path is, or null when it is not known or not inside an open
   *  folder. */
  locate: (path: string, source?: string) => ChatFileLocation | null;
  open: (file: ChatFileLocation) => Promise<void>;
}

/** `path` with forward slashes and without empty or `.` segments; null when a
 *  `..` could lead it out of its folder, or when nothing is left. */
function insidePath(path: string): string | null {
  const segments = path.split(/[\\/]/).filter((segment) => segment !== "" && segment !== ".");
  return segments.length === 0 || segments.includes("..") ? null : segments.join("/");
}

/** Whether a kept place names a file inside its folder. */
export function isInsideItsFolder(file: ChatFileLocation): boolean {
  return insidePath(file.path) !== null;
}

export function createAiChatFiles(deps: AiChatFilesDeps): AiChatFiles {
  let lastOpen = 0;

  function locate(path: string, source?: string): ChatFileLocation | null {
    const target = path.replace(/\\/g, "/");
    let place: ChatFileLocation | null = null;
    if (target.startsWith("/") || /^[a-z]:\//i.test(target)) {
      // The innermost open folder that has it.
      const rootPath = [...deps.roots().values()]
        .filter((root) => target.startsWith(`${root}/`))
        .sort((a, b) => b.length - a.length)[0];
      if (rootPath !== undefined) place = { rootPath, path: target.slice(rootPath.length + 1) };
    } else if (source === "app") {
      // Only the app's own tools are known to count from an open folder.
      place = deps.resolveToolPath(target);
    }
    const inside = place && insidePath(place.path);
    return place && inside ? { rootPath: place.rootPath, path: inside } : null;
  }

  async function open(file: ChatFileLocation): Promise<void> {
    const turn = ++lastOpen;
    const path = insidePath(file.path);
    // The row of such a place is text; nothing else may call this with one.
    if (path === null) return;
    const rootId = () => [...deps.roots()].find(([, rootPath]) => rootPath === file.rootPath)?.[0];
    if (rootId() === undefined) {
      deps.onFolderClosed(path);
      return;
    }
    const gone = await deps.isGone({ rootPath: file.rootPath, path });
    // A later click owns the screen.
    if (turn !== lastOpen) return;
    if (gone) {
      deps.onGone(path);
      return;
    }
    // The folder can close while the disk answers.
    const id = rootId();
    if (id === undefined) deps.onFolderClosed(path);
    else await deps.openFile(path, id);
  }

  return { locate, open };
}
