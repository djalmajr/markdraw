// The files that something outside of the app asks for: the command line, a second start,
// the Finder. They open one at a time, in the order in which they came, and none opens
// while a question is on the screen: it would change the tabs that the question is about
// (MRK-131). The next answer to a question goes on with the rest.

/** The refusals of one request of the person are told together: a file that comes this
 *  soon after the last one is of the same request. */
const QUIET_MS = 300;

/** One for each page of the app. */
export function createPendingOpenFiles({ open, isDialogOpen, onQuiet }: {
  open: (path: string) => unknown;
  isDialogOpen: () => boolean;
  /** Nothing is left, and nothing came for a moment. */
  onQuiet?: () => void;
}) {
  const queue: string[] = [];
  let draining: Promise<void> | undefined;
  let quiet: ReturnType<typeof setTimeout> | undefined;

  async function drain(): Promise<void> {
    while (queue.length > 0 && !isDialogOpen()) {
      const path = queue.shift()!;
      try {
        await open(path);
      } catch (error) {
        // The ones behind it still open.
        console.error("Failed to open a queued file:", path, error);
      }
    }
  }

  /** Opens what waits. Ends when nothing is left or a question came up; a call in the
   *  middle of it waits for the same end. */
  function replay(): Promise<void> {
    if (draining) return draining;
    // One turn later: `draining` has to be there when `open` asks for another file.
    draining = Promise.resolve().then(drain).then(() => {
      draining = undefined;
      // A file, or the answer to the question, that came as the last one ended.
      if (queue.length > 0 && !isDialogOpen()) return replay();
      clearTimeout(quiet);
      if (queue.length === 0 && onQuiet) quiet = setTimeout(onQuiet, QUIET_MS);
    });
    return draining;
  }

  return {
    replay,
    request(path: string | null | undefined): void {
      if (!path) return;
      clearTimeout(quiet);
      queue.push(path);
      if (!isDialogOpen()) void replay();
    },
  };
}
