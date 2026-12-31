export interface TextChange {
  from: number;
  insert: string;
  to: number;
}

/** Without what the two texts of a change have in common at each end. */
function trimmed(before: string, { from, insert, to }: TextChange): TextChange {
  let start = 0;
  let end = 0;
  const most = Math.min(to - from, insert.length);
  while (start < most && before[from + start] === insert[start]) start += 1;
  while (end < most - start && before[to - end - 1] === insert[insert.length - end - 1]) end += 1;
  return { from: from + start, insert: insert.slice(start, insert.length - end), to: to - end };
}

/** The lines taken out and put in, together, that are worth telling apart: the
 *  time and the memory of the search grow with the square of them. */
const MAX_EDITS = 1_000;

/**
 * The lines that stay, as [place in `a`, place in `b`] and in order, with the
 * fewest taken out and put in (Myers, "An O(ND) Difference Algorithm"). How far
 * apart the changes are costs next to nothing. None above MAX_EDITS.
 */
function keptLines(a: readonly string[], b: readonly string[]): [number, number][] {
  // rows[d][k + d]: how far in `a` one gets with d edits, where k is how many
  // more lines of `a` than of `b` are behind.
  const rows: Int32Array[] = [];
  const reached = (d: number, k: number): number => rows[d]![k + d]!;
  const putsIn = (d: number, k: number): boolean => k === -d || (k !== d && reached(d - 1, k - 1) < reached(d - 1, k + 1));
  const start = (d: number, k: number): number => {
    if (d === 0) return 0;
    return putsIn(d, k) ? reached(d - 1, k + 1) : reached(d - 1, k - 1) + 1;
  };
  for (let d = 0; d <= Math.min(MAX_EDITS, a.length + b.length); d += 1) {
    const row = new Int32Array(2 * d + 1);
    rows.push(row);
    for (let k = -d; k <= d; k += 2) {
      let x = start(d, k);
      while (x < a.length && x - k < b.length && a[x] === b[x - k]) x += 1;
      row[k + d] = x;
      if (x < a.length || x - k < b.length) continue;
      const kept: [number, number][] = [];
      for (let [edits, more] = [d, k]; edits >= 0; edits -= 1) {
        for (const first = start(edits, more); x > first; ) {
          x -= 1;
          kept.push([x, x - more]);
        }
        if (edits === 0) break;
        if (putsIn(edits, more)) more += 1;
        else [x, more] = [x - 1, more - 1];
      }
      return kept.reverse();
    }
  }
  return [];
}

/**
 * What to change in `before` to have `after`, in order, and nothing else: what
 * an editor knows of the rest of the text (the caret, the steps to undo) stays
 * true. In one line it is a single change, from the first letter that is
 * another to the last one. Both have "\n" between their lines.
 */
export function textChanges(before: string, after: string): TextChange[] {
  const whole = trimmed(before, { from: 0, insert: after, to: before.length });
  if (whole.from === whole.to && !whole.insert) return [];
  // Whole lines around the change, so that two lines far apart are two changes.
  const from = before.slice(0, whole.from).lastIndexOf("\n") + 1;
  const lineEnd = before.indexOf("\n", whole.to);
  const to = lineEnd < 0 ? before.length : lineEnd;
  const target = after.slice(from, after.length - (before.length - to));

  const oldLines = before.slice(from, to).split("\n");
  const newLines = target.split("\n");
  const changes: TextChange[] = [];
  let [oldLine, newLine] = [0, 0];
  // Each line with an end of its own, also the last one of each side.
  let [oldAt, newAt] = [from, 0];
  for (const [oldKept, newKept] of [...keptLines(oldLines, newLines), [oldLines.length, newLines.length] as const]) {
    const [oldFrom, newFrom] = [oldAt, newAt];
    while (oldLine < oldKept) oldAt += oldLines[oldLine++]!.length + 1;
    while (newLine < newKept) newAt += newLines[newLine++]!.length + 1;
    let change: TextChange = { from: oldFrom, insert: `${target}\n`.slice(newFrom, newAt), to: oldAt };
    // The end of the last line is not in the text: the one before it is.
    if (oldFrom > to) change = { from: to, insert: `\n${change.insert.slice(0, -1)}`, to };
    else if (oldAt > to && !change.insert) change = { ...change, from: oldFrom - 1, to };
    else if (oldAt > to) change = { ...change, insert: change.insert.slice(0, -1), to };
    if (oldAt > oldFrom || newAt > newFrom) changes.push(trimmed(before, change));
    // The line that stays.
    oldAt += (oldLines[oldLine++]?.length ?? 0) + 1;
    newAt += (newLines[newLine++]?.length ?? 0) + 1;
  }
  return changes;
}
