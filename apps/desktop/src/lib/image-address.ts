import { documentRootId, type PaneStore } from "@markdraw/ui/composables/create-pane-store.ts";
import { imagePath } from "@markdraw/core/image-address.ts";
import { fileAddress } from "./media-asset.ts";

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
