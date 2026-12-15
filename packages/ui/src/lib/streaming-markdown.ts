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
// Same fence as the first content of a list item (`- ```ts`, `1. ```ts`,
// also inside a blockquote): groups are quote prefix, indentation before
// the marker, the marker, the whitespace after it, the fence, the rest.
// The closing fence is indented to the item's content column, not the dash.
const LIST_FENCE_LINE =
  /^((?: {0,3}>[ \t]?)*)([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+)(`{3,}|~{3,})(.*)$/;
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

// One pass over the block recording every whitespace-delimited token that
// looks like a URL or e-mail once its markers are removed. Boundaries are
// computed once per block (not rescanned per marker — a single long token
// dense in `*` made that quadratic). `effectiveStart` is where the link
// proper begins: after leading punctuation (`(`, the `**` of an opener in
// front of the link) and, for a markdown link destination, after `](`.
// A marker at or before that point is an opener in front of the link, not
// inside it, so it stays emphasis.
interface LinkToken {
  end: number;
  effectiveStart: number;
  isLink: boolean;
}

function computeLinkTokens(block: string): LinkToken[] {
  const tokens: LinkToken[] = [];
  let index = 0;
  while (index < block.length) {
    if (/\s/.test(block[index] ?? "")) {
      index += 1;
      continue;
    }
    const start = index;
    while (index < block.length && !/\s/.test(block[index] ?? "")) index += 1;
    const raw = block.slice(start, index);
    let effectiveStart =
      start + (raw.match(/^[^A-Za-z0-9]+/)?.[0].length ?? 0);
    const dest = raw.lastIndexOf("](");
    if (dest >= 0) effectiveStart = Math.max(effectiveStart, start + dest + 2);
    const cleaned = block.slice(effectiveStart, index).replace(/\*/g, "");
    tokens.push({
      end: index,
      effectiveStart,
      isLink: URL_TOKEN.test(cleaned) || EMAIL_TOKEN.test(cleaned),
    });
  }
  return tokens;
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
  const linkTokens = computeLinkTokens(block);
  let linkTokenAt = 0;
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
        while (
          linkTokenAt < linkTokens.length &&
          index >= (linkTokens[linkTokenAt]?.end ?? 0)
        ) {
          linkTokenAt += 1;
        }
        const token = linkTokens[linkTokenAt];
        // A marker that opens in front of the link sits at/before the link
        // proper (`effectiveStart` points past its own asterisks, which are
        // leading punctuation), so only positions past it are inside.
        const insideLink =
          token !== undefined &&
          token.isLink &&
          index > token.effectiveStart;
        const found = open.findIndex((entry) => entry.marker === marker);
        // A closing marker that matches an opener already on the stack pops
        // it even inside a link token (`**https://…**` glued to the URL);
        // the guard only suppresses pushing a fresh marker (`a*b` in a URL).
        if (found >= 0) open.splice(found, 1);
        else if (!insideLink) open.push({ at: index, marker });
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
  // Only an emphasis opener is kept back by a link-looking last token; an
  // open code span always closes (its content may merely look e-mail-like
  // once the opening backtick is counted as part of the token).
  if (
    codeTicks === 0 &&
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
  // A deeply indented fence (>= 4) is a fence only inside a container;
  // at the top level it is indented code. Only a list container can
  // justify it without a quote prefix (the indentation aligns under the
  // item); a quote fence carries its `>` on the line itself. The state
  // follows the last non-blank line: a list/blockquote line opens it, an
  // indented continuation keeps it, any other top-level line closes it,
  // and a blank line leaves it (a container can resume after a blank).
  // It is not a flag that stays on for the whole message.
  let containerKind: "list" | "quote" | null = null;
  for (let at = 0; at < lines.length; at += 1) {
    // Detect on the line without its CR (CRLF input); indices and the
    // returned text always come from the original string.
    const rawLine = lines[at] ?? "";
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const parsed = FENCE_LINE.exec(line);
    if (fence === null) {
      const isListLine = /^\s*(?:[-*+]\s|\d+[.)]\s)/.test(line);
      const isQuoteLine = /^(?: {0,3}>)/.test(line);
      const listParsed = parsed ? null : LIST_FENCE_LINE.exec(line);
      if (!parsed && !listParsed) {
        if (/^[ \t]*$/.test(line)) {
          // Blank line: keep the state.
        } else if (isListLine) {
          containerKind = "list";
        } else if (isQuoteLine) {
          containerKind = "quote";
        } else if (containerKind !== null && /^[ \t]/.test(line)) {
          // Indented continuation of the open container.
        } else {
          containerKind = null;
        }
        continue;
      }
      if (listParsed) {
        const quote = listParsed[1] as string;
        const indentRaw = listParsed[2] as string;
        const indent = indentRaw.replace(/\t/g, "    ");
        const marker = listParsed[3] as string;
        const mark = listParsed[5] as string;
        if (mark[0] === "`" && (listParsed[6] ?? "").includes("`")) {
          containerKind = quote !== "" ? "quote" : "list";
          continue;
        }
        if (indent.length >= 4 && (quote !== "" || containerKind !== "list")) {
          if (quote !== "") containerKind = "quote";
          continue;
        }
        containerKind = quote !== "" ? "quote" : "list";
        fence = mark;
        const afterMarker = (listParsed[4] as string).replace(/\t/g, "    ");
        fencePrefix = `${quote}${indentRaw}${" ".repeat(marker.length + afterMarker.length)}`;
        fenceQuote = quote.replace(/[ \t]/g, "");
        continue;
      }
      const fenceLine = parsed as RegExpExecArray;
      const quote = fenceLine[1] as string;
      const indent = (fenceLine[2] as string).replace(/\t/g, "    ");
      const mark = fenceLine[3] as string;
      if (mark[0] === "`" && (fenceLine[4] ?? "").includes("`")) continue;
      if (indent.length >= 4 && (quote !== "" || containerKind !== "list")) {
        if (quote !== "") containerKind = "quote";
        continue;
      }
      if (quote !== "") containerKind = "quote";
      else if (isListLine) containerKind = "list";
      fence = mark;
      fencePrefix = `${quote}${fenceLine[2] as string}`;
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
