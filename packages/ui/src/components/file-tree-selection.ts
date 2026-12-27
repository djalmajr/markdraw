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

let openedFolder: string | null = null;

/** The folder the person opened last, also when it was open already: a new entry
 *  goes to its top until the person chooses a row or goes to a document, which
 *  end it with null. */
export function setOpenedFolder(rootId: string | null): void {
  openedFolder = rootId;
}

export function lastOpenedFolder(): string | null {
  return openedFolder;
}

/** The place of a new entry asked for by a command: inside the folder selected
 *  in the tree, or beside the selected file. Null with nothing selected there,
 *  or with no tree on the page. */
export function selectedCreatePlace(): CreatePlace | null {
  return readPlace?.() ?? null;
}
