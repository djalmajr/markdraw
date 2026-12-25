// The line ends of the documents on the disk (MRK-239). The tabs hold every text
// with `\n`; a write gives back the ends the file has. They are taken from the
// text the write replaces. When the file is gone, or a write that failed cut it,
// the ones it had when it was last read whole are used.

import { normalizeLineEnds, restoreLineEnds } from "@markdraw/core/line-ends.ts";

/** By absolute path, the last whole text of the files with an end that is not
 *  `\n`. A file with one kind of end keeps only that end. */
const known = new Map<string, string>();

/** The file has exactly `raw` now: it was read whole, or written. */
export function rememberLineEnds(path: string, raw: string): void {
  if (!raw.includes("\r")) known.delete(path);
  else known.set(path, /[\r\n]/.test(raw.replaceAll("\r\n", "")) ? raw : "\r\n");
}

/** The text of a file that was read whole, as a tab holds it. */
export function documentText(path: string, raw: string): string {
  rememberLineEnds(path, raw);
  return normalizeLineEnds(raw);
}

/** What to write in the file so that it has `text`. `raw` is what the disk has
 *  now; without it, or when it has no line end, the ends known for the file. */
export function textForDisk(path: string, text: string, raw?: string): string {
  return restoreLineEnds(text, raw && /[\r\n]/.test(raw) ? raw : known.get(path) ?? "");
}

/** The file, or the folder it is in, has another path now. */
export function moveLineEnds(from: string, to: string): void {
  for (const [path, raw] of [...known]) {
    if (path !== from && !path.startsWith(`${from}/`)) continue;
    known.delete(path);
    known.set(to + path.slice(from.length), raw);
  }
}
