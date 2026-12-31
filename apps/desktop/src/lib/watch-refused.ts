/** Folders `watch_dirs` refused to watch that the person has not been
 * told about yet. The set is kept for the whole run, so each folder is
 * told once even when the list is sent again. A folder that is gone is
 * never in the refusal list: the backend only reports folders that
 * still exist. `open` are the folders of now: the answer for a large one
 * can come after the person closed it. */

export function untoldRefusals(refused: string[], told: Set<string>, open: Iterable<string>): string[] {
  // A refusal can name any folder the tree reads, not only a root.
  const roots = Array.from(open, (p) => p.replace(/\\/g, "/").replace(/\/+$/, ""));
  const within = (path: string) =>
    roots.some((root) => path === root || path.startsWith(`${root}/`));
  const fresh: string[] = [];
  for (const raw of refused) {
    const path = raw.replace(/\\/g, "/");
    if (within(path) && !told.has(path) && !fresh.includes(path)) fresh.push(path);
  }
  return fresh;
}

export function markTold(refused: string[], told: Set<string>): void {
  for (const path of refused) told.add(path);
}

/** The last part of a path, for the message: `/ws/docs` → `docs`. */
export function refusalName(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? path;
}
