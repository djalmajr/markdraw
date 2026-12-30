export interface FSEntry {
  name: string;
  kind: "file" | "directory";
  path: string;
  /** Handle is available in native folder mode, absent in URL mode and fallback mode */
  handle?: FileSystemFileHandle | FileSystemDirectoryHandle;
  /** File object available in fallback mode (input webkitdirectory) */
  file?: File;
  /** A directory whose contents were not read (`children` is absent, never
   *  an empty list): the page must not take it for an empty folder. */
  unread?: boolean;
  /** Read only because it was in `opened`: closing it is a page-only
   *  change (back to `unread`, no disk read). */
  onDemand?: boolean;
  children?: FSEntry[];
}

/** A workspace root folder. Desktop uses absolute path as id, extension uses handle.name. */
export interface WorkspaceRoot {
  collapsed: boolean;
  entries: FSEntry[];
  id: string;
  name: string;
}

/** A file path qualified by its workspace root id. */
export interface QualifiedPath {
  path: string;
  rootId: string;
}
