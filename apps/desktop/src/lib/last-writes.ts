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
  /** The place of the last write of each file among all of them. */
  const order = new Map<string, number>();
  let writes = 0;
  return {
    isOurs: (path, disk) => last.get(path) === disk,
    wrote(path, text) {
      order.set(path, writes += 1);
      last.set(path, text);
    },
    reading(path) {
      const before = order.get(path);
      return (found) => {
        // Only a write of this file: one of another file says nothing about it.
        if (order.get(path) !== before || isWriting(path)) return false;
        if (last.get(path) !== found) last.delete(path);
        return true;
      };
    },
    moved(from, to) {
      for (const known of [last, order] as Map<string, unknown>[]) {
        for (const [path, value] of [...known]) {
          if (path !== from && !path.startsWith(`${from}/`)) continue;
          known.delete(path);
          known.set(to + path.slice(from.length), value);
        }
      }
    },
    retain(keep) {
      for (const path of order.keys()) {
        if (keep(path)) continue;
        order.delete(path);
        last.delete(path);
      }
    },
  };
}
