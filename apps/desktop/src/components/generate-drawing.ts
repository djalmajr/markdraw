// The write of a diagram the assistant generated into a `.excalidraw` file.
import { composeBelow } from "@markdraw/diagram/compose.ts";
import { sceneIntoFile } from "@markdraw/diagram/scene.ts";
import { drawingFiles, parseDrawing, tellNoAnswer } from "./drawing-files.ts";

export interface GeneratedDrawing {
  appState?: Record<string, unknown>;
  elements: unknown[];
}

/** The answer for the assistant. The person has the notice. */
async function notSaved({ absPath, rel }: { absPath: string; rel: string }): Promise<string> {
  await tellNoAnswer(absPath);
  return `The disk did not answer in time, and an earlier change to ${rel} may still be written. Nothing was generated. The user can retry the same call.`;
}

/** Writes `drawing` into the file, created when it is missing: in place of the
 *  shapes the file has, or below them (`append`). The rest of the file is of the
 *  person and stays: the settings, the pictures, and the fields this app does not
 *  know. In place of the shapes, their pictures go too: a generated diagram has
 *  none. A file that is not a drawing is refused, whatever the mode: its content is
 *  not ours to replace. A text of somebody else that the person has not seen, or not
 *  chosen about, is not replaced either (MRK-198): the file is compared once, when
 *  nothing else in the app can write it. `append` keeps what the file has by itself.
 *  What the person draws meanwhile is saved if this fails, and
 *  dropped if it wrote. */
export async function writeGeneratedDrawing(
  target: { absPath: string; rel: string; root: string },
  drawing: GeneratedDrawing,
  mode: "replace-all" | "append",
  disk: {
    createFile: (root: string, relative: string) => Promise<void>;
    readFileByPath: (root: string, relative: string) => Promise<string | null>;
    writeFile: (path: string, content: string) => Promise<void>;
  },
  /** The queue that holds the changes of the file. The app passes none. */
  queue: Pick<typeof drawingFiles, "takeOver"> = drawingFiles,
): Promise<{ ok: true; created: boolean; elements: number } | { ok: false; error: string }> {
  const fail = (reason: string) => ({ ok: false as const, error: `Could not write ${target.rel}: ${reason}` });
  // Before any wait: the canvas asks the queue what to do with its change.
  const takeover = queue.takeOver(target.absPath);
  let wrote = false;
  let tried: string | undefined;
  try {
    if (!(await takeover.ready)) return { ok: false, error: await notSaved(target) };
    const found = await takeover.look(() => disk.readFileByPath(target.root, target.rel), mode === "replace-all");
    if (found === "silent") return { ok: false, error: await notSaved(target) };
    if (found === "held") {
      return { ok: false, error: `${target.rel} was changed outside the app, and the user has not chosen which version to keep. Nothing was written.` };
    }
    if (found === "unseen") {
      return { ok: false, error: `${target.rel} was changed outside the app. Nothing was written, and the canvas now shows the change. Call again to replace it.` };
    }
    const { text: existing, isMissing } = found;
    let { appState, elements } = drawing;
    let files: Record<string, unknown> | undefined;
    if (existing !== null) {
      const current = parseDrawing(existing);
      if ("problem" in current) return fail(`the file is not a valid drawing (${current.problem})`);
      if (existing.trim() !== "") appState = current.scene.appState;
      if (mode === "append") {
        elements = composeBelow(current.scene.elements as never, elements as never);
        files = current.scene.files;
      }
    }
    const text = sceneIntoFile(existing ?? "", { appState, elements, files });
    // Refuses a file that exists but could not be read.
    if (isMissing) await disk.createFile(target.root, target.rel);
    tried = text;
    await disk.writeFile(target.absPath, text);
    wrote = true;
    return { ok: true, created: isMissing, elements: elements.length };
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  } finally {
    takeover.end({ wrote, tried });
  }
}
