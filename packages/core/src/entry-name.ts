/**
 * The names of files and folders in the tree: what may be asked for, and why a
 * name was refused.
 */

export type NameRefusalReason = "exists" | "file-in-path" | "invalid" | "too-long" | "denied" | "failed";

/** Why a file or folder did not get the name that was asked for. */
export class NameRefusal extends Error {
  readonly reason: NameRefusalReason;
  /** The name that was refused, as the disk would show it. */
  readonly entryName: string;

  constructor(reason: NameRefusalReason, entryName: string) {
    super(`Name refused (${reason}): ${entryName}`);
    this.name = "NameRefusal";
    this.reason = reason;
    this.entryName = entryName;
  }
}

/**
 * Whether `name` can be asked for in the tree. The one check of New File, New
 * Folder and Rename. A new entry can have a path (`path`): each part between `/`
 * is a name, and one `/` may end it. In a rename a `/` would be a move. It does not look for an entry of
 * the same name: the tree can be old or leave entries out, and only the disk
 * knows if it tells upper from lower case. The answer of the disk comes last.
 */
export function isEntryName(name: string, { path = false } = {}): boolean {
  if (path) return name.trim().replace(/\/$/, "").split("/").every((part) => isEntryName(part));
  const trimmed = name.trim();
  if (!trimmed || trimmed === "." || trimmed === "..") return false;
  // Path separators, and what common file systems reserve.
  // eslint-disable-next-line no-control-regex
  return !/[<>:"/\\|?*\x00-\x1f]/.test(trimmed);
}

/**
 * The refusal behind an error of the disk. The backend answers with its own
 * English sentences, or with the message of the system followed by
 * `(os error N)`. The system writes that message in its own language, so the
 * number decides. The numbers are of Linux and macOS (errno) and of Windows.
 */
export function nameRefusalOf(error: unknown, name: string): NameRefusal {
  if (error instanceof NameRefusal) return error;
  const text = error instanceof Error ? error.message : String(error);
  return new NameRefusal(reasonOf(text, name.includes("/")), name);
}

function reasonOf(text: string, isPath: boolean): NameRefusalReason {
  if (/already exists/i.test(text)) return "exists";
  if (/^invalid (path|file name|directory name|destination)$|escapes workspace root/i.test(text)) return "invalid";
  // Number 5 is "access denied" on Windows and a broken disk elsewhere.
  if (/input\/output error/i.test(text)) return "failed";
  switch (Number(/\(os error (\d+)\)/.exec(text)?.[1])) {
    case 17: // EEXIST
    case 80: // ERROR_FILE_EXISTS
    case 183: // ERROR_ALREADY_EXISTS
      // The backend says "already exists" itself for the last name of a path.
      // The system says it for a folder on the way that is a file.
      return isPath ? "file-in-path" : "exists";
    case 20: // ENOTDIR
      return "file-in-path";
    case 22: // EINVAL
    case 123: // ERROR_INVALID_NAME
      return "invalid";
    case 36: // ENAMETOOLONG on Linux
    case 63: // ENAMETOOLONG on macOS
    case 206: // ERROR_FILENAME_EXCED_RANGE
      return "too-long";
    case 1: // EPERM
    case 5: // ERROR_ACCESS_DENIED
    case 13: // EACCES
    case 19: // ERROR_WRITE_PROTECT
    case 30: // EROFS
      return "denied";
    default:
      return "failed";
  }
}
