// The files a question is open about: "Save and close, Discard or Cancel?", or
// "Quit anyway?" (MRK-250).
//
// Nothing writes those files meanwhile, or the answer would come too late: a
// text the person discards must not be on the disk. The one who asks writes what
// the answer says.

import { createSignal } from "solid-js";

export interface OpenQuestions {
  /** A question about these files opens. The function it returns closes it. */
  open: (paths: readonly string[]) => () => void;
  /** Tells a computation when it changes. */
  isOpen: (path: string) => boolean;
  /** How many were opened about the file. Another number after an `await` means
   *  that one opened meanwhile, also when it has its answer. */
  count: (path: string) => number;
}

export function createOpenQuestions(): OpenQuestions {
  const now = new Set<ReadonlySet<string>>();
  const counts = new Map<string, number>();
  const [version, setVersion] = createSignal(0);
  const publish = () => setVersion((value) => value + 1);
  const isOpen = (path: string) => [...now].some((paths) => paths.has(path));
  return {
    open(paths) {
      const question = new Set(paths);
      now.add(question);
      for (const path of question) counts.set(path, (counts.get(path) ?? 0) + 1);
      publish();
      return () => {
        now.delete(question);
        publish();
      };
    },
    isOpen: (path) => (version(), isOpen(path)),
    count: (path) => counts.get(path) ?? 0,
  };
}
