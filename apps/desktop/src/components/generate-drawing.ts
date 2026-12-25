// The write of a diagram the assistant generated into a `.excalidraw` file.
import { composeBelow } from "@markdraw/diagram/compose.ts";
import { sceneToFile } from "@markdraw/diagram/scene.ts";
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

/** Writes `drawing` into the file, created when it is missing: in place of what
 *  the file has, or below it (`append`). A file that is not a drawing is
 *  refused, whatever the mode: its content is not ours to replace. */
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
  let elements = drawing.elements;
  if (existing !== null) {
    const current = parseDrawing(existing);
    if ("problem" in current) return fail(`the file is not a valid drawing (${current.problem})`);
    if (mode === "append") elements = composeBelow(current.scene.elements as never, elements as never);
  }
  try {
    // Refuses a file that exists but could not be read.
    if (existing === null) await disk.createFile(target.root, target.rel);
    await disk.writeFile(target.absPath, sceneToFile({ elements, appState: drawing.appState }));
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  return { ok: true, created: existing === null, elements: elements.length };
}
