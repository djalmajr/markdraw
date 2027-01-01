import { fileManagerKind } from "./utils.ts";

/**
 * The names of files and folders in the tree: what may be asked for, and why a
 * name was refused.
 */

/** `invalid` is the answer of `isEntryName`; the others come from the disk. */
export type NameRefusalReason = "exists" | "file-in-path" | "invalid" | "not-accepted" | "outside" | "too-long" | "denied" | "failed" | "gone";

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
 * is a name, and one `/` may end it. In a rename a `/` would be a move. It does
 * not look for an entry of the same name: the tree can be old or leave entries
 * out, and only the disk knows if it tells upper from lower case. The answer of
 * the disk comes last.
 */
export function isEntryName(name: string, { path = false } = {}): boolean {
  if (path) return name.trim().replace(/\/$/, "").split("/").every((part) => isEntryName(part));
  const trimmed = name.trim();
  if (!trimmed || trimmed === "." || trimmed === "..") return false;
  // Path separators, and what common file systems reserve.
  // eslint-disable-next-line no-control-regex
  return !/[<>:"/\\|?*\x00-\x1f]/.test(trimmed);
}

/** The sentences of our own backend (apps/desktop/src-tauri/src/lib.rs), whole:
 *  a system can use the same words for something else. */
const BACKEND_SENTENCES: [RegExp, NameRefusalReason][] = [
  // `file_queue::GONE`: the file was renamed, moved or deleted by an
  // earlier operation, so this rename/move/delete changed nothing.
  [/^The file was renamed, moved or deleted before it was saved$/, "gone"],
  [/^(file|directory|destination) already exists$/, "exists"],
  [/^invalid (path|file name|directory name|destination)$/, "not-accepted"],
  [/ escapes workspace root$/, "outside"],
];

/** The error numbers of Linux and macOS. */
const UNIX_ERRORS: Record<number, NameRefusalReason> = {
  1: "denied", // EPERM
  13: "denied", // EACCES
  17: "exists", // EEXIST
  20: "file-in-path", // ENOTDIR
  22: "not-accepted", // EINVAL
  30: "denied", // EROFS
  36: "too-long", // ENAMETOOLONG on Linux
  63: "too-long", // ENAMETOOLONG on macOS
};

const WINDOWS_ERRORS: Record<number, NameRefusalReason> = {
  5: "denied", // ERROR_ACCESS_DENIED
  19: "denied", // ERROR_WRITE_PROTECT
  80: "exists", // ERROR_FILE_EXISTS
  123: "not-accepted", // ERROR_INVALID_NAME
  183: "exists", // ERROR_ALREADY_EXISTS
  206: "too-long", // ERROR_FILENAME_EXCED_RANGE
};

/** Is this page on Windows? */
export const onWindows = () => fileManagerKind(navigator.userAgent) === "explorer";

/**
 * The refusal behind an error of the disk. The backend answers with a sentence of
 * its own, or with the message of the system followed by `(os error N)`. The
 * system writes that message in its own language, so only the number counts, and
 * it means one thing on Windows and another elsewhere.
 */
export function nameRefusalOf(error: unknown, name: string, windows = onWindows()): NameRefusal {
  if (error instanceof NameRefusal) return error;
  const text = error instanceof Error ? error.message : String(error);
  const own = BACKEND_SENTENCES.find(([sentence]) => sentence.test(text));
  if (own) return new NameRefusal(own[1], name);
  const number = Number(/\(os error (\d+)\)$/.exec(text)?.[1]);
  const reason = (windows ? WINDOWS_ERRORS : UNIX_ERRORS)[number] ?? "failed";
  // The backend looks for the last name of a path itself. When the system finds
  // something there, it is a file where the path needs a folder.
  return new NameRefusal(reason === "exists" && name.includes("/") ? "file-in-path" : reason, name);
}
