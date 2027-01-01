import { documentRootId, type PaneStore } from "@markdraw/ui/composables/create-pane-store.ts";
import { fileAddress } from "./media-asset.ts";
import { decodeMaybe } from "./navigation-target.ts";

const LETTER =
  /%[0-7][\da-f]|%[cd][\da-f]%[89ab][\da-f]|%e[\da-f](?:%[89ab][\da-f]){2}|%f[0-7](?:%[89ab][\da-f]){3}/gi;

/** The name that one part of an address stands for. */
function decodeName(part: string): string {
  // An escape never makes a separator or a step up: that part stays as it is
  // written, also for a file of Linux that has a `\` in its name.
  if (/%(?:2f|5c|00)/i.test(part)) return part;
  // AsciiDoc encodes the spaces of `foto 100%.png` and leaves the `%`, and `%de`
  // of `50%desconto natal.png` is no letter. So each letter is decoded on its own
  // (one to four bytes of UTF-8), and a `%` that starts none is itself.
  const name = part.replace(LETTER, decodeMaybe);
  // Windows also ignores the dots and spaces at the end of a name.
  return name !== part && /(?:^|\\)\.\.?[ .]*(?:\\|$)/.test(name) ? part : name;
}

/** Whether the whole address is a URL or a drive, not a name in the folder. On
 *  Linux and Mac a `:` inside a name (`a:b.png`) is an ordinary letter; a scheme
 *  with `//`, a known URL scheme or a drive letter is not. */
function isUrl(address: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(address)
    || /^(?:https?|ftp|file|data|asset|mailto|tel):/i.test(address)
    || /^[A-Z]:/.test(address)
    || /^[a-z]:(?:[/\\]|$)/.test(address);
}

/**
 * The path, from the open folder, of the file that the address of an image names
 * in the document at `documentPath`. A path that starts with `/` starts at the
 * open folder. Null when the address names no file of the folder: it has a scheme
 * (`https:`, `data:`), or it is empty.
 */
export function imagePath(address: string, documentPath: string): string | null {
  const isWindows = typeof navigator !== "undefined" && navigator.platform.startsWith("Win");
  if (isWindows ? /^[a-z][a-z0-9+.-]*:/i.test(address) : isUrl(address)) return null;
  let written = address.replace(/[?#].*$/s, "");
  if (!written) return null;
  // No name has a `\` there, and the Markdown converter writes it as `%5C` (a file can
  // be called `50%5c.png`).
  if (isWindows) written = written.replace(/\\|%5C/g, "/");
  if (written.startsWith("/")) return written.slice(1).split("/").map(decodeName).join("/");
  const parts = documentPath.split("/").slice(0, -1);
  for (const part of written.split("/")) {
    if (part === "..") parts.pop();
    else if (part !== "" && part !== ".") parts.push(decodeName(part));
  }
  return parts.join("/");
}

/** The address that shows an image of the document in `pane`, or null for one that
 *  stays as it is written. */
export function imageAddress(
  address: string,
  pane: Pick<PaneStore, "selectedFile" | "selectedRootId" | "tabs">,
  rootPaths: ReadonlyMap<string, string>,
): string | null {
  const file = pane.selectedFile();
  const root = rootPaths.get(documentRootId(pane) ?? "");
  if (!file || !root) return null;
  const path = imagePath(address, file.path);
  return path === null ? null : fileAddress(`${root}/${path}`);
}
