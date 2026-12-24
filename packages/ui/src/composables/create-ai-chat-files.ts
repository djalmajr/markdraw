// The files that the assistant created or changed: where each one is, recorded
// when the tool call ends, and how a click on its row opens it.
//
// A tool path is not a link. `notes.md` can exist in every open folder, and the
// open folders change while the chat stays in the history, so the location is
// recorded once and a click never looks for a file of the same name elsewhere.

import type { ChatFileLocation } from "./create-ai-chat-store.ts";

export interface AiChatFilesDeps {
  /** The open folders, id → absolute path. */
  roots: () => ReadonlyMap<string, string>;
  /** How the app's own tools read a path (with several folders open, the first
   *  segment names one); null when it names none. */
  resolveToolPath: (path: string) => ChatFileLocation | null;
  /** True only when the file is confirmed gone from the disk. */
  isGone: (file: ChatFileLocation) => Promise<boolean>;
  /** Open a folder as a workspace; false when it did not open. */
  openFolder: (rootPath: string) => Promise<boolean>;
  openFile: (path: string, rootId: string) => void | Promise<void>;
  /** The file is not there: say so. */
  onGone: (path: string) => void;
}

export interface AiChatFiles {
  locate: (path: string, source?: string) => ChatFileLocation | null;
  open: (path: string, file?: ChatFileLocation) => Promise<void>;
}

export function createAiChatFiles(deps: AiChatFilesDeps): AiChatFiles {
  let lastOpen = 0;

  function locate(path: string, source?: string): ChatFileLocation | null {
    const target = path.replace(/\\/g, "/");
    if (target.startsWith("/") || /^[a-z]:\//i.test(target)) {
      // The innermost open folder that has it, else the folder it is in.
      const root = [...deps.roots().values()]
        .filter((rootPath) => target.startsWith(`${rootPath}/`))
        .sort((a, b) => b.length - a.length)[0];
      const cut = root === undefined ? target.lastIndexOf("/") : root.length;
      return { rootPath: target.slice(0, cut) || "/", path: target.slice(cut + 1) };
    }
    // Only the app's own tools are known to count from an open folder.
    return source === "app" ? deps.resolveToolPath(target) : null;
  }

  /** A chat kept before the location was recorded: the open folders decide,
   *  and two candidates are no answer. */
  async function find(path: string): Promise<ChatFileLocation | null> {
    const located = locate(path, "app");
    if (located) return located;
    const found: ChatFileLocation[] = [];
    for (const rootPath of deps.roots().values()) {
      const candidate = { rootPath, path: path.replace(/\\/g, "/") };
      if (!(await deps.isGone(candidate))) found.push(candidate);
    }
    return found.length === 1 ? found[0]! : null;
  }

  async function open(path: string, file?: ChatFileLocation): Promise<void> {
    const turn = ++lastOpen;
    const target = file ?? (await find(path));
    const gone = !target || (await deps.isGone(target));
    // A later click owns the screen.
    if (turn !== lastOpen) return;
    if (gone) {
      deps.onGone(target?.path ?? path);
      return;
    }
    const rootId = () => [...deps.roots()].find(([, rootPath]) => rootPath === target.rootPath)?.[0];
    if (rootId() === undefined && !(await deps.openFolder(target.rootPath))) return;
    const id = rootId();
    if (id === undefined || turn !== lastOpen) return;
    await deps.openFile(target.path, id);
  }

  return { locate, open };
}
