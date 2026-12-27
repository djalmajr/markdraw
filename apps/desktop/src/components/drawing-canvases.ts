// The canvases on the screen, for who acts on one from outside: Ctrl+I and the assistant.
// A drawing can be in both panes (MRK-351), so there is one handle for each canvas, and not
// for each file: the end of one leaves the other (MRK-363).
import type { ExcalidrawFrameApi } from "./excalidraw-frame.tsx";

const LOOK_AGAIN_MS = 150;

export function createDrawingCanvases(deps: {
  activePane: () => number;
  /** The file of the drawing that the active pane shows, or null when it shows none. */
  activePath: () => string | null;
}) {
  /** The one that opened last is the last one. */
  const open = new Set<{ path: string; api: ExcalidrawFrameApi }>();

  /** The canvas of the active pane, or null when it has none. */
  function active(): ExcalidrawFrameApi | null {
    const path = deps.activePath();
    if (path === null) return null;
    return [...open].find((canvas) => canvas.path === path && canvas.api.pane() === deps.activePane())?.api ?? null;
  }

  /** The canvas for a file: the one of the active pane when it shows that file, also while
   *  that one is still to open. Else any that has it. */
  const canvasOf = (path: string): ExcalidrawFrameApi | null =>
    deps.activePath() === path ? active() : [...open].findLast((canvas) => canvas.path === path)?.api ?? null;

  return {
    active,

    /** A canvas opened. The function it returns takes that one away. */
    add(path: string, api: ExcalidrawFrameApi): () => void {
      const canvas = { path, api };
      open.add(canvas);
      return () => { open.delete(canvas); };
    },

    /** Waits until the canvas for `path` is there and answers: it is added before its page
     *  is ready. Null after `limitMs`. */
    async ready(path: string, limitMs = 8_000): Promise<ExcalidrawFrameApi | null> {
      const end = Date.now() + limitMs;
      for (;;) {
        const api = canvasOf(path);
        // A file that could not be opened never gets a canvas: the caller hears the reason
        // from the handle instead of waiting for the limit.
        if (api && (api.problem() !== null || (await api.getScene()) !== null)) return api;
        if (Date.now() >= end) return null;
        await new Promise((resolve) => setTimeout(resolve, LOOK_AGAIN_MS));
      }
    },
  };
}
