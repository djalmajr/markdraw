// Deterministic outbound secret scrubbing (omp-informed, built native).
// Context preambles and file-read tool results can accidentally carry API
// keys/tokens; scrub them BEFORE they reach the provider and restore the
// originals when the model echoes a placeholder back. Deterministic: the same
// secret always maps to the same placeholder within one scrub pass, so the
// model can refer to it coherently.
//
// Placeholders are `[secret-<nonce>-N]`, where <nonce> is chosen once per
// scrub map. Without the nonce a user file that legitimately contains the
// literal "[secret-1]" would be rewritten to a REAL secret on restore, and a
// model could fabricate placeholders that happen to hit map entries.

/** Patterns for high-confidence secret shapes. Deliberately conservative —
 *  false positives redact useful context, so each pattern anchors on a
 *  well-known prefix or an explicit assignment to a secret-looking key. */
const SECRET_PATTERNS: readonly RegExp[] = [
  // Vendor-prefixed API keys (OpenAI/Anthropic/Stripe-style "sk-", GitHub
  // "ghp_"/"gho_", Slack "xox", Google "AIza").
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAIza[A-Za-z0-9_-]{30,}\b/g,
  // AWS access key ids.
  /\bAKIA[0-9A-Z]{16}\b/g,
  // Bearer tokens in headers/snippets.
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}={0,2}/g,
  // PEM private key blocks (multiline).
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  // Explicit assignments: api_key/token/secret/password = "value".
  /\b(?:api[_-]?key|secret|token|password)\s*[:=]\s*["']?[A-Za-z0-9._~+/-]{12,}["']?/gi,
];

/** Reserved map key holding the session nonce. Placeholders are always
 *  bracketed `[secret-...]` strings and never contain a NUL character, so this
 *  key can never collide with a placeholder entry — the nonce can live inside
 *  the same map without changing the public API shape. */
const NONCE_KEY = "\u0000nonce";

const NONCE_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const NONCE_LENGTH = 8;

/** Lower bound 6 keeps leniency toward shorter historical nonces; the upper
 *  bound tracks NONCE_LENGTH so a future bump can't silently stop matching. */
const PLACEHOLDER_SHAPE = new RegExp(`\\[secret-(?:[a-z0-9]{6,${NONCE_LENGTH}}-)?\\d+\\]`, "g");

/** Read the map's nonce, generating and persisting one on first use. The
 *  slight modulo bias is fine — the nonce guards against accidental collision
 *  and fabrication, not against a cryptographic attacker. */
function mapNonce(map: Map<string, string>): string {
  const existing = map.get(NONCE_KEY);
  if (existing) return existing;
  const bytes = crypto.getRandomValues(new Uint8Array(NONCE_LENGTH));
  let nonce = "";
  for (const byte of bytes) nonce += NONCE_ALPHABET[byte % NONCE_ALPHABET.length];
  map.set(NONCE_KEY, nonce);
  return nonce;
}

const PEM_OPEN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;
const PEM_CLOSE = /-----END [A-Z ]*PRIVATE KEY-----/;

/** Shorter than this, a piece of a key can be an ordinary word. */
const PIECE = 16;
/** A marker (left alone), or a run long enough to hold a piece of a key. */
const MARKER_OR_RUN = /\[secret-[a-z0-9-]+\]|[A-Za-z0-9+/=_-]{16,}/g;
const HEAD = 8;
const KEY_CHARS = /[A-Za-z0-9._~+/=-]+/y;

/** A secret whose pieces are recognizable by themselves: a private key block,
 *  or a key with no name before it. The value of `token = …` is not one: it can
 *  be an ordinary word or path that other texts have too. */
function isRecognizableInPieces(secret: string): boolean {
  return secret.startsWith("-----BEGIN ") || !/[\s:=]/.test(secret);
}

/** One step of a hash of the last {@link WINDOW} characters: what came before
 *  them is shifted out, so a text is read once, character by character. */
const WINDOW = 5;
const HASH_SIZE = 0x40000;
const hashWith = (hash: number, char: number): number => ((hash << 4) ^ char) & (HASH_SIZE - 1);

function headHash(text: string): number {
  let hash = 0;
  for (let i = 0; i < WINDOW; i += 1) hash = hashWith(hash, text.charCodeAt(i));
  return hash;
}

interface Span {
  start: number;
  end: number;
}

/** The secrets of one map, ready to be looked for in a text in one reading of
 *  it, however many they are. */
class KnownSecrets {
  /** How many entries of the map are here. */
  size = 0;
  count = 0;
  readonly #bySecret = new Map<string, string>();
  /** By their first characters, the secrets, and their lengths, longest first. */
  readonly #heads = new Map<string, { lengths: number[]; secrets: Set<string> }>();
  /** Where each run of {@link PIECE} characters is in a secret. */
  readonly #pieces = new Map<string, { secret: string; at: number }[]>();
  // A cheap "nothing starts here", which is true for almost every position.
  #headAt: Uint8Array | undefined;
  #pieceAt: Uint8Array | undefined;

  constructor(readonly map: Map<string, string>) {
    for (const [placeholder, secret] of map) {
      if (placeholder !== NONCE_KEY) this.#add(placeholder, secret);
    }
    this.size = map.size;
  }

  #add(placeholder: string, secret: string): void {
    this.count += 1;
    this.#bySecret.set(secret, placeholder);
    if (secret.length < HEAD) return;
    this.#headAt ??= new Uint8Array(HASH_SIZE);
    this.#headAt[headHash(secret)] = 1;
    const head = secret.slice(0, HEAD);
    const entry = this.#heads.get(head) ?? { lengths: [], secrets: new Set<string>() };
    this.#heads.set(head, entry);
    entry.secrets.add(secret);
    if (!entry.lengths.includes(secret.length)) {
      entry.lengths.push(secret.length);
      entry.lengths.sort((a, b) => b - a);
    }
    if (!isRecognizableInPieces(secret)) return;
    this.#pieceAt ??= new Uint8Array(HASH_SIZE);
    for (let at = 0; at + PIECE <= secret.length; at += 1) {
      const piece = secret.slice(at, at + PIECE);
      const places = this.#pieces.get(piece);
      if (!places) this.#pieces.set(piece, [{ secret, at }]);
      // Enough to find the longest one, and a repeated text stays cheap.
      else if (places.length < 8) places.push({ secret, at });
      this.#pieceAt[headHash(piece)] = 1;
    }
  }

  placeholderOf(match: string): string {
    // A private key block can hold a match of an earlier pattern. The map keeps
    // the real text, so that one restore gives all of it back.
    const secret = match.includes("[secret-") ? restoreSecrets(match, this.map) : match;
    const existing = this.#bySecret.get(secret);
    if (existing) return existing;
    // Nonce derived lazily, so a secret-free scrub leaves the map empty.
    const placeholder = `[secret-${mapNonce(this.map)}-${this.count + 1}]`;
    this.map.set(placeholder, secret);
    this.#add(placeholder, secret);
    this.size = this.map.size;
    return placeholder;
  }

  /** The known secrets of a text as markers, whatever is around them, longest
   *  first. `alsoLonger`: one that goes on, and is all one key for a pattern, is
   *  another key that starts the same, and is taken out in full. */
  replaceIn(text: string, alsoLonger = true): string {
    const headAt = this.#headAt;
    if (!headAt) return text;
    const spans: Span[] = [];
    let hash = 0;
    for (let i = 0; i < text.length; i += 1) {
      hash = hashWith(hash, text.charCodeAt(i));
      if (!headAt[hash]) continue;
      const start = i - WINDOW + 1;
      if (start < 0) continue;
      const entry = this.#heads.get(text.slice(start, start + HEAD));
      const length = entry?.lengths.find((size) => entry.secrets.has(text.slice(start, start + size)));
      if (length === undefined) continue;
      spans.push({ start, end: start + length });
    }
    if (!alsoLonger) return this.#withMarkers(text, spans);
    const longer = spans.map(({ start, end }, i) => {
      // Never over the start of the next known one: that would cut it in two.
      let next = i + 1;
      while (next < spans.length && spans[next]!.start < end) next += 1;
      return { start, end: Math.max(end, start + keyLengthAt(text, start, end, spans[next]?.start)) };
    });
    return this.#withMarkers(text, longer);
  }

  /** The pieces of known keys as markers: one line of a private key in a search
   *  result, a key cut by an excerpt. No pattern matches them. */
  replacePiecesIn(text: string): string {
    const pieceAt = this.#pieceAt;
    if (!pieceAt) return text;
    const spans: Span[] = [];
    for (const run of withEscapesApart(text, (apart) => apart).matchAll(MARKER_OR_RUN)) {
      if (run[0].startsWith("[")) continue;
      const last = run.index + run[0].length;
      let hash = 0;
      let after = run.index;
      for (let i = run.index; i < last; i += 1) {
        hash = hashWith(hash, text.charCodeAt(i));
        if (!pieceAt[hash]) continue;
        const start = i - WINDOW + 1;
        if (start < after || start + PIECE > last) continue;
        let end = start;
        for (const { secret, at } of this.#pieces.get(text.slice(start, start + PIECE)) ?? []) {
          let size = PIECE;
          while (start + size < last && secret[at + size] === text[start + size]) size += 1;
          end = Math.max(end, start + size);
        }
        if (end === start || !/\d/.test(text.slice(start, end))) continue;
        spans.push({ start, end });
        after = end;
      }
    }
    return this.#withMarkers(text, spans);
  }

  #withMarkers(text: string, found: Span[]): string {
    if (found.length === 0) return text;
    // Longest first. A shorter one that overlaps is left for the next turn.
    const taken = new Uint8Array(text.length);
    const kept: Span[] = [];
    for (const span of found.sort((a, b) => b.end - b.start - (a.end - a.start))) {
      if (taken[span.start] || taken[span.end - 1]) continue;
      taken.fill(1, span.start, span.end);
      kept.push(span);
    }
    let out = "";
    let from = 0;
    for (const { start, end } of kept.sort((a, b) => a.start - b.start)) {
      out += text.slice(from, start) + this.placeholderOf(text.slice(start, end));
      from = end;
    }
    return out + text.slice(from);
  }
}

/** How long the key at `start` is for the patterns, when it goes on after `end`,
 *  up to `limit`. */
function keyLengthAt(text: string, start: number, end: number, limit = text.length): number {
  if (end >= limit) return 0;
  KEY_CHARS.lastIndex = end;
  if (!KEY_CHARS.test(text)) return 0;
  const candidate = text.slice(start, Math.min(KEY_CHARS.lastIndex, limit));
  let length = 0;
  for (const pattern of SECRET_PATTERNS) {
    const match = new RegExp(pattern.source, pattern.flags.replace("g", "y")).exec(candidate);
    if (match) length = Math.max(length, match[0].length);
  }
  return length;
}

const indexes = new WeakMap<Map<string, string>, KnownSecrets>();

function knownSecretsOf(map: Map<string, string>): KnownSecrets {
  let known = indexes.get(map);
  if (!known || known.size !== map.size) {
    known = new KnownSecrets(map);
    indexes.set(map, known);
  }
  return known;
}

/** Runs `change` on the text with its written escapes (`\n`, `\t`, `\u000a`,
 *  `\"`, as in JSON) apart from what comes after them: in `\npassword` the `n`
 *  would be the start of the word. Each character stands for one of the text,
 *  so every place in it is the same. */
function withEscapesApart(
  text: string,
  change: (apart: string, real: (part: string) => string) => string,
): string {
  if (!/\\(?:u[0-9a-fA-F]{4}|[nrtbfv"'])/.test(text)) return change(text, (part) => part);
  // Characters that the text does not have, to know them afterwards.
  let base = 0xe000;
  while (base < 0xf800 && new RegExp(`[\\u${base.toString(16)}-\\u${(base + 0x7f).toString(16)}]`).test(text)) base += 0x80;
  const space = [..."\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a"].find((char) => !text.includes(char));
  if (base >= 0xf800 || space === undefined) return change(text, (part) => part);
  const apart = text.replace(/\\(?:u[0-9a-fA-F]{4}|[nrtbfv"'])/g, (escape) => {
    const last = escape.charCodeAt(escape.length - 1);
    // A quote stays one, and its bar is a space: `password: \"…`.
    return last === 0x22 || last === 0x27
      ? space + escape[1]!
      : escape.slice(0, -1) + String.fromCharCode(base + last);
  });
  const letters = new RegExp(`[\\u${base.toString(16)}-\\u${(base + 0x7f).toString(16)}]`, "g");
  const real = (part: string): string =>
    part
      .replace(letters, (char) => String.fromCharCode(char.charCodeAt(0) - base))
      .replaceAll(space, "\\");
  return change(apart, real);
}

export interface ScrubResult {
  /** Placeholder → original secret, for {@link restoreSecrets}. */
  map: Map<string, string>;
  text: string;
}

function replacePatterns(text: string, placeholderOf: (match: string) => string): string {
  let out = text;
  for (const pattern of SECRET_PATTERNS) {
    // A private key block that nothing closes makes its pattern read the rest of
    // the text again for each opening: only the text that has a close is read.
    const close = pattern.source.startsWith("-----BEGIN")
      ? [...out.matchAll(new RegExp(PEM_CLOSE, "g"))].at(-1)
      : undefined;
    if (pattern.source.startsWith("-----BEGIN") && !close) continue;
    const end = close ? close.index + close[0].length : out.length;
    out = out.slice(0, end).replace(pattern, placeholderOf) + out.slice(end);
  }
  return out;
}

/** A known secret of the map as its marker, and nothing else changed: for an
 *  address, which is not a place to look for keys. */
export function hideKnownSecrets(text: string, map: Map<string, string>): string {
  return knownSecretsOf(map).replaceIn(text, false);
}

/** Replace recognized secrets with stable `[secret-<nonce>-N]` placeholders.
 *  Pass the `map` from a previous result to keep placeholders stable across
 *  multiple scrub calls in one turn (context + several tool results). */
export function scrubSecrets(text: string, map: Map<string, string> = new Map()): ScrubResult {
  const known = knownSecretsOf(map);
  let out = text;
  let before: string;
  // The known ones first, and all again until nothing changes: a pattern can
  // find one that is also somewhere else in the text, glued to a letter, and a
  // marker can leave alone what was glued to it. So the same text always gives
  // the same result.
  do {
    before = out;
    out = known.replaceIn(out);
    out = replacePatterns(out, (match) => known.placeholderOf(match));
    out = withEscapesApart(out, (apart, real) =>
      real(replacePatterns(apart, (match) => known.placeholderOf(real(match)))),
    );
    out = known.replacePiecesIn(out);
  } while (out !== before);
  return { map, text: out };
}

/** {@link scrubSecrets} for texts that are parts of one source, in order (the
 *  chunks of a file): a private key block cut between them is taken out of each
 *  part. Always returns as many texts as it got. */
export function scrubSecretParts(texts: readonly string[], map: Map<string, string>): string[] {
  const out = texts.map((text) => scrubSecrets(text, map).text);
  for (let first = 0; first < out.length; first += 1) {
    const from = [...out[first]!.matchAll(PEM_OPEN)].at(-1)?.index;
    if (from === undefined) continue;
    // A whole block is a marker by now: this one is closed in a later part.
    const last = out.findIndex((text, i) => i > first && PEM_CLOSE.test(text));
    if (last < 0) break;
    const close = PEM_CLOSE.exec(out[last]!)!;
    const to = close.index + close[0].length;
    const pieces = [out[first]!.slice(from), ...out.slice(first + 1, last), out[last]!.slice(0, to)];
    const marker = scrubSecrets(pieces.join("\n"), map).text;
    out[first] = out[first]!.slice(0, from) + marker;
    for (let i = first + 1; i < last; i += 1) out[i] = marker;
    out[last] = marker + out[last]!.slice(to);
  }
  return out;
}

/** Put the original secrets back into model output before display, so the
 *  user sees real values while the provider only ever saw placeholders.
 *  Entries are keyed by their FULL placeholder string, so legacy `[secret-N]`
 *  entries present in a map restore exactly like nonce-format ones. */
export function restoreSecrets(text: string, map: Map<string, string>): string {
  return text.replace(PLACEHOLDER_SHAPE, (marker) => map.get(marker) ?? marker);
}

/** What in a text says that an address, or something that loads one, goes on
 *  from here. Also written in another way: `https&#58;//`, `https\://`, `//host`.
 *  Not `postgres://` and others: nothing opens those. */
const ADDRESS =
  /\b(?:https?|ftp|file):|(^|[^:])[\\/]{2}|\\:|&#?\w+;|\burl\(|\]\(|\b(?:image|link|include|video|audio):|\{[\w-]+\}/gi;
/** What takes an address with no quotes, up to the next space. */
const TAKES_ADDRESS = /\]\(|\b(?:src|srcset|href|poster|background)\s*=/gi;

/** Whether one of `places`, which are in order, is inside `start`–`end`. The
 *  ends that are asked for only grow. */
function placesOf(text: string, pattern: RegExp): (start: number, end: number) => Span | undefined {
  const places = [...text.matchAll(pattern)].map((match) => ({
    start: match.index + (match[1]?.length ?? 0),
    end: match.index + match[0].length,
  }));
  let next = 0;
  return (start, end) => {
    while (next < places.length && places[next]!.end <= end) next += 1;
    const last = places[next - 1];
    return last && last.start >= start ? last : undefined;
  };
}

/** Replace each marker of a text. `address` is the text of the address that the
 *  marker is part of, up to the marker, or undefined when it is in none. Written
 *  for a text that wants to hide it: in doubt, it is an address. */
export function replaceMarkers(
  text: string,
  replace: (marker: string, address: string | undefined) => string,
): string {
  if (!text.includes("[secret-")) return text;
  const addressIn = placesOf(text, ADDRESS);
  const takerIn = placesOf(text, TAKES_ADDRESS);
  /** After the last space, and after the last space or quote. */
  let word = 0;
  let run = 0;
  /** The quote or `<` that is still open. */
  let open: { start: number; close: string } | undefined;
  let taken = false;
  let out = "";
  let from = 0;
  const tokens = new RegExp(`${PLACEHOLDER_SHAPE.source}|\\s+|["'\`<>|]`, "g");
  for (const { 0: token, index } of text.matchAll(tokens)) {
    const end = index + token.length;
    if (token.startsWith("[")) {
      const start = open ? Math.min(open.start, run) : run;
      const place = addressIn(start, index);
      const taker = takerIn(word, index);
      const inside = place ?? taker ?? (taken ? { start } : undefined);
      out += text.slice(from, index) + replace(token, inside && text.slice(inside.start, end));
      from = end;
    } else if (/\s/.test(token)) {
      word = run = end;
      // Nothing goes on after an empty line.
      if (/\n[^\S\n]*\n/.test(token)) open = undefined;
      if (!open) taken = false;
    } else {
      run = end;
      if (token === open?.close) {
        open = undefined;
        taken = false;
      } else if (token === "<") {
        if (!open && /\S/.test(text.charAt(end))) open = { start: end, close: ">" };
      } else if (token === '"' || token === "'") {
        const taker = takerIn(word, index) ?? takerIn(Math.max(0, index - 16), index);
        if (taker && text.slice(taker.end, index).trim() === "") taken = true;
        // An apostrophe is no quote, and neither is one that ends a word.
        if (!open && !/\w/.test(text.charAt(index - 1))) open = { start: end, close: token };
      }
    }
  }
  return out + text.slice(from);
}

/** Replace every placeholder-shaped token still present after a restore pass
 *  (legacy `[secret-N]` and nonce `[secret-<nonce>-N]`) with `label`. For
 *  DISPLAY paths only: rehydrated chats can reference a map from a previous
 *  session, and showing the raw placeholder would read like a real value.
 *  Tool-args restore must NOT use this — there a stale placeholder has to
 *  keep failing its find-match (fail-safe), not silently morph. */
export function replaceUnrestoredPlaceholders(text: string, label: string): string {
  return text.replace(PLACEHOLDER_SHAPE, label);
}
