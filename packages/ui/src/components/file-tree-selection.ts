/** Where a new entry goes: inside a folder of a workspace, "" for its top. */
export interface CreatePlace {
  parentPath: string;
  rootId: string;
}

let readPlace: (() => CreatePlace | null) | null = null;

/** The tree on the page tells the place its current row gives to a new entry.
 *  The answer ends it, and is for the tree that leaves the page. */
export function provideCreatePlace(read: () => CreatePlace | null): () => void {
  readPlace = read;
  return () => {
    if (readPlace === read) readPlace = null;
  };
}

/** The place of a new entry asked for by a command: inside the folder selected
 *  in the tree, or beside the selected file. Null with nothing selected there,
 *  or with no tree on the page. */
export function selectedCreatePlace(): CreatePlace | null {
  return readPlace?.() ?? null;
}
