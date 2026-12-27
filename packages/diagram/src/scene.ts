// The canonical `.excalidraw` serializer — the single home for the envelope that
// both the desktop frame (host-side persistence) and the headless CLI (static
// docs) produce. Previously the same `{ type, version, source, appState,
// elements, files }` object was hand-built in two places (the desktop frame's
// `sceneToFile` and the Trapio script's tail); this unifies them.

import type { ExcalidrawElement, ExcalidrawScene } from "./types.ts";

export interface SceneInput {
  /** Generated elements. Typed loosely so the desktop host can pass its own
   *  `unknown[]` scene through unchanged. */
  elements?: readonly unknown[];
  appState?: Record<string, unknown>;
  files?: Record<string, unknown>;
}

export interface SerializeOpts {
  /** `source` field stamped into the file. Defaults to "markdraw" so the
   *  desktop host keeps writing byte-identical files. */
  source?: string;
  /** Pretty-print with 2-space indent (used for committed doc artifacts);
   *  off by default to match the app's compact on-disk writes. */
  pretty?: boolean;
}

export function buildScene(input: SceneInput, opts: SerializeOpts = {}): ExcalidrawScene {
  return {
    type: "excalidraw",
    version: 2,
    source: opts.source ?? "markdraw",
    elements: (input.elements ?? []) as ExcalidrawElement[],
    appState: input.appState ?? {},
    files: input.files ?? {},
  };
}

export function sceneToFile(input: SceneInput, opts: SerializeOpts = {}): string {
  const scene = buildScene(input, opts);
  return opts.pretty ? JSON.stringify(scene, null, 2) : JSON.stringify(scene);
}

/** The text of a drawing file with another scene in it. What the file has besides
 *  the scene stays, also what this app does not know: the fields of the root, and
 *  the settings (`appState`) that the scene does not have. So do the order of the
 *  fields, the indentation and the line end at the end. `text` is the one of a
 *  valid drawing, or blank. */
export function sceneIntoFile(text: string, input: SceneInput): string {
  const file: { appState?: object } = text.trim() === "" ? {} : JSON.parse(text.replace(/^\uFEFF/, ""));
  // Spread, never assignment: a field can have the name `__proto__`.
  const scene = { ...file, ...buildScene(input), appState: { ...file.appState, ...input.appState } };
  const indent = /^\s*\{\r?\n([ \t]+)"/.exec(text)?.[1];
  return JSON.stringify(scene, null, indent) + (/\}\r?\n$/.test(text) ? "\n" : "");
}
