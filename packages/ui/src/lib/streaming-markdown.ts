// Partial markdown of the assistant reply while streaming: while the text is
// arriving, an open marker at the end ("**Segunda-feira", a code block with
// no closing fence) shows up raw until the close arrives. This helper closes
// only what is open at the end of the partial text; the finished message is
// rendered without it. Ported from Skedly's streaming-markdown helper.

// CommonMark: up to 3 leading spaces, 3+ backticks or tildes. The opening
// fence may carry an info string (a backtick fence's may not contain a
// backtick); the closing fence is the same character, at least as long as
// the opening one, with only whitespace after it.
// A fence line may sit inside containers: blockquote prefixes (`> `, possibly
// nested or inside a list item) and/or the indentation aligning it under a
// list item's content. Group 1 is the blockquote prefix, group 2 the leading
// indentation; the exact prefix of the opening line is reused to close it.
const FENCE_LINE = /^((?: {0,3}>[ \t]?)*)([ \t]*)(`{3,}|~{3,})(.*)$/;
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

// True when the marker at `at` lies inside a whitespace-delimited token that
// (ignoring the marker itself and leading punctuation such as `(`) already
// looks like a URL or e-mail — wherever that token sits in the text, not
// only at the end. A marker at the very start of the token is an opener in
// front of the link, not inside it, so it stays emphasis.
function isInsideLinkToken(block: string, at: number, length: number): boolean {
  let start = at;
  while (start > 0 && !/\s/.test(block[start - 1] ?? "")) start -= 1;
  let end = at + length;
  while (end < block.length && !/\s/.test(block[end] ?? "")) end += 1;
  const token = block.slice(start, end);
  const before = token.slice(0, at - start).replace(/^[^A-Za-z0-9]+/, "");
  if (before.length === 0) return false;
  const candidate = before + token.slice(at - start + length);
  return URL_TOKEN.test(candidate) || EMAIL_TOKEN.test(candidate);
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
      if (!bullet && !spaced && !isInsideLinkToken(block, index, marker.length)) {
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
      // Inline code opened and nothing came yet: the ticks go away, then any
      // emphasis opened before them is closed below.
      result = result.slice(0, codeAt).trimEnd();
    } else {
      // Close the code span first, then the emphasis still open around it
      // (closers below, innermost last) — never leave the emphasis raw.
      result = `${result}${"`".repeat(codeTicks)}`;
    }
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
  let fencePrefix = "";
  let fenceQuote = "";
  let lastOutsideStart = 0;
  // A deeply indented fence (>= 4) is a fence only inside a container (list
  // item / blockquote seen earlier); at the top level it is indented code.
  let sawContainer = false;
  for (let at = 0; at < lines.length; at += 1) {
    // Detect on the line without its CR (CRLF input); indices and the
    // returned text always come from the original string.
    const rawLine = lines[at] ?? "";
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const parsed = FENCE_LINE.exec(line);
    if (fence === null) {
      const isListLine = /^\s*(?:[-*+]\s|\d+[.)]\s)/.test(line);
      if (!parsed) {
        if (isListLine || /^(?: {0,3}>)/.test(line)) sawContainer = true;
        continue;
      }
      const quote = parsed[1] as string;
      const indent = (parsed[2] as string).replace(/\t/g, "    ");
      const mark = parsed[3] as string;
      if (mark[0] === "`" && (parsed[4] ?? "").includes("`")) continue;
      if (indent.length >= 4 && (quote !== "" || !sawContainer)) continue;
      if (isListLine || quote !== "") sawContainer = true;
      fence = mark;
      fencePrefix = `${quote}${parsed[2] as string}`;
      fenceQuote = quote.replace(/[ \t]/g, "");
      continue;
    }
    if (!parsed) continue;
    const mark = parsed[3] as string;
    const rest = parsed[4] ?? "";
    const quote = (parsed[1] as string).replace(/[ \t]/g, "");
    if (
      quote === fenceQuote &&
      /^[ \t]*$/.test(rest) &&
      mark[0] === fence[0] &&
      mark.length >= fence.length
    ) {
      fence = null;
      fencePrefix = "";
      fenceQuote = "";
      lastOutsideStart = at + 1;
    }
  }
  if (fence !== null) {
    return `${text}${text.endsWith("\n") ? "" : "\n"}${fencePrefix}${fence}`;
  }
  // Outside code: only the last paragraph can carry markup opened by the
  // stream (emphasis does not cross paragraphs). A blank line may be LF or
  // CRLF (with optional spaces), anywhere in the outside text.
  const outside = lines.slice(lastOutsideStart).join("\n");
  const prefixLength = text.length - outside.length;
  let tailStart = prefixLength;
  for (const breakLine of outside.matchAll(/(?:\r?\n)(?:[ \t]*\r?\n)/g)) {
    tailStart = prefixLength + breakLine.index + breakLine[0].length;
  }
  const tail = text.slice(tailStart);
  const closed = closeInline(tail);
  return closed === tail ? text : `${text.slice(0, tailStart)}${closed}`;
}
