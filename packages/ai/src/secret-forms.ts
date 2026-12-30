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
/** What is before the `(` of a call or of a test. */
const BEFORE_CODE = /(?:[A-Za-z0-9_$\])]|\b(?:if|elif|while|for|switch|catch|return|await)[ \t]{1,8})$/;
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
const NAMES = String.raw`${FIRST_NAMES}|secret[_-]?access[_-]?key|secret[_-]?key(?:[_-]?base)?|private[_-]?key|passwd|pwd`;
/** The keys of a cloud: names of a secret in the text of a connection only. */
const CLOUD_NAMES = "accountkey|sharedaccesskey";
const IS_CLOUD_NAME = new RegExp(`(?:${CLOUD_NAMES})$`, "i");
const IS_PASSWORD_NAME = /(?:password|passwd|pwd)$/i;
/** The other names of a connection, from the pages of SQL Server (SqlClient, ODBC,
 *  JDBC), PostgreSQL, MySQL and Azure. */
const CONNECTION_NAME = new RegExp(
  String.raw`(?:^|[^A-Za-z0-9_.$-])((?:server|host|database|user) ?name|server|host|database|initial catalog|data ?source|network address|addr(?:ess)?|user(?: ?id)?|uid|port|dsn|driver|provider|accountname|defaultendpointsprotocol|(?:blob)?endpoint|endpointsuffix|sharedaccesskeyname|entitypath)[ \t]{0,8}=`,
  "gi",
);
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
    if (/[()[\]{}|<>=]/.test(value)) return false;
    return /[A-Za-z][!@#$%^&*][A-Za-z]/.test(value) || (letter && IS_PASSWORD_NAME.test(name) && hasSignAtEdge(value));
  }
  if (digit) return true;
  if (!letter || /[^\x20-\x7e]/.test(value)) return false;
  if (SIGN.test(value)) return true;
  if (!words || (ENDS_AS_NAME.test(value) && (lengthOf(value) < TODAY_LENGTH || !/^[a-z]+$/.test(value)))) return false;
  // Words: `correct-horse-battery`. With dots it is a name in code, and with a
  // capital only at its start a label (`Contraseña`, `Password`).
  return /^[a-z]+(?:[_-][a-z]+)*$/.test(value) || (lengthOf(value) >= TODAY_LENGTH && /^[A-Za-z]+$/.test(value) && /.[A-Z]/.test(value));
}

/** `Swordfish!`, `#swordfish`. Not a `*` at the end, which is bold in Markdown, nor a
 *  variable, a tag or an anchor of YAML (`$name`, `!name`, `&name`), nor a name in
 *  code that is not null (`form.password!`, `userName!`). */
function hasSignAtEdge(value: string): boolean {
  if (/^[!$&]+[A-Za-z_][A-Za-z0-9_.:?-]*$/.test(value)) return false;
  if (/^[!@#$%^&]+[A-Za-z0-9]/.test(value)) return true;
  const word = value.replace(/[!@#$%^&]+$/, "");
  return word !== value && !/[a-z][A-Z]|\./.test(word) && !ENDS_AS_NAME.test(word);
}

/** The value of a password in the text of a connection. Its place says what it is:
 *  only a place to fill, a call, and the name again are no password. */
function isConnectionPassword(value: string): boolean {
  if (isStandIn(value) || lengthOf(value) < LENGTH || !/[A-Za-z0-9]/.test(value)) return false;
  return !(/^[A-Za-z_]+$/.test(value) && ENDS_AS_NAME.test(value)) && !(CODE_START.test(value) && value.endsWith(")"));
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
 *  between it and the value. In Markdown the name can be bold or code, and the value
 *  the next cell of a table. */
const NAMED = new RegExp(String.raw`(${NAMES}|${CLOUD_NAMES})(\\*["']|${"`"}|\*{1,3}|_{1,3}|~~|==)?(\s*)(=>|[:=|])((?:\*{1,3}|_{1,3}|~~|==)\s)?(\s*)`, "gi");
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

/** Whether bold or italic with `_` starts before the name at `at`, in the same words.
 *  The words can have a letter with an accent, a slash or a comma in them. A run
 *  of `_` opens only with no letter, digit or `_` before it and no space after
 *  it; it closes only when one is open, so a closing mark never counts as an
 *  opening one (`foo_ password_:`). The limit of 64 counts characters. */
function opensWith(text: string, at: number, underscores: string): boolean {
  let from = at;
  let seen = 0;
  while (from > 0 && seen < 64 && /[\p{L}\p{N} ._\-/,]/u.test(text[from - 1]!)) {
    from -= 1;
    seen += 1;
  }
  const slice = text.slice(from, at);
  const word = (char: string | undefined): boolean => char !== undefined && /[\p{L}\p{N}_]/u.test(char);
  let open = false;
  for (let i = 0; i < slice.length;) {
    if (slice[i] !== "_") {
      i += 1;
      continue;
    }
    let end = i;
    while (end < slice.length && slice[end] === "_") end += 1;
    // Inside a word it is no mark: the name can be the end of one (`_DB_PASSWORD_:`).
    const isInWord = word(slice[i - 1]) && (end >= slice.length || word(slice[end]));
    if (end - i === underscores.length && !isInWord) {
      if (!open && !word(slice[i - 1]) && (end >= slice.length || slice[end] !== " ")) open = true;
      else if (open) open = false;
    }
    i = end;
  }
  return open;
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

/** Where the names of a connection are in the line of a value. Each line is read
 *  once, however many values it has. */
class ConnectionLine {
  #end = -1;
  #first = Infinity;
  /** The last one that has a `;` before it. */
  #last = -1;

  constructor(readonly text: string) {}

  /** Whether the name at `from`, with its value at `at`, is in the text of a
   *  connection: another name is before it or after it, with a `;` between. */
  has(from: number, at: number): boolean {
    if (at > this.#end) this.#read(from);
    return (this.#first < from && this.#isAfterSemicolon(from)) || this.#last > at;
  }

  #isAfterSemicolon(at: number): boolean {
    return /;[ \t]{0,8}$/.test(this.text.slice(Math.max(0, at - 9), at));
  }

  #read(from: number): void {
    const start = this.text.lastIndexOf("\n", from - 1) + 1;
    const end = this.text.indexOf("\n", from);
    this.#end = end < 0 ? this.text.length : end;
    this.#first = Infinity;
    this.#last = -1;
    for (const match of this.text.slice(start, this.#end).matchAll(CONNECTION_NAME)) {
      const at = start + match.index + match[0].indexOf(match[1]!);
      // `==` and `=>` are code.
      if (/[=>]/.test(this.text[start + match.index + match[0].length] ?? "")) continue;
      this.#first = Math.min(this.#first, at);
      if (this.#isAfterSemicolon(at)) this.#last = at;
    }
  }
}

/** The values that have a name before them. */
export function* namedIn(text: string): Generator<Span> {
  const line = new ConnectionLine(text);
  NAMED.lastIndex = 0;
  let from = 0;
  for (;;) {
    NAMED.lastIndex = from;
    const match = NAMED.exec(text);
    if (!match) return;
    from = NAMED.lastIndex;
    const found = readNamed(text, match, from, line);
    if (!found) continue;
    yield found;
    from = Math.max(from, found.end);
  }
}

function readNamed(text: string, match: RegExpExecArray, at: number, line: ConnectionLine): Span | null {
  const [, word, closing, before, sign, bold, after] = match as unknown as [string, string, string | undefined, string, string, string | undefined, string];
  const { from, name } = wholeName(text, match.index, match.index + word.length);
  const plain = closing === undefined && bold === undefined && IS_FIRST_NAME.test(word) && (from === match.index || !isWord(text[match.index - 1]!));
  const markdown = closing !== undefined && /[*`_]/.test(closing);
  // `password_` is a name in code: this one needs the mark that opens it.
  const mark = closing ?? bold?.trim();
  if (mark?.startsWith("_") && !opensWith(text, match.index, mark)) return null;
  // `**Name of it: password**: x`: what opens a bold can be before other words.
  if (closing !== undefined && !/[*_]/.test(closing) && text.slice(from - closing.length, from) !== closing) return null;
  if (sign === "=>" && closing === undefined) return null;
  const sameLine = !/[\n\r\u2028\u2029]/.test(before + (bold ?? "") + after);
  const alone = (start: number, end: number): Span => ({ start, end });
  if ((markdown || bold !== undefined) && sign !== ":" && sign !== "|") return null;
  if (sign === "|") return sameLine && !IS_CLOUD_NAME.test(word) ? readCell(text, from, at, name) : null;
  // In an address, `&` starts the next one (`&amp;` in HTML). In the text of a
  // connection, `;` does: `Server=a;Password=…;Database=b`.
  const inAddress = /(?:[?&]|&amp;)$/.test(text.slice(Math.max(0, from - 5), from));
  const inConnection =
    sign === "=" && closing === undefined && sameLine && !inAddress && !name.includes(".") &&
    (IS_CLOUD_NAME.test(word) || IS_PASSWORD_NAME.test(word)) && line.has(from, at);
  if (IS_CLOUD_NAME.test(word) && !inConnection) return null;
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

  // `Password: ==hunter2x9==` is a value between marks, not a comparison:
  // only a pair of `=` followed by a value counts. `==Password:==` is a
  // mark after the sign, and the bold group takes it.
  if (/[=>:]/.test(text[at] ?? "") && !/^==[^\s]/.test(text.slice(at, at + 3))) return null;
  if (inConnection) {
    // ODBC has a value with signs in braces.
    const start = text[at] === "{" ? at + 1 : at;
    const value = readAt(start > at ? BRACES_AT : CONNECTION_AT, text, start).replace(/<(?:\/|br).*$/, "");
    if (isOnlyMarkers(value)) return null;
    if (hasMarker(value)) return isAroundMarker(value) ? alone(start, start + value.length) : null;
    const today = readAt(TODAY_AT, text, at).length;
    if (isConnectionPassword(value)) return plain && today >= TODAY_LENGTH && today >= value.length ? whole(at + today) : alone(start, start + value.length);
  }
  const run = readAt(inAddress ? QUERY_AT : inConnection ? CONNECTION_AT : RUN_AT, text, at).replace(/(?:<(?:\/|br)|&[A-Za-z0-9_.-]+=).*$/, "");
  const long = run.length > LONGEST;
  if (!long && (isStandIn(run) || CODE_START.test(run))) return null;
  const today = readAt(TODAY_AT, text, at).length;
  let value = long ? "" : run;
  // A `>` ends a value only when a `<` before the name, in the same line, is
  // still open. A password that ends in `>` (`Zx81!Qw9>`) keeps its sign.
  if (value.endsWith(">") && /<[^>\n]*$/.test(text.slice(Math.max(0, text.lastIndexOf("\n", from - 1) + 1), from))) {
    value = value.slice(0, -1);
  }
  while (/[,;.:]$/.test(value) || (/[)\]}]$/.test(value) && !/[([{]/.test(value))) value = value.slice(0, -1);
  if (isStandIn(value)) return null;
  // `token: CancellationToken;` is a type.
  const next = /^\s{0,8}([;,)|=])/.exec(text.slice(at + value.length, at + value.length + 9))?.[1];
  if (TYPE_NAME.test(value) && next !== undefined) return null;
  if (plain && today >= TODAY_LENGTH && today >= value.length) return whole(at + today);
  if (sameLine && !isOnlyMarkers(value)) {
    if (hasMarker(value)) return isAroundMarker(value) ? alone(at, at + value.length) : null;
    // `(DB_PASSWORD=…)` is an assignment in brackets, not a call: a `)` after
    // it ends the bracket. `read(…` is a call, and `if (…` is code too.
    const paren = text[from - 1] === "(" && !BEFORE_CODE.test(text.slice(Math.max(0, from - 17), from - 1));
    const code = CODE_AFTER.test(value) || (next === ";" || next === ")") && IDENTIFIER.test(value) && !(paren && next === ")");
    // Between `==` and `==`, the marks are not part of the value.
    const judged = value.startsWith("==") && value.endsWith("==") && value.length > 4 ? value.slice(2, -2) : value;
    if (!code && isPassword(judged, name, false)) return alone(at, at + value.length);
  }
  return plain && today >= TODAY_LENGTH ? whole(at + today) : null;
}

/** The value in the cell after the one of the name: `| Password | … |`. */
function readCell(text: string, from: number, at: number, name: string): Span | null {
  if (!/\|[ \t]{1,8}(?:`|\*{1,3}|_{1,3}|~~|==)?$/.test(text.slice(Math.max(0, from - 11), from))) return null;
  // A row starts with its bar. In `type A = B | Password | C1 |` there is none.
  const near = text.slice(Math.max(0, from - 256), from);
  if ((from > 256 && !near.includes("\n")) || !/^[ \t]*\|/.test(near.slice(near.lastIndexOf("\n") + 1))) return null;
  if (!/\s/.test(text[at - 1]!)) return null;
  // A run up to a space, with an escaped sign (`\*`) inside it. A bar is an
  // escape only before a sign of ASCII punctuation, as in CommonMark: a path
  // (`C:\temp\file2`) ends the run at its first bar. The bar after the cell
  // ends it, as before.
  let end = at;
  while (end < text.length && !/\s/.test(text[end]!)) {
    if (text[end] === "\\" && end + 1 < text.length && /[A-Za-z0-9]/.test(text[end + 1]!)) break;
    end += text[end] === "\\" && end + 1 < text.length ? 2 : 1;
  }
  if (!/^[ \t]{1,64}\|/.test(text.slice(end, end + 65))) return null;
  let raw = text.slice(at, end);
  if (raw.includes("|") || raw.includes('"') || raw.includes("'")) return null;
  let start = at;
  if (raw.length >= 2 && raw.startsWith("`") && raw.endsWith("`")) {
    start += 1;
    end -= 1;
    raw = raw.slice(1, -1);
  }
  if (isOnlyMarkers(raw)) return null;
  if (hasMarker(raw)) return isAroundMarker(raw) ? { start, end } : null;
  const value = cellInner(raw);
  // The name of a variable (`S3_TOKEN`), also with its value, is what a manual has here.
  if (/[()[\]{}<>]|^[A-Z][A-Z0-9]*_[A-Z0-9_]*(?:=|$)/.test(value) || !isPassword(value, name, false)) return null;
  return { start, end };
}

/** The value of a cell with no code around it: backticks and a pair of the same
 *  marks (`**`, `~~`, `==`, `***`) taken off, and a sign that was escaped
 *  (`\*`) read as itself. A mark on one end only stays, and `isPassword`
 *  decides. */
function cellInner(raw: string): string {
  let value = raw;
  if (value.length >= 2 && value.startsWith("`") && value.endsWith("`")) value = value.slice(1, -1);
  value = value.replace(/\\([^A-Za-z0-9])/g, "$1");
  const open = /^([*_~=~]+)/.exec(value)?.[1];
  const close = /([*_~=~]+)$/.exec(value)?.[1];
  if (open && close && open === close && open.split("").every((char) => char === open[0]) && value.length > open.length + close.length) return value.slice(open.length, -close.length);
  return value;
}

/** Where a secret starts that a text stops in the middle of, at its end, or -1. Below
 *  the length of the other rules: a cut leaves any part of it. */
export function cutSecretAt(text: string): number {
  let at = -1;
  for (const tails of [OLD_TAILS, TAILS]) {
    const rest = at < 0 ? text : text.slice(0, at);
    for (const tail of tails) {
      const match = tail.exec(rest);
      const secret = match?.[1] ?? match?.[0];
      if (secret === undefined || isOnlyMarkers(secret)) continue;
      at = rest.length - secret.length;
      break;
    }
  }
  return at;
}
/** The first ones with their name, as {@link readNamed} takes them out. */
const OLD_TAILS = [
  /\b(?:sk-[A-Za-z0-9_-]*|gh[pousr]_[A-Za-z0-9]*|xox[baprs]-[A-Za-z0-9-]*|AIza[A-Za-z0-9_-]*|AKIA[0-9A-Z]*|Bearer\s+[A-Za-z0-9._~+/-]*={0,2})$/,
  new RegExp(String.raw`\b(?:${FIRST_NAMES})\s*[:=]\s*["']?[A-Za-z0-9._~+/-]*["']?$`, "i"),
];
const TAILS = [
  new RegExp(String.raw`${BEFORE}((?:github_pat_|gl[a-z]{2,5}-|[sr]k_(?:org_)?(?:live|test)_|whsec_|npm_|x(?:oxe|app|wfp)-|GOCSPX-|ASIA|hf_|SG\.|pypi-|do[opr]_v1_|shp(?:at|ca|pa|ss)_|lin_api_|ntn_|eyJ)[A-Za-z0-9_.+/=-]*)$`),
  /:\/\/[^\s:@/?#"'`<>\\]*:([^\s/?#"'`<>\\]+)$/,
  new RegExp(String.raw`(?:${NAMES}|${CLOUD_NAMES})(?:\\*["']|${"`"}|\*{1,3}|_{1,3}|~~|==)?\s*(?:=>|:=|[:=|])(?:(?:\*{1,3}|_{1,3}|~~|==)\s)?\s*(?:\\*["'${"`"}])?([^\s\x85"'${"`"}]+)$`, "i"),
];

/** The rest of a value that had a key in it. A marker after another name is the
 *  value of that one: taken here too, a chain of names would go one by one. */
const isAroundMarker = (value: string): boolean => !/:\/\/|[:=]\\*["']?\[secret|[,;)}\]].*[=:(]/.test(value);
const hasMarker = (value: string): boolean => value.replace(MARKER, "") !== value;

const TODAY_AT = /[A-Za-z0-9._~+/-]*/y;
const RUN_AT = /[^\s"'`\\]{0,257}/y;
const QUERY_AT = /[^\s"'`\\&#]{0,257}/y;
const CONNECTION_AT = /[^\s"'`\\;]{0,1024}/y;
const BRACES_AT = /[^\s"'`\\}]{0,1024}/y;
function readAt(pattern: RegExp, text: string, at: number): string {
  pattern.lastIndex = at;
  return pattern.exec(text)![0];
}
