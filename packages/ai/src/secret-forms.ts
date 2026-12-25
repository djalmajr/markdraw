// The forms of a password or key in a text (MRK-289): the ones with a mark of
// their own, the password of an address, and a value with a name before it.
//
// `apps/desktop/src-tauri/src/mcp_server/scrub/forms.rs` is this file in Rust, function
// by function: a change goes in both, with a case in `secret-forms.vectors.json`,
// which both sides read. So the expressions here have only what the two engines
// have: no look-around and no back reference.

export interface Span {
  start: number;
  end: number;
}

/** What can be before a key: the start of a word, the `_` of a name that is glued
 *  to it (`OPENAI_sk-…`), or a written escape (`\nsk-…`, as in JSON). */
const BEFORE = String.raw`(?:\b|_|\\[nrtbfv]|\\u[0-9a-fA-F]{4})`;

/** Keys with a mark of their own. The page of each service is in the report of
 *  MRK-289. The size is a lower limit, below the real one. */
export const MARKS: readonly string[] = [
  // OpenAI, Anthropic, OpenRouter.
  String.raw`sk-[A-Za-z0-9_-]{16,}\b`,
  // GitHub. The one of an app is now `ghs_<app>_<JWT>`: see the JWT.
  String.raw`gh[pousr]_[A-Za-z0-9]{20,}`,
  String.raw`github_pat_[A-Za-z0-9_]{20,}`,
  // GitLab: each kind of token of its table. A new one has parts with dots.
  String.raw`gl(?:pat|oas|dt|rtr?|cbt|jsrt|ptt|ft|imt|agent|wt|soat|ffct|hcat)-[A-Za-z0-9_-]{16,}(?:\.[A-Za-z0-9_-]+)*\b`,
  // Stripe: secret, restricted, of an organization, and of a webhook.
  String.raw`[sr]k_(?:org_)?(?:live|test)_[A-Za-z0-9]{10,}`,
  String.raw`whsec_[A-Za-z0-9+/]{16,}={0,2}`,
  String.raw`npm_[A-Za-z0-9]{30,}`,
  // Slack: also of an app, of a workflow, and one that is renewed.
  String.raw`x(?:ox[abeprs]|app|wfp)-[A-Za-z0-9-]{10,}\b`,
  // Google: an API key, and the secret of a client.
  String.raw`AIza[A-Za-z0-9_-]{30,}\b`,
  String.raw`GOCSPX-[A-Za-z0-9_-]{20,}\b`,
  // AWS: a lasting id, and one for a time.
  String.raw`A[KS]IA[0-9A-Z]{16}\b`,
  String.raw`hf_(?:oauth_)?[A-Za-z0-9]{30,}`,
  String.raw`SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b`,
  String.raw`pypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{16,}\b`,
  String.raw`do[opr]_v1_[a-f0-9]{64}`,
  String.raw`shp(?:at|ca|pa|ss)_[a-fA-F0-9]{32,}`,
  String.raw`lin_api_[A-Za-z0-9]{30,}`,
  String.raw`ntn_[A-Za-z0-9]{40,}`,
  // A JWT: `eyJ` is `{"` in base64. The limit of the first part keeps it linear.
  String.raw`(?:ghs_[0-9]+_)?eyJ[A-Za-z0-9_-]{8,512}(?:\.[A-Za-z0-9_-]*){1,3}\.[A-Za-z0-9_-]{8,}\b`,
];

const MARKED = MARKS.map((mark) => new RegExp(`${BEFORE}(${mark})`, "g"));
const MARKED_ALONE = new RegExp(`^(?:${MARKS.join("|")})$`);

/** The whole of it is one key with a mark. */
export const isMarked = (value: string): boolean => MARKED_ALONE.test(value);

/** A text that is no secret itself, but stands for one that was taken out. */
const MARKER = /\[secret(?:-(?:[a-z0-9]{6,8}-)?[0-9]+)?\]/g;

/** The keys with one of the {@link MARKS}. */
export function* markedIn(text: string, mark: number): Generator<Span> {
  for (const match of text.matchAll(MARKED[mark]!)) {
    const end = match.index + match[0].length;
    yield { start: end - match[1]!.length, end };
  }
}

/** `scheme://user:password@`. An address ends the password at `/`, `?` and `#`. */
const ADDRESS_PASSWORD = /:\/\/[^\s:@/?#"'`<>\\]{0,256}:([^\s/?#"'`<>\\]{1,256})@/g;

/** An example writes the word itself: `https://user:pass@host`. */
const PASSWORD_WORD = /^(?:pass|password|passwd|pwd|pw|senha|contrase(?:n|ñ)a)$/i;

/** The password of each address, and nothing else of it. */
export function* addressPasswordsIn(text: string): Generator<Span> {
  for (const match of text.matchAll(ADDRESS_PASSWORD)) {
    const end = match.index + match[0].length - 1;
    if (!isStandIn(match[1]!) && !PASSWORD_WORD.test(match[1]!) && !isOnlyMarkers(match[1]!)) yield { start: end - match[1]!.length, end };
  }
}

function isOnlyMarkers(value: string): boolean {
  const rest = value.replace(MARKER, "");
  return rest !== value && !/[A-Za-z0-9]/.test(rest);
}

/** A place for a secret, and not one: a template, a mask, or words that say so. */
const STAND_INS = [
  /\$\{|\{\{|\$\(|<%|#\{|%\(/,
  /^<.*>$|^\{[^{}]*\}$|^\[[^\]]*\]$|^%[A-Za-z0-9_]+%$|^\$(?:[A-Z_][A-Z0-9_]*|[A-Za-z_]+)$/,
  /\*\*\*|••|^(?:\.\.\.|…)|(?:\.\.\.|…)$|^[xX*•.#?_-]+$/,
  /^(?:process\.env|import\.meta\.env|os\.environ|Deno\.env|Bun\.env)\b/,
  /^[A-Z]+(?:_[A-Z]+)+$/,
  /^(?:your|insert|enter|replace|paste|put)[_-][A-Za-z_-]+$|^your(?:api|access|secret|password|token|key)[a-z]*$/i,
  /^change[_-]?(?:me|this|it)$|^(?:placeholder|redacted|undefined)$/i,
];
export const isStandIn = (value: string): boolean => STAND_INS.some((form) => form.test(value));

/** Code after a name: a call, an item of a list, a type with a part (`f(`, `a.b[`, `Vec<`). */
const CODE_START = /^[&*!]*[A-Za-z_$][A-Za-z0-9_$]*(?:(?:\.|\?\.|::|->)[A-Za-z0-9_$]+)*[!?]?\.?[([<{]/;
/** What goes on after a value in a program with no spaces: `n,this.line=1`. */
const CODE_AFTER = /[,;)}\]].*[=:(]|===|=>|&&|\|\|/;
const TYPE_NAME = /^[A-Z][a-z]+(?:[A-Z][a-z]+)+$/;
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$.]*$/;

/** Not a password, though it has a digit or a sign: a path or an address, a
 *  version, a date, a color, an email. */
const ORDINARY = [
  /:\/\//,
  /^(?:\.{1,2}|~)?(?:\/[a-z0-9_.@-]+)+\/?$/,
  /^[A-Za-z0-9_.@-]+(?:\/[A-Za-z0-9_.@-]+)*\.[a-z][a-z0-9]{1,4}$/,
  /^[\^~<>=v]*[0-9]+(?:\.[0-9x]+)+(?:[-+][A-Za-z0-9.-]+)?$/,
  /^[0-9]{4}-[0-9]{2}-[0-9]{2}(?:[T_][0-9:.]+(?:Z|[+-][0-9:]+)?)?$/,
  /^#[0-9a-fA-F]{3,8}$/,
  /^[A-Za-z0-9._+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/,
];
const isOrdinary = (value: string): boolean => ORDINARY.some((form) => form.test(value));

/** Signs that no name and no path has. */
const SIGN = /[!@#$%^&*+=~?|]/;
/** The first names, which also have a narrow form of before: 12 characters or more,
 *  taken out with the name. */
const FIRST_NAMES = String.raw`api[_-]?key|secret|token|password`;
const NAMES = String.raw`${FIRST_NAMES}|secret[_-]?access[_-]?key|private[_-]?key|passwd|pwd`;
const IS_FIRST_NAME = new RegExp(`^(?:${FIRST_NAMES})$`, "i");
/** `pwd` is also the folder of now. */
const FOLDER = /^(?:[/~.]|[A-Za-z]:[\\/])/;
const ENDS_AS_NAME = new RegExp(`(?:${NAMES}|key)$`, "i");
const TODAY = /^[A-Za-z0-9._~+/-]*/;
const TODAY_LENGTH = 12;
const LENGTH = 8;
/** A value with no quotes that is longer is only looked at as before. */
const LONGEST = 256;

const lengthOf = (text: string): number => [...text].length;
const plainName = (name: string): string => name.replace(/[^A-Za-z0-9]/g, "").toLowerCase();

/** Whether a value that has a name before it is a password, and not a word. */
function isPassword(value: string, name: string, quoted: boolean): boolean {
  if (isStandIn(value) || isOrdinary(value) || lengthOf(value) < LENGTH) return false;
  if (/pwd$/i.test(name) && FOLDER.test(value)) return false;
  const letter = /[A-Za-z]/.test(value);
  const digit = /[0-9]/.test(value);
  if (letter && digit) return true;
  // A token or a key is never made of words. A password can be.
  const words = /(?:secret|password|passwd|pwd)$/i.test(name) && plainName(value) !== plainName(name);
  if (!quoted) {
    // `PASSWORD=swordfish`, as in a file of variables. In code it is a word.
    if (/^[a-z]+$/.test(value)) return words && /^[A-Z0-9_]+$/.test(name);
    return /[A-Za-z][!@#$%^&*][A-Za-z]/.test(value) && !/[()[\]{}|<>=]/.test(value);
  }
  if (digit) return true;
  if (!letter || /[^\x20-\x7e]/.test(value)) return false;
  if (SIGN.test(value)) return true;
  if (!words || (ENDS_AS_NAME.test(value) && (lengthOf(value) < TODAY_LENGTH || !/^[a-z]+$/.test(value)))) return false;
  // Words: `correct-horse-battery`. With dots it is a name in code, and with a
  // capital only at its start a label (`Contraseña`, `Password`).
  return /^[a-z]+(?:[_-][a-z]+)*$/.test(value) || (lengthOf(value) >= TODAY_LENGTH && /^[A-Za-z]+$/.test(value) && /.[A-Z]/.test(value));
}

/** Words joined as in code, with a number: `Uint8Array`, `Summer2026`. */
const JOINED_WORDS = /^(?:[A-Z]?[a-z]{2,}|[A-Z]+|[0-9]+)+$/;

/** Whether a value is taken out also with no name before it: not when it can be a
 *  word, a name or a path of another text. One part of it has 8 letters and digits
 *  or more, or it has a sign; a short one has more kinds of characters. */
export function isDistinctive(value: string): boolean {
  if (isMarked(value)) return true;
  const length = lengthOf(value);
  if (length < LENGTH || isStandIn(value) || isOrdinary(value)) return false;
  if (!/[A-Za-z]/.test(value)) return false;
  const digit = /[0-9]/.test(value);
  const cases = /[a-z]/.test(value) && /[A-Z]/.test(value);
  // A path can have any of these signs.
  if (/[!@#$%^&?]/.test(value) && !/[/\\]/.test(value)) return digit || (cases && /[A-Za-z][!@#$%^&?][A-Za-z]/.test(value));
  if (length < TODAY_LENGTH && !(digit && cases && !JOINED_WORDS.test(value))) return false;
  return value.split(/[^A-Za-z0-9]+/).some((part) => part.length >= LENGTH && /[0-9]/.test(part) && /[A-Za-z]/.test(part));
}

/** Shorter than this, a value alone has to be a whole word. */
export const GLUED_LENGTH = 12;

/** A name, its closing quote (with its bars, in JSON inside JSON), and what is
 *  between it and the value. */
const NAMED = new RegExp(String.raw`(${NAMES})(\\*["'])?(\s*)(=>|:=|[:=])(\s*)`, "gi");
const isWord = (char: string): boolean => /^[A-Za-z0-9_]$/.test(char);

/** The name with what is glued before it (`DB_PASSWORD`, `config.accessToken`). */
function wholeName(text: string, at: number, end: number): { from: number; name: string } {
  let from = at;
  while (from > 0 && at - from < 64 && /[A-Za-z0-9_.-]/.test(text[from - 1]!)) from -= 1;
  // The letter of an escape is no part of it: `\npassword`.
  if (text[from - 1] === "\\") {
    const escape = /^(?:[nrtbfv]|u[0-9a-fA-F]{4})/.exec(text.slice(from, Math.min(at, from + 5)));
    if (escape) from += escape[0].length;
  }
  return { from, name: text.slice(from, end) };
}

/** Where a text in quotes ends. `bars` are the ones before its opening quote: in
 *  JSON inside JSON a quote has one, and an escaped quote has three. */
function readQuoted(text: string, at: number, quote: string, bars: number): { end: number; closed: boolean; space: boolean } {
  let run = 0;
  for (let i = at; i < text.length; i += 1) {
    const char = text[i]!;
    if (char === "\\") {
      run += 1;
      continue;
    }
    if (char === quote && run % (2 * (bars + 1)) === bars) return { end: i - bars, closed: true, space: false };
    // A written line break or tab is a space too.
    if (/\s/.test(char) || (run % 2 === 1 && /[nrt]/.test(char))) return { end: i - (/\s/.test(char) ? 0 : 1), closed: false, space: true };
    run = 0;
  }
  return { end: text.length, closed: false, space: false };
}

/** The values that have a name before them. */
export function* namedIn(text: string): Generator<Span> {
  NAMED.lastIndex = 0;
  let from = 0;
  for (;;) {
    NAMED.lastIndex = from;
    const match = NAMED.exec(text);
    if (!match) return;
    from = NAMED.lastIndex;
    const found = readNamed(text, match, from);
    if (!found) continue;
    yield found;
    from = Math.max(from, found.end);
  }
}

function readNamed(text: string, match: RegExpExecArray, at: number): Span | null {
  const [, word, closing, before, sign, after] = match as unknown as [string, string, string | undefined, string, string, string];
  const { from, name } = wholeName(text, match.index, match.index + word.length);
  const plain = closing === undefined && IS_FIRST_NAME.test(word) && (from === match.index || !isWord(text[match.index - 1]!));
  if (closing !== undefined && text.slice(from - closing.length, from) !== closing) return null;
  if (sign === "=>" && closing === undefined) return null;
  const sameLine = !/[\n\r\u2028\u2029]/.test(before + after);
  const alone = (start: number, end: number): Span => ({ start, end });
  // `password = "…"` was always one secret with its name, and stays so.
  const whole = (end: number): Span => ({
    start: match.index,
    end: /["']/.test(text[end] ?? "") ? end + 1 : end,
  });

  const opening = /^(\\*)(["'`])/.exec(text.slice(at, at + 16));
  if (opening) {
    const start = at + opening[0].length;
    const bars = opening[1]!.length;
    const { end, closed, space } = readQuoted(text, start, opening[2]!, bars);
    const value = text.slice(start, end);
    const today = plain && bars === 0 && opening[2] !== "`" && sign.length === 1;
    if (today && TODAY.exec(value)![0].length >= TODAY_LENGTH) {
      const known = TODAY.exec(value)![0];
      if (known === value && closed) return isStandIn(value) ? null : whole(end);
      // Words are a label. With a digit in the first one it was a secret before.
      if (space && known === value) return /[0-9]/.test(value) && !isStandIn(value) ? whole(end) : null;
    }
    if (space || !sameLine) return null;
    if (isOnlyMarkers(value)) return null;
    if (hasMarker(value)) return isAroundMarker(value) ? alone(start, end) : null;
    return end > start && isPassword(value, name, closed) ? alone(start, end) : null;
  }
  if (sign.length > 1) return null;

  if (/[=>:]/.test(text[at] ?? "")) return null;
  // In an address, `&` starts the next one (`&amp;` in HTML). In the text of a
  // connection, `;` does: `Server=a;Password=…;Database=b`.
  const previous = text[from - 1];
  const inAddress = previous === "?" || previous === "&" || (previous === ";" && text.slice(Math.max(0, from - 5), from) === "&amp;");
  const inConnection = previous === ";" && !inAddress;
  const run = readAt(inAddress ? QUERY_AT : inConnection ? CONNECTION_AT : RUN_AT, text, at).replace(/(?:<(?:\/|br)|&[A-Za-z0-9_.-]+=).*$/, "");
  const long = run.length > LONGEST;
  if (!long && (isStandIn(run) || CODE_START.test(run))) return null;
  const today = readAt(TODAY_AT, text, at).length;
  let value = long ? "" : run;
  while (/[,;.:]$/.test(value) || (/[)\]}]$/.test(value) && !/[([{]/.test(value))) value = value.slice(0, -1);
  if (isStandIn(value)) return null;
  // `token: CancellationToken;` is a type.
  const next = /^\s{0,8}([;,)|=])/.exec(text.slice(at + value.length, at + value.length + 9))?.[1];
  if (TYPE_NAME.test(value) && next !== undefined) return null;
  if (plain && today >= TODAY_LENGTH && today >= value.length) return whole(at + today);
  if (sameLine && !isOnlyMarkers(value)) {
    if (hasMarker(value)) return isAroundMarker(value) ? alone(at, at + value.length) : null;
    const code = CODE_AFTER.test(value) || (next === ";" || next === ")") && IDENTIFIER.test(value)
      // Code has no capital at the start of such a name, and a connection does.
      && !(inConnection && /^[A-Z]/.test(name));
    if (!code && isPassword(value, name, false)) return alone(at, at + value.length);
  }
  return plain && today >= TODAY_LENGTH ? whole(at + today) : null;
}

/** The rest of a value that had a key in it. A marker after another name is the
 *  value of that one: taken here too, a chain of names would go one by one. */
const isAroundMarker = (value: string): boolean => !/:\/\/|[:=]\\*["']?\[secret|[,;)}\]].*[=:(]/.test(value);
const hasMarker = (value: string): boolean => value.replace(MARKER, "") !== value;

const TODAY_AT = /[A-Za-z0-9._~+/-]*/y;
const RUN_AT = /[^\s"'`\\]{0,257}/y;
const QUERY_AT = /[^\s"'`\\&#]{0,257}/y;
const CONNECTION_AT = /[^\s"'`\\;]{0,257}/y;
function readAt(pattern: RegExp, text: string, at: number): string {
  pattern.lastIndex = at;
  return pattern.exec(text)![0];
}
