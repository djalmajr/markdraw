// Partial markdown of the assistant reply while streaming: while the text is
// arriving, an open marker at the end ("**Segunda-feira", a code block with
// no closing fence) shows up raw until the close arrives. This helper closes
// only what is open at the end of the partial text; the finished message is
// rendered without it. Ported from Skedly's streaming-markdown helper.

// CommonMark: up to 3 leading spaces, 3+ backticks or tildes. The opening
// fence may carry an info string (a backtick fence's may not contain a
// backtick); the closing fence is the same character, at least as long as
// the opening one, with only whitespace after it.
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
// Indented code line (4 spaces or a tab).
const INDENTED_CODE = /^( {4}|\t)/m;
// Last whitespace-free token that looks like a link: URL or e-mail. A marker
// open inside it is not emphasis in progress; touching it would break the link.
const URL_TOKEN = /^(https?:\/\/|www\.)/i;
const EMAIL_TOKEN = /^[^\s@]+@[^\s@]+\.[^\s@]+/;

type Marker = "**" | "*";

function isSpace(char: string | undefined): boolean {
  return char === undefined || /\s/.test(char);
}

/**
 * Closes the inline markup open in the last paragraph (outside code):
 * bold `**`, italic `*` and inline code `` ` ``. `_` is never touched (URLs,
 * e-mails and `snake_case` are common; `_` emphasis is rare). Markers inside
 * code stay untouched. A marker open with nothing after it is removed
 * (closing it would show the asterisks again). When in doubt (indented code,
 * marker inside a link), the block comes back unchanged.
 */
function closeInline(block: string): string {
  if (INDENTED_CODE.test(block)) return block;
  const open: { at: number; marker: Marker }[] = [];
  let codeTicks = 0;
  let codeAt = -1;
  let index = 0;
  while (index < block.length) {
    const char = block[index];
    if (char === "`") {
      let run = 1;
      while (block[index + run] === "`") run += 1;
      if (codeTicks === 0) {
        codeTicks = run;
        codeAt = index;
      } else if (run === codeTicks) {
        codeTicks = 0;
        codeAt = -1;
      }
      index += run;
      continue;
    }
    if (codeTicks > 0) {
      index += 1;
      continue;
    }
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (char === "*") {
      const marker: Marker = block[index + 1] === "*" ? "**" : "*";
      const before = block[index - 1];
      const after = block[index + marker.length];
      const lineStart = index === 0 || before === "\n";
      const bullet = marker === "*" && lineStart && after === " ";
      // Surrounded by spaces it is not emphasis ("5 * 3"); at the end of the
      // text it is the marker that just arrived.
      const spaced = isSpace(before) && isSpace(after) && after !== undefined;
      if (!bullet && !spaced) {
        const found = open.findIndex((entry) => entry.marker === marker);
        if (found >= 0) open.splice(found, 1);
        else open.push({ at: index, marker });
      }
      index += marker.length;
      continue;
    }
    index += 1;
  }
  // Marker open inside the last token when it looks like a URL or e-mail: keep.
  const tokenStart =
    Math.max(
      block.lastIndexOf(" "),
      block.lastIndexOf("\n"),
      block.lastIndexOf("\t"),
    ) + 1;
  const token = block.slice(tokenStart);
  const openAt = codeTicks > 0 ? codeAt : (open.at(-1)?.at ?? -1);
  if (
    openAt >= tokenStart &&
    (URL_TOKEN.test(token) || EMAIL_TOKEN.test(token))
  ) {
    return block;
  }
  let result = block;
  if (codeTicks > 0) {
    if (result.slice(codeAt + codeTicks).trim().length === 0) {
      return result.slice(0, codeAt).trimEnd();
    }
    return `${result}${"`".repeat(codeTicks)}`;
  }
  if (open.length === 0) return result;
  result = result.trimEnd();
  const closers: string[] = [];
  for (let at = open.length - 1; at >= 0; at -= 1) {
    const entry = open[at] as { at: number; marker: Marker };
    const content = result.slice(entry.at + entry.marker.length);
    if (content.trim().length === 0) {
      // Opened and nothing came yet: the marker goes away instead of showing raw.
      result = result.slice(0, entry.at).trimEnd();
      continue;
    }
    closers.push(entry.marker);
  }
  return `${result}${closers.join("")}`;
}

/**
 * Partial text ready for markdown: an open code block gains its closing fence
 * (its content is not touched); outside code, the inline markup open in the
 * last paragraph is closed. Balanced text comes back identical. For the
 * streaming message only.
 */
export function closeStreamingMarkdown(text: string): string {
  const lines = text.split("\n");
  let fence: string | null = null;
  let lastOutsideStart = 0;
  for (let at = 0; at < lines.length; at += 1) {
    const line = lines[at] ?? "";
    if (fence === null) {
      const open = FENCE_OPEN.exec(line);
      if (!open) continue;
      const mark = open[1] as string;
      if (mark[0] === "`" && (open[2] ?? "").includes("`")) continue;
      fence = mark;
      continue;
    }
    const close = FENCE_CLOSE.exec(line);
    const mark = close?.[1];
    if (mark && mark[0] === fence[0] && mark.length >= fence.length) {
      fence = null;
      lastOutsideStart = at + 1;
    }
  }
  if (fence !== null) {
    return `${text}${text.endsWith("\n") ? "" : "\n"}${fence}`;
  }
  // Outside code: only the last paragraph can carry markup opened by the
  // stream (emphasis does not cross paragraphs).
  const outside = lines.slice(lastOutsideStart).join("\n");
  const prefixLength = text.length - outside.length;
  const paragraphAt = outside.lastIndexOf("\n\n");
  const tailStart = prefixLength + (paragraphAt >= 0 ? paragraphAt + 2 : 0);
  const tail = text.slice(tailStart);
  const closed = closeInline(tail);
  return closed === tail ? text : `${text.slice(0, tailStart)}${closed}`;
}
