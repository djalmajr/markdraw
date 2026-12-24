import { isSupportedFile } from "@markdraw/core/utils.ts";
import { documentRootId, type PaneStore } from "@markdraw/ui/composables/create-pane-store.ts";

/** The folder and relative path to index after the document open in `pane` was
 *  saved, or null when it is not indexed: a scratch, a file with no open folder
 *  or a type the index does not read. */
export function savedFileIndexTarget(
  pane: PaneStore,
  rootPaths: ReadonlyMap<string, string>,
): { root: string; path: string } | null {
  const file = pane.selectedFile();
  const rootId = documentRootId(pane);
  // A scratch lives under a root that is never open, so it has no path here.
  const root = rootId ? rootPaths.get(rootId) : undefined;
  if (!file || !root) return null;
  const path = file.path.startsWith(root) ? file.path.slice(root.length).replace(/^\/+/, "") : file.path;
  return path && isSupportedFile(path) ? { root, path } : null;
}
