// What the disk has for a document, asked just before a write (MRK-198).

import { readFileContent } from "./fs.ts";
import { normalizeLineEnds } from "@markdraw/core/line-ends.ts";

/** Why a text is not written although the disk accepts it: it would replace what
 *  somebody else wrote. The tab is held until the person chooses, or until the
 *  disk has its text. */
export const CHANGED_ELSEWHERE = "The file was changed by someone else after the last save";

export type FileOnDisk =
  /** `text` as a tab holds it, with `\n`; `raw` as it is in the file. */
  | { text: string; raw: string }
  /** `missing`: there is no file. `notText`: the file is there, and is not text. */
  | { error: unknown; missing: boolean; notText: boolean };

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export async function readFileOnDisk(path: string, read = readFileContent): Promise<FileOnDisk> {
  try {
    const raw = await read(path);
    return { text: normalizeLineEnds(raw), raw };
  } catch (error) {
    const message = messageOf(error);
    return {
      error,
      // Rust reports the OS error text without the path: ENOENT and ENOTDIR on
      // POSIX, 2 and 3 on Windows.
      missing: /os error (?:2|3|20)\b|no such (?:file or )?directory|cannot find the (?:path|file)|ENOENT/i.test(message),
      notText: /valid UTF-8/i.test(message),
    };
  }
}

/** What the app knows about its own writes, and who tells the person about the
 *  writes of others (folder.ts). Paths are absolute. */
export interface DocumentDisk {
  /** Reads the file, and learns from it whether our last text is still there. */
  read: (path: string) => Promise<FileOnDisk>;
  /** `disk` is what the app saved from a tab that has more text now: only then may
   *  a close replace it. What another tab saved is not (MRK-256). */
  isOurs: (path: string, disk: string) => boolean;
  /** The app wrote `text`. */
  wrote: (path: string, text: string) => void;
  /** Holds every tab of the file with a text that would replace what `found`
   *  has, and shows the notice. */
  holdBack: (path: string, found: FileOnDisk) => void;
  /** The writes of the app to that file that are on their way have ended. */
  settled: (path: string) => Promise<void>;
  /** A question about these files opens: only the one who asks writes them, until
   *  the function it returns is called (open-questions.ts). */
  asking: (paths: readonly string[]) => () => void;
}
