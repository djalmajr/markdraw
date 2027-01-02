/**
 * The plain text of a skill description written in markdown (the frontmatter
 * of a SKILL.md): emphasis, code, links and heading markers become the words
 * they wrap, and escaped quotes and markdown signs lose the backslash. Text
 * that only looks like markdown stays: `snake_case_name` (underscores inside
 * a word), `2 * 3 * 4` (asterisks around spaces), a Windows path or a UNC
 * path (a backslash before a letter or another backslash), `<component>` and
 * `[optional]` (angle brackets and brackets are not markup here), and a
 * backtick with no pair. No markdown library is used: descriptions are one
 * paragraph, so a scanner over the inline shapes is enough, and the result
 * is rendered as a text node, never as HTML.
 */

// Only a quote or a markdown sign takes the backslash off: a backslash
// before anything else (a letter, a dot, another backslash) is a path.
const ESCAPABLE = new Set(["!", '"', "'", "`", "*", "_", "[", "]", "(", ")", "#", ">"]);

// The specification of skills allows 1,024 characters. A sign with no pair is looked for
// up to the end, so a much longer text of only signs would hold the screen.
const MAX_LENGTH = 10_000;

export function skillDescriptionPlainText(raw: string): string {
  if (raw.length > MAX_LENGTH) return raw;
  let out = "";
  let i = 0;
  const atLineStart = (pos: number): boolean => pos === 0 || raw[pos - 1] === "\n";
  const runLength = (pos: number, ch: string): number => {
    let n = 0;
    while (raw[pos + n] === ch) n += 1;
    return n;
  };
  // A link is `[text](address)` only: a bracket with no address is text.
  // Returns the next index past the link, or null when it is not a link.
  const parseLink = (open: number): { text: string; next: number } | null => {
    const close = raw.indexOf("]", open + 1);
    if (close === -1 || raw[close + 1] !== "(") return null;
    let depth = 0;
    let j = close + 1;
    while (j < raw.length) {
      if (raw[j] === "(") depth += 1;
      else if (raw[j] === ")") {
        depth -= 1;
        if (depth === 0) return { text: raw.slice(open + 1, close), next: j + 1 };
      }
      j += 1;
    }
    return null;
  };
  while (i < raw.length) {
    const ch = raw[i]!;
    if (ch === "\\" && i + 1 < raw.length && ESCAPABLE.has(raw[i + 1]!)) {
      out += raw[i + 1]!;
      i += 2;
      continue;
    }
    if (ch === "`") {
      const n = runLength(i, "`");
      let j = i + n;
      let found = -1;
      while (j < raw.length) {
        if (raw[j] === "`") {
          const m = runLength(j, "`");
          if (m === n) { found = j; break; }
          j += m;
        } else j += 1;
      }
      if (found === -1) { out += raw.slice(i, i + n); i += n; continue; }
      out += raw.slice(i + n, found);
      i = found + n;
      continue;
    }
    if (atLineStart(i) && ch === "#") {
      const n = runLength(i, "#");
      if (n <= 6 && (raw[i + n] === " " || raw[i + n] === "\t")) {
        i += n;
        while (raw[i] === " " || raw[i] === "\t") i += 1;
        continue;
      }
    }
    if (atLineStart(i) && ch === ">" && (raw[i + 1] === " " || raw[i + 1] === "\t")) {
      i += 1;
      while (raw[i] === " " || raw[i] === "\t") i += 1;
      continue;
    }
    if (ch === "!" && raw[i + 1] === "[") {
      const link = parseLink(i + 1);
      if (link) { out += skillDescriptionPlainText(link.text); i = link.next; continue; }
    }
    if (ch === "[") {
      const link = parseLink(i);
      if (link) { out += skillDescriptionPlainText(link.text); i = link.next; continue; }
    }
    if (ch === "*" || ch === "_") {
      const n = runLength(i, ch);
      const after = raw[i + n];
      const prev = i === 0 ? "" : raw[i - 1]!;
      const opens =
        after !== undefined && !/\s/.test(after) &&
        (ch === "*" || !/[A-Za-z0-9_]/.test(prev));
      if (opens) {
        let j = i + n;
        let close = -1;
        while (j < raw.length) {
          if (raw[j] === ch) {
            const m = runLength(j, ch);
            const before = raw[j - 1]!;
            const next = raw[j + m];
            if (m === n && !/\s/.test(before) &&
              (ch === "*" || next === undefined || !/[A-Za-z0-9_]/.test(next))) {
              close = j;
              break;
            }
            j += m;
          } else j += 1;
        }
        if (close !== -1) {
          out += skillDescriptionPlainText(raw.slice(i + n, close));
          i = close + n;
          continue;
        }
      }
      out += raw.slice(i, i + n);
      i += n;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}
