// The write of a diagram the assistant generated into a `.excalidraw` file.
import { composeBelow } from "@markdraw/diagram/compose.ts";
import { sceneIntoFile } from "@markdraw/diagram/scene.ts";
import { drawingFiles, parseDrawing } from "./drawing-files.ts";

export interface GeneratedDrawing {
  appState?: Record<string, unknown>;
  elements: unknown[];
}

/** Why nothing may be generated into the file now: it has a change of somebody
 *  else that the person has not seen, or not chosen about (MRK-198). `append`
 *  keeps what the file has by itself. */
export async function outsideChange(
  target: { absPath: string; rel: string },
  mode: "replace-all" | "append",
): Promise<string | null> {
  if (drawingFiles.isHeld(target.absPath)) {
    return `${target.rel} was changed outside the app, and the user has not chosen which version to keep. Nothing was written.`;
  }
  if (mode === "replace-all" && (await drawingFiles.hasUnseenText(target.absPath))) {
    return `${target.rel} was changed outside the app. Nothing was written, and the canvas now shows the change. Call again to replace it.`;
  }
  return null;
}

/** Writes `drawing` into the file, created when it is missing: in place of the
 *  shapes the file has, or below them (`append`). The rest of the file is of the
 *  person and stays: the settings, the pictures, and the fields this app does not
 *  know. In place of the shapes, their pictures go too: a generated diagram has
 *  none. A file that is not a drawing is refused, whatever the mode: its content is
 *  not ours to replace. */
export async function writeGeneratedDrawing(
  target: { absPath: string; rel: string; root: string },
  drawing: GeneratedDrawing,
  mode: "replace-all" | "append",
  disk: {
    createFile: (root: string, relative: string) => Promise<void>;
    readFileByPath: (root: string, relative: string) => Promise<string | null>;
    writeFile: (path: string, content: string) => Promise<void>;
  },
): Promise<{ ok: true; created: boolean; elements: number } | { ok: false; error: string }> {
  const fail = (reason: string) => ({ ok: false as const, error: `Could not write ${target.rel}: ${reason}` });
  const existing = await disk.readFileByPath(target.root, target.rel);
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
  try {
    // Refuses a file that exists but could not be read.
    if (existing === null) await disk.createFile(target.root, target.rel);
    await disk.writeFile(target.absPath, sceneIntoFile(existing ?? "", { appState, elements, files }));
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  return { ok: true, created: existing === null, elements: elements.length };
}
