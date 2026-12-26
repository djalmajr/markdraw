import { onWindows } from "./entry-name.ts";

/**
 * The path, from the open folder, of the file that an include names: `target` as
 * it is written in a document of the folder `baseDirPath`. A `/` at the start is
 * the open folder. Null when the written path leaves that folder.
 *
 * The backend decides what is read (`written_path_within_root` in
 * apps/desktop/src-tauri/src/lib.rs). The same rule is here so that a refused
 * path gets the warning in the document and is not asked for, watched or kept.
 */
export function resolveIncludePath(baseDirPath: string, target: string, windows = onWindows()): string | null {
  // The name of a server.
  if (/^[\\/]{2}/.test(target)) return null;
  // The root of the drive.
  if (windows && target.startsWith("\\")) return null;

  const parts = target.startsWith("/") || !baseDirPath ? [] : baseDirPath.split("/");
  for (const part of target.split(windows ? /[\\/]/ : "/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.pop() === undefined) return null;
    } else if (windows && (/^[a-z]:/i.test(part) || /^[. ]+$/.test(part))) {
      // A drive, or a name of which Windows leaves nothing.
      return null;
    } else {
      parts.push(part);
    }
  }
  return parts.join("/");
}

/** The paths of the includes `targets` of a document, without the refused ones. */
export function resolveIncludePaths(baseDirPath: string, targets: readonly string[]): string[] {
  return targets.map((target) => resolveIncludePath(baseDirPath, target)).filter((path) => path !== null);
}

/** The folder of a path. */
export function dirOf(path: string): string {
  return path.includes("/") ? path.substring(0, path.lastIndexOf("/")) : "";
}
