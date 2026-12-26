import { documentRootId, type PaneStore } from "@markdraw/ui/composables/create-pane-store.ts";
import { fileAddress } from "./media-asset.ts";
import { decodeMaybe } from "./navigation-target.ts";

/** The name that one part of an address stands for. */
function decodeName(part: string): string {
  // An escape never makes a separator or a step up: that part stays as it is
  // written, also for a file of Linux that has a `\` in its name.
  if (/%(?:2f|5c|00)/i.test(part)) return part;
  // AsciiDoc encodes the spaces of `foto 100%.png` and leaves the `%`: one that
  // starts no escape is itself, as in a browser, and the escapes still count.
  const name = decodeMaybe(part.replace(/%(?![0-9a-f]{2})/gi, "%25"));
  // Windows also ignores the dots and spaces at the end of a name.
  return name !== part && /(?:^|\\)\.\.?[ .]*(?:\\|$)/.test(name) ? part : name;
}

/**
 * The path, from the open folder, of the file that the address of an image names
 * in the document at `documentPath`. A path that starts with `/` starts at the
 * open folder. Null when the address names no file of the folder: it has a scheme
 * (`https:`, `data:`), or it is empty.
 */
export function imagePath(address: string, documentPath: string): string | null {
  if (/^[a-z][a-z0-9+.-]*:/i.test(address)) return null;
  const written = address.replace(/[?#].*$/s, "");
  if (!written) return null;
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
