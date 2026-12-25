// The last text the app wrote to each document, to tell our own writes from the
// ones of others (MRK-198).
//
// A text is ours only while nobody else touched the file: `git stash` can take it
// away and `git stash pop` bring the same text back, and then it is news. So
// every read of the file reports what it found, and another text there ends what
// is known about ours.

export interface LastWrites {
  /** Does the file still have what the app itself left there? */
  isOurs: (path: string, disk: string) => boolean;
  /** The app wrote `text`. */
  wrote: (path: string, text: string) => void;
  /** Called when a read of the file starts. The function it returns takes what
   *  the read found, or null when there was no text, and says whether that is news:
   *  a read beside a write of ours may have the text from before it. */
  reading: (path: string) => (found: string | null) => boolean;
  /** The file, or the folder above it, has another name. */
  moved: (from: string, to: string) => void;
  /** Forgets the files that `keep` refuses: no text stays in memory for nothing. */
  retain: (keep: (path: string) => boolean) => void;
}

/** `isWriting`: a write of the app to that file did not end yet. */
export function createLastWrites(isWriting: (path: string) => boolean): LastWrites {
  const last = new Map<string, string>();
  let writes = 0;
  return {
    isOurs: (path, disk) => last.get(path) === disk,
    wrote(path, text) {
      writes += 1;
      last.set(path, text);
    },
    reading(path) {
      const before = writes;
      return (found) => {
        if (writes !== before || isWriting(path)) return false;
        if (last.get(path) !== found) last.delete(path);
        return true;
      };
    },
    moved(from, to) {
      for (const [path, text] of [...last]) {
        if (path !== from && !path.startsWith(`${from}/`)) continue;
        last.delete(path);
        last.set(to + path.slice(from.length), text);
      }
    },
    retain(keep) {
      for (const path of last.keys()) if (!keep(path)) last.delete(path);
    },
  };
}
