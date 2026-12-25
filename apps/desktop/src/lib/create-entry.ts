import type { FSEntry } from "@markdraw/core/types.ts";
import { nameRefusalOf } from "@markdraw/core/entry-name.ts";
import { withDefaultExtension } from "./fs-paths.ts";

interface CreateEntryDeps {
  /** Both create on disk and read the tree again. */
  folder: {
    handleCreateFile: (parentRel: string, name: string, rootId: string) => Promise<string>;
    handleCreateFolder: (parentRel: string, name: string, rootId: string) => Promise<string>;
  };
  findEntry: (path: string, rootId: string) => FSEntry | null | undefined;
  open: (entry: FSEntry, rootId: string) => unknown;
}

/** Creates the entry named in the file tree. Rejects with a `NameRefusal` when
 *  the disk refuses it; a new file that does not open is not a refusal. */
export function createEntryHandler({ folder, findEntry, open }: CreateEntryDeps) {
  return async (parentRel: string, name: string, kind: "file" | "folder", rootId: string): Promise<void> => {
    if (kind === "folder") {
      await folder.handleCreateFolder(parentRel, name, rootId).catch((error: unknown) => {
        throw nameRefusalOf(error, name);
      });
      return;
    }
    const relative = await folder.handleCreateFile(parentRel, name, rootId).catch((error: unknown) => {
      throw nameRefusalOf(error, withDefaultExtension(name));
    });
    const entry = findEntry(relative, rootId);
    if (entry?.kind !== "file") return;
    // The name field closes now: it does not wait for the file to load.
    void Promise.resolve(open(entry, rootId)).catch((error: unknown) => {
      console.error("Failed to open the new file:", error);
    });
  };
}
