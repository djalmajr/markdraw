// The line ends of a file (MRK-239). The editor holds every text with `\n`; the
// disk keeps the ends the file has, so an edit of one line changes one line.

const LINE_END = /\r\n|\r|\n/g;
const DEFAULT_END = "\n";

/** The text with `\n` at the end of every line, as the editor holds it. */
export function normalizeLineEnds(text: string): string {
  return text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;
}

/** The most common line end of the text. The one that comes first wins a tie. */
function commonEnd(ends: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const end of ends) counts.set(end, (counts.get(end) ?? 0) + 1);
  let best = DEFAULT_END;
  let most = 0;
  for (const [end, count] of counts) if (count > most) [best, most] = [end, count];
  return best;
}

/** `text` with the line ends of `original`, the text it replaces. The lines equal
 *  at the start and at the end of both keep the ends they had. The lines in
 *  between, which changed, get the most common end of `original`. */
export function restoreLineEnds(text: string, original: string): string {
  const next = normalizeLineEnds(text);
  if (!original.includes("\r")) return next;
  const ends = original.match(LINE_END) ?? [];
  const common = commonEnd(ends);
  if (ends.every((end) => end === common)) return next.replaceAll("\n", common);

  const before = normalizeLineEnds(original).split("\n");
  const after = next.split("\n");
  const shortest = Math.min(before.length, after.length);
  let start = 0;
  while (start < shortest && before[start] === after[start]) start += 1;
  let tail = 0;
  while (tail < shortest - start && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail += 1;

  const shift = before.length - after.length;
  let result = "";
  let last = "";
  for (let line = 0; line < after.length - 1; line += 1) {
    const kept = line < start ? ends[line] : line >= after.length - tail ? ends[line + shift] : undefined;
    const end = kept ?? common;
    // A `\n` right after a `\r` would make one line end of the two.
    last = last === "\r" && after[line] === "" && end === "\n" ? "\r" : end;
    result += after[line] + last;
  }
  return result + after[after.length - 1];
}
