import { fileKind, isSupportedFile } from "./utils.ts";

/**
 * Whether a file of this name is listed by the file tree when the
 * "Show All Files" preference is OFF: supported documents
 * (Markdown/AsciiDoc), Excalidraw scenes, and HTML files. Images,
 * PDFs and every other kind stay hidden until the preference is on.
 *
 * Single source of truth for the tree's `typeAllowed` rule (MRK-96):
 * `computeVisiblePaths` in packages/ui's file-tree.tsx and the
 * `quickOpenFiles` memo in app-shell.tsx both call this — do not
 * re-list the extensions anywhere else. The expression is exactly the
 * one the tree used inline before the move (`isSupportedFile(name) ||
 * kind === "excalidraw" || kind === "html"` with `kind = fileKind(name)`),
 * so the tree's visible set is unchanged; Quick Open simply honours the
 * same rule now.
 */
export function isTreeVisibleFileType(name: string): boolean {
  const kind = fileKind(name);
  return isSupportedFile(name) || kind === "excalidraw" || kind === "html";
}