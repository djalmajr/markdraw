// A file the person asked the app to open from outside (command line,
// second start, macOS event) that the app does not open, and why. The
// refusal is told once for a whole batch: several refused files at once
// are one notice with how many, not one for each.

/** What `openFileByAbsolutePath` answers for a file asked from outside.
 *  "told": the thing did not open, and the person was already told why by
 *  the flow that refused it — the folder that cannot be read says so itself,
 *  with its name and reason (MRK-397): the batch reporter adds nothing. */
export type ExternalOpenReason = "type" | "hidden" | "missing" | "unreadable";
export type ExternalOpenResult = boolean | ExternalOpenReason | "told";

export interface ExternalOpenRefusal {
  path: string;
  reason: ExternalOpenReason;
}

/** The base name of a path, for the notice: plain text, never markup. */
export function externalRefusalName(path: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
  return normalized.split("/").pop() || path;
}

/** The refusal of an outside open, or null when the file opened. A plain
 *  `false` (the tab did not come up) is a file that cannot be read. "told"
 *  refused itself, with the reason: no refusal is recorded. */
export function refusalFromResult(path: string, result: ExternalOpenResult): ExternalOpenRefusal | null {
  if (result === true || result === "told") return null;
  if (result === false) return { path, reason: "unreadable" };
  return { path, reason: result };
}

/** Accumulates the refusals of one batch and tells them once, in order. */
export function createExternalOpenReporter(tell: (refusals: readonly ExternalOpenRefusal[]) => void) {
  let pending: ExternalOpenRefusal[] = [];

  return {
    /** Record one outside open. Successful opens record nothing. */
    record(path: string, result: ExternalOpenResult): void {
      const refusal = refusalFromResult(path, result);
      if (refusal) pending.push(refusal);
    },
    /** Tell the pending refusals, if any, as one notice, and clear them. */
    flush(): void {
      if (pending.length === 0) return;
      const told = pending;
      pending = [];
      tell(told);
    },
    /** The refusals recorded since the last flush, in order. */
    pending: (): readonly ExternalOpenRefusal[] => pending,
  };
}
