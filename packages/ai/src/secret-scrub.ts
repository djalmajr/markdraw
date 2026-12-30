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
import { addressPasswordsIn, cutSecretAt, GLUED_LENGTH, isDistinctive, isMarked, isStandIn, markedIn, MARKS, namedIn, type Span } from "./secret-forms.ts";

/** A token after its word, in a header. */
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/-]{16,}={0,2}/g;
/** A private key block, on many lines. */
const PEM = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;
/** A name with a value, in the narrow form that an address and a known secret are
 *  looked at with. In a text, {@link namedIn} finds this one and the others. */
const NAMED_VALUE = /(?:api[_-]?key|secret|token|password)\s*[:=]\s*["']?[A-Za-z0-9._~+/-]{12,}["']?/gi;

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
const KEY_CHARS = /^[A-Za-z0-9._~+/=-]+/;

/** A secret that was taken out with its name, and the value of one. */
const NAME_START = /^(?:api[_-]?key|secret|token|password)\s*[:=]/i;
const VALUE_OF = /^(?:Bearer\s+|(?:api[_-]?key|secret|token|password)\s*[:=]\s*["']?)([^\s"']{12,})["']?$/i;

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

/** Words joined as in code (`lexer.nextToken`, `authorization_code`), with no
 *  digit: after `token = ` it is most often plain code, and no password. */
const CODE_NAME = /^(?:\+\+|--)?(?=.*(?:[._]|[a-z][A-Z]))[A-Za-z._]+$/;

/** A web address in a script, for a {@link CODE_NAME} only: in quotes up to the
 *  closing one ({@link withoutEscapes} takes out the escaped ones), or else up to
 *  a space. A `//` before a space is a comment. Each is searched apart: one with no
 *  quotes can go over the start of one that has them. */
const SCRIPT_ADDRESSES = [
  /(["'`])\s*(?:https?:|[\\/]{2}(?=\S))(?:(?!\1)[^])*/gi,
  /(?:https?:|[(=:]\s*[\\/]{2})\S*/gi,
];

/** The text is a program (a script, a diagram), and not an address. */
export interface ProgramSearch {
  /** A diagram: each known secret counts, also a value that reads as code
   *  ({@link CODE_NAME}), and so does each text with the mark of a key. */
  diagram?: boolean;
  /** There is a web address in it: what only looks like a key counts too. */
  hasAddress?: boolean;
}

/** The secrets of a text. */
export interface FoundSecrets {
  /** The parts of the text around them. */
  parts: string[];
  /** The markers of the ones that the app knows. */
  markers: string[];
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
  /** The value alone of a secret with a name, and the marker of the secret. */
  readonly #values = new Map<string, string>();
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
    const value = VALUE_OF.exec(secret)?.[1];
    if (value !== undefined) {
      if (!this.#values.has(value)) this.#values.set(value, placeholder);
      this.#index(secret);
      // `password: …` was seen: its value counts alone from now on.
      if (isDistinctive(value)) this.#index(value);
      return;
    }
    // `**value**` is known with no marks too, as it would be if it had none. First: with
    // `***` the whole one is a stand-in.
    const { start, end } = bareOf(secret);
    if (start > 0 && isDistinctive(secret.slice(start, end))) this.#index(secret.slice(start, end));
    // A password that can be a word of another text is found by its name only.
    const block = secret.startsWith("-----BEGIN ");
    if (!block && !isDistinctive(secret)) return;
    this.#index(secret);
    // A piece of a password can be a word: only a key counts in pieces.
    if (block || isMarked(secret)) this.#indexPieces(secret);
  }

  #index(secret: string): void {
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
  }

  #indexPieces(secret: string): void {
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
    const spans = this.#spansIn(text);
    if (!alsoLonger) return this.#withMarkers(text, spans);
    const longer = spans.map(({ start, end }, i) => {
      // Never over the start of the next known one: that would cut it in two.
      let next = i + 1;
      while (next < spans.length && spans[next]!.start < end) next += 1;
      return { start, end: Math.max(end, start + keyLengthAt(text, start, end, spans[next]?.start)) };
    });
    return this.#withMarkers(text, longer);
  }

  /** The known secrets of a text with their markers, the pieces of them, and the
   *  values alone of the ones with a name (`password: …`), which can lose it. A program can build
   *  an address in any way, so there a value counts wherever it is. Only in a
   *  script, one that reads as code (`token = lexer.nextToken`) has to be in a
   *  web address. */
  in(text: string, program?: ProgramSearch): Map<string, string | undefined> {
    const spans = [...this.#spansIn(text), ...this.#pieceSpansIn(text)].map(({ start, end }) => text.slice(start, end));
    let addresses: string | undefined;
    const inAddress = (value: string) =>
      (addresses ??= SCRIPT_ADDRESSES.flatMap((address) => text.match(address) ?? []).join("\n")).includes(value);
    const found = new Map<string, string | undefined>();
    for (const secret of program ? spans.filter((span) => !NAME_START.test(span)) : spans) {
      const place = this.#pieces.get(secret.slice(0, PIECE))?.find(({ secret: whole }) => whole.includes(secret));
      found.set(secret, this.#bySecret.get(secret) ?? this.#bySecret.get(place?.secret ?? ""));
    }
    for (const [value, marker] of this.#values) {
      if (!text.includes(value)) continue;
      if (!program || program.diagram || !CODE_NAME.test(value) || inAddress(value)) found.set(value, marker);
    }
    return found;
  }

  #spansIn(text: string): Span[] {
    const headAt = this.#headAt;
    if (!headAt) return [];
    const spans: Span[] = [];
    let hash = 0;
    for (let i = 0; i < text.length; i += 1) {
      hash = hashWith(hash, text.charCodeAt(i));
      if (!headAt[hash]) continue;
      const start = i - WINDOW + 1;
      if (start < 0) continue;
      const entry = this.#heads.get(text.slice(start, start + HEAD));
      // Near the end, a cut text can be another secret, which is shorter.
      const length = entry?.lengths.find(
        (size) =>
          start + size <= text.length &&
          entry.secrets.has(text.slice(start, start + size)) &&
          (size >= GLUED_LENGTH || !(isWordAt(text, start - 1) || isWordAt(text, start + size))),
      );
      if (length === undefined) continue;
      spans.push({ start, end: start + length });
    }
    return spans;
  }

  /** The pieces of known keys as markers: one line of a private key in a search
   *  result, a key cut by an excerpt. No pattern matches them. */
  replacePiecesIn(text: string): string {
    return this.#withMarkers(text, this.#pieceSpansIn(text));
  }

  #pieceSpansIn(text: string): Span[] {
    const pieceAt = this.#pieceAt;
    if (!pieceAt) return [];
    const spans: Span[] = [];
    for (const run of withEscapesApart(text).matchAll(MARKER_OR_RUN)) {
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
        if (end === start) continue;
        if (!/\d/.test(text.slice(start, end))) {
          // Not read again from each of its characters, only from its last piece.
          after = end - PIECE + 1;
          continue;
        }
        spans.push({ start, end });
        after = end;
      }
    }
    return spans;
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
  const more = KEY_CHARS.exec(text.slice(end, limit));
  if (!more) return 0;
  const candidate = text.slice(start, end + more[0].length);
  let length = 0;
  for (const pattern of GLUED_PATTERNS) {
    const match = new RegExp(pattern.source, pattern.flags.replace("g", "y")).exec(candidate);
    if (match) length = Math.max(length, match[0].length);
  }
  return length;
}

const isWordAt = (text: string, at: number): boolean => /^[A-Za-z0-9_]$/.test(text.charAt(at));

/** The keys with a mark, and a block, also with a letter before or after: `xsk-…`.
 *  `Task---Step` is a line between two boxes: no key goes on with two dashes. */
const KEY_PATTERNS = [...MARKS.map((mark) => new RegExp(mark.replace(/\\b$/, "").replace(/^sk-/, "sk-(?!--)"), "g")), PEM];
/** `Bearer` is an ordinary word, and what comes after it in a diagram is most often
 *  a name (`Bearer YOUR_ACCESS_TOKEN`): there it needs an address. */
const GLUED_BEARER = new RegExp(BEARER.source.slice(2), "g");
/** For an address, and for how long a known secret goes on. */
const GLUED_PATTERNS = [...KEY_PATTERNS, GLUED_BEARER, NAMED_VALUE];

const indexes = new WeakMap<Map<string, string>, KnownSecrets>();

function knownSecretsOf(map: Map<string, string>): KnownSecrets {
  let known = indexes.get(map);
  if (!known || known.size !== map.size) {
    known = new KnownSecrets(map);
    indexes.set(map, known);
  }
  return known;
}

/** The text with its written escapes (`\n`, `\t`, `\u000a`, `\"`, as in JSON) apart
 *  from what comes after them: in `\nMIIE…` the `n` would be a part of the key.
 *  Each character stands for one of the text, so every place in it is the same. */
function withEscapesApart(text: string): string {
  return text.replace(/\\(?:u[0-9a-fA-F]{4}|[nrtbfv"'])/g, (escape) => " ".repeat(escape.length));
}

export interface ScrubResult {
  /** Placeholder → original secret, for {@link restoreSecrets}. */
  map: Map<string, string>;
  text: string;
}

function replacePatterns(
  text: string,
  placeholderOf: (match: string, at: number) => string,
  patterns: readonly RegExp[],
): string {
  let out = text;
  for (const pattern of patterns) {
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

/** Replaces the places that `find` gives, in order. */
function replaceSpans(text: string, spans: Iterable<Span>, placeholderOf: (match: string) => string): string {
  let out = "";
  let from = 0;
  for (const { start, end } of spans) {
    out += text.slice(from, start) + placeholderOf(text.slice(start, end));
    from = end;
  }
  return out + text.slice(from);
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
    const placeholderOf = (match: string) => known.placeholderOf(match);
    for (const mark of MARKS.keys()) out = replaceSpans(out, markedIn(out, mark), placeholderOf);
    out = replacePatterns(out, placeholderOf, [BEARER, PEM]);
    out = replaceSpans(out, namedIn(out), placeholderOf);
    out = replaceSpans(out, addressPasswordsIn(out), placeholderOf);
    out = known.replacePiecesIn(out);
  } while (out !== before);
  return { map, text: out };
}

/** The text without what can be the start of a secret at its end: for a piece that
 *  stops anywhere. No marker stands for half of a secret, so nothing puts it back. */
export function withoutCutSecret(text: string): string {
  const at = cutSecretAt(text);
  return at < 0 ? text : text.slice(0, at);
}

/** A secret in the text that has it. */
export interface HiddenPlace extends Span {
  marker: string;
}

/** The text that `whole` was before {@link scrubSecrets}, and where its secrets are
 *  in it, in order. `restore` puts them back. */
export function secretPlaces(whole: string, restore: (text: string) => string): { real: string; hidden: HiddenPlace[] } {
  const hidden: HiddenPlace[] = [];
  let real = "";
  let from = 0;
  for (const match of whole.matchAll(PLACEHOLDER_SHAPE)) {
    real += whole.slice(from, match.index);
    from = match.index + match[0].length;
    const secret = restore(match[0]);
    if (secret !== match[0]) hidden.push({ start: real.length, end: real.length + secret.length, marker: match[0] });
    real += secret;
  }
  return { real: real + whole.slice(from), hidden };
}

/** A shorter secret is the password of an address, which can be any word. */
const PASSWORD_LENGTH = 8;

/** A piece of a text with each secret of the text that it touches as the marker of
 *  the whole one, also when the piece has only a part of it or not its name. `whole`
 *  is the text after {@link scrubSecrets}, and `restore` puts its secrets back.
 *  `at` is where the piece is, when it is known: else every place that has the same
 *  text counts, and an ordinary word that is also a part of a secret stays. White
 *  space can differ. Null when the text does not have the piece. */
export function hideInPiece(
  piece: string,
  whole: string,
  restore: (text: string) => string,
  at?: number,
): string | null {
  const { real, hidden } = secretPlaces(whole, restore);

  // With no white space, and where each character of it was.
  const [text, places] = only(NO_SPACE, real);
  const [part, inPiece] = only(NO_SPACE, piece);
  if (part === "") return piece;
  const known = at !== undefined && real.startsWith(piece, at) ? firstFrom(places, at) : -1;
  const found: HiddenPlace[] = [];
  let place = known >= 0 ? known : text.indexOf(part);
  if (place < 0) return null;
  let next = 0;
  let outside = false;
  let hasWhole = false;
  while (place >= 0) {
    const start = places[place]!;
    const last = places[place + part.length - 1]!;
    while (next < hidden.length && hidden[next]!.end <= start) next += 1;
    const before = found.length;
    for (let i = next; i < hidden.length && hidden[i]!.start <= last; i += 1) {
      const { start: secretStart, end: secretEnd, marker } = hidden[i]!;
      const a = Math.max(0, firstFrom(places, secretStart) - place);
      const b = Math.min(part.length, firstFrom(places, secretEnd) - place);
      if (b > a) found.push({ start: inPiece[a]!, end: inPiece[b - 1]! + 1, marker });
      hasWhole ||= valuesOf(real.slice(secretStart, secretEnd)).some(
        (value) => value.end - value.start >= PASSWORD_LENGTH && start <= secretStart + value.start && last >= secretStart + value.end - 1,
      );
    }
    outside ||= found.length === before;
    place = known >= 0 ? -1 : text.indexOf(part, place + 1);
  }
  // `admin`, when a password has it too: no marker of all the password for a word.
  if (outside && !hasWhole) return piece;
  return withPlaces(piece, found);
}

/** The value of a secret with a name, at any length: `VALUE_OF` keeps 12 for
 *  the ones that count alone, but a change of the value itself is by its
 *  length, and `api_key=hunter2x9` is as much a value as a longer one. */
const VALUE_PART = /^(?:Bearer\s+|(?:api[_-]?key|secret|token|password)\s*[:=]\s*["']?)([^\s"']+)["']?$/i;

/** The value of `part` with no marks of Markdown around it: the same ones before and
 *  after, of one kind. Any other sign stays part of the value. */
function bareOf(part: string): Span {
  const open = /^([*_~=]+)/.exec(part)?.[1];
  const close = /([*_~=]+)$/.exec(part)?.[1];
  if (open && open === close && /^(.)\1*$/.test(open) && part.length > open.length + close.length) {
    return { start: open.length, end: part.length - close.length };
  }
  return { start: 0, end: part.length };
}

/** What of a secret can be in a text with no marks of Markdown: all of it, its value
 *  with no name, and that one with no bold or code around it. */
export function valuesOf(secret: string): Span[] {
  const all = { start: 0, end: secret.length };
  const value = VALUE_PART.exec(secret)?.[1];
  const start = value === undefined ? 0 : secret.lastIndexOf(value);
  const end = value === undefined ? secret.length : start + value.length;
  const bare = bareOf(secret.slice(start, end));
  return [all, { start, end }, { start: start + bare.start, end: start + bare.end }].filter(
    (span, i, spans) => span.end > span.start && spans.findIndex((other) => other.start === span.start && other.end === span.end) === i,
  );
}

/** {@link hideInPiece} for a piece that is not written the same in the text, as one
 *  that was selected in a preview, which has no `|`, `` ` `` and `**`: the value of
 *  each secret of the text, as a whole word, and at the two ends of the piece a part
 *  of one. `markerOf` gives the marker of a value alone. */
export function hideValuesInPiece(
  piece: string,
  whole: string,
  restore: (text: string) => string,
  markerOf?: (value: string) => string,
): string {
  const { real, hidden } = secretPlaces(whole, restore);
  if (hidden.length === 0) return piece;
  const markers = new Map<string, string>();
  /** The lengths of the values that start with these characters. */
  const heads = new Map<string, Set<number>>();
  for (const { start, end, marker } of hidden) {
    const secret = real.slice(start, end);
    // The lines of a key block are looked for in pieces.
    if (markers.has(secret) || secret.startsWith("-----BEGIN ")) continue;
    for (const span of valuesOf(secret)) {
      const value = secret.slice(span.start, span.end);
      if (!markers.has(value)) markers.set(value, marker);
      const head = value.slice(0, VALUE_HEAD);
      heads.set(head, (heads.get(head) ?? new Set()).add(value.length));
    }
  }
  const found: HiddenPlace[] = [];
  for (let i = 0; i < piece.length; i += 1) {
    if (isInWord(piece, i)) continue;
    let length = 0;
    for (let size = 1; size <= VALUE_HEAD; size += 1) {
      for (const longer of heads.get(piece.slice(i, i + size)) ?? []) {
        if (longer > length && !isInWord(piece, i + longer) && markers.has(piece.slice(i, i + longer))) length = longer;
      }
    }
    if (length === 0) continue;
    const value = piece.slice(i, i + length);
    const marker = markers.get(value)!;
    found.push({ start: i, end: i + length, marker: restore(marker) === value ? marker : (markerOf?.(value) ?? marker) });
    i += length - 1;
  }
  for (const cut of cutValuesOf(piece, real, hidden)) {
    if (!found.some(({ start, end }) => start < cut.end && cut.start < end)) found.push(cut);
  }
  return withPlaces(piece, found);
}

const VALUE_HEAD = 4;
/** Whether a word goes on from the character before `at` to the one there. */
const isInWord = (text: string, at: number): boolean =>
  at > 0 && at < text.length && WORD.test(text[at - 1]!) && WORD.test(text[at]!);
const WORD = /[\p{L}\p{N}_]/u;

/** Enough letters to know a place by: a longer run of one letter would be read again
 *  from each of its places. */
const LONGEST_RUN = 256;

/** The end of a secret that a piece starts with, and the start of one that it ends
 *  with. Where the piece is in the text is known by its letters and digits, which
 *  have no marks of Markdown between them: the longest run that the text has too. */
function cutValuesOf(piece: string, real: string, hidden: readonly HiddenPlace[]): HiddenPlace[] {
  const [text, places] = only(LETTERS, real);
  const [part, inPiece] = only(LETTERS, piece);
  const cuts: HiddenPlace[] = [];
  for (const atEnd of [false, true]) {
    const run = (size: number) => (atEnd ? part.slice(part.length - size) : part.slice(0, size));
    let size = 0;
    let over = Math.min(part.length, LONGEST_RUN) + 1;
    while (over - size > 1) {
      const middle = (size + over) >> 1;
      if (text.includes(run(middle))) size = middle;
      else over = middle;
    }
    if (size === 0) continue;
    const edge = inPiece[atEnd ? part.length - 1 : 0]!;
    const longest = run(size);
    for (let place = text.indexOf(longest); place >= 0; place = text.indexOf(longest, place + 1)) {
      const at = places[atEnd ? place + size - 1 : place]!;
      const secret = hidden[firstFrom(hidden, at + 1, (one) => one.end)];
      if (!secret || secret.start > at) continue;
      const cut = cutAt(piece, edge, real, at, secret, atEnd);
      if (!cut) continue;
      cuts.push({ ...cut, marker: secret.marker });
      break;
    }
  }
  return cuts;
}

/** The part of `secret` that the piece has at its end (or at its start), when the
 *  character at `edge` of the piece is the one at `at` of the text. */
function cutAt(piece: string, edge: number, real: string, at: number, secret: Span, atEnd: boolean): Span | null {
  const step = atEnd ? -1 : 1;
  for (const value of valuesOf(real.slice(secret.start, secret.end))) {
    const first = secret.start + value.start;
    const last = secret.start + value.end - 1;
    if (at < first || at > last) continue;
    // From the edge to where the secret starts (or ends), and then to the edge of
    // the piece, for a sign that is there.
    const inward = sameUpTo(piece, edge, real, at, atEnd ? first : last, step);
    if (inward.at !== (atEnd ? first : last)) continue;
    const outward = sameUpTo(piece, edge, real, at, atEnd ? last : first, -step);
    return atEnd ? { start: inward.edge, end: outward.edge + 1 } : { start: outward.edge, end: inward.edge + 1 };
  }
  return null;
}

/** How far two texts are the same, from a character that they share, up to `last`
 *  in the second one. White space does not count. */
function sameUpTo(piece: string, edge: number, real: string, at: number, last: number, step: number): { edge: number; at: number } {
  const same = { edge, at };
  let i = edge;
  let j = at;
  while (j !== last) {
    do i += step; while (/\s/.test(piece[i] ?? ""));
    do j += step; while (/\s/.test(real[j] ?? ""));
    if (piece[i] === undefined || piece[i] !== real[j]) break;
    same.edge = i;
    same.at = j;
  }
  return same;
}

/** The text with the marker of each place. Two places can overlap. */
function withPlaces(text: string, found: HiddenPlace[]): string {
  let out = "";
  let done = 0;
  for (const { start, end, marker } of found.sort((a, b) => a.start - b.start || b.end - a.end)) {
    if (start >= done) out += text.slice(done, start) + marker;
    done = Math.max(done, end);
  }
  return out + text.slice(done);
}

/** The marker of a value of the map alone, with no test of what it is. */
export const markerOf = (value: string, map: Map<string, string>): string => knownSecretsOf(map).placeholderOf(value);

/** The index of the first one that is not below `least`, in numbers in order. */
function firstFrom(numbers: readonly number[], least: number): number;
function firstFrom<T>(items: readonly T[], least: number, numberOf: (item: T) => number): number;
function firstFrom<T>(items: readonly T[], least: number, numberOf: (item: T) => number = Number): number {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (numberOf(items[middle]!) < least) low = middle + 1;
    else high = middle;
  }
  return low;
}

const NO_SPACE = /\S+/g;
const LETTERS = /[\p{L}\p{N}]+/gu;

/** Only the characters of a text that `runs` finds, and where each one was. */
function only(runs: RegExp, text: string): [string, number[]] {
  const places: number[] = [];
  let out = "";
  for (const run of text.matchAll(runs)) {
    out += run[0];
    for (let i = 0; i < run[0].length; i += 1) places.push(run.index + i);
  }
  return [out, places];
}

/** {@link scrubSecrets} for texts that are parts of one source, in order (the
 *  chunks of a file): a private key block cut between them is taken out of each
 *  part, and so is a value that has its name in a later one. Always returns as many
 *  texts as it got. */
export function scrubSecretParts(texts: readonly string[], map: Map<string, string>): string[] {
  const scrub = () => texts.map((text) => scrubSecrets(text, map).text);
  const known = map.size;
  let out = scrub();
  if (map.size > known) out = scrub();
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

/** An explicit web address, up to what ends one in Markdown, HTML and AsciiDoc,
 *  or a marker that is in none. */
const ADDRESS_OR_MARKER = new RegExp(`https?:[^\\s<>"'\`|)]+|${PLACEHOLDER_SHAPE.source}`, "gi");

/** Replace each marker of a text. `host` is the host of the web address that the
 *  marker is part of, or undefined when it is in none that `new URL` reads. */
export function replaceMarkers(
  text: string,
  replace: (marker: string, host: string | undefined) => string,
): string {
  if (!text.includes("[secret-")) return text;
  return text.replace(ADDRESS_OR_MARKER, (part) => {
    // A marker in the host is there without its brackets, which no host has.
    const address = part.replace(PLACEHOLDER_SHAPE, (marker) => marker.slice(1, -1));
    const host = part !== address && !part.startsWith("[") && URL.canParse(address) ? new URL(address).host : undefined;
    return part.replace(PLACEHOLDER_SHAPE, (marker) => replace(marker, host));
  });
}

function patternsFor(program: ProgramSearch | undefined): readonly RegExp[] {
  if (!program) return GLUED_PATTERNS;
  if (program.hasAddress) return [...KEY_PATTERNS, GLUED_BEARER];
  return program.diagram ? KEY_PATTERNS : [];
}

/** `disk-usage-by-folder` has `sk-` and is no key: a key has letters and digits
 *  together. */
function isOrdinaryName(match: string, before: string): boolean {
  return (
    match.startsWith("sk-") &&
    /\w/.test(before) &&
    !match.split(/[-_]/).some((part) => part.length >= 8 && /\d/.test(part) && /[a-z]/i.test(part))
  );
}

/** An address as who gets it reads it: with no line break, and decoded. */
function decodeAddress(address: string): string {
  let text = address;
  // It can be encoded twice; each turn makes it shorter.
  for (let turn = 0; turn < 3; turn += 1) {
    text = text
      .replace(/&#(?:x([0-9a-f]{1,6})|(\d{1,7}));?/gi, (entity, hex?: string, decimal?: string) => {
        const code = hex ? parseInt(hex, 16) : Number(decimal);
        return code <= 0x10ffff ? String.fromCodePoint(code) : entity;
      })
      .replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
        try {
          return decodeURIComponent(run);
        } catch {
          return run.replace(/%(..)/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
        }
      });
  }
  return text.replace(/[\t\r\n]/g, "");
}

/** The text of a program with its escapes (`\x2f`, `\u{2f}`, `\/`) as what they
 *  write, and a line that goes on in the next one joined. An escaped quote goes: it
 *  would look like the end of its text. */
function withoutEscapes(program: string): string {
  return program
    .replace(/\\\r?\n[ \t]*/g, "")
    .replace(/\\(?:x([0-9a-f]{2})|u([0-9a-f]{4})|u\{([0-9a-f]{1,6})\}|U([0-9a-f]{8})|([^]))/gi, (escape, x, u, point, long, char?: string) => {
      const code = char === undefined ? parseInt(x ?? u ?? point ?? long, 16) : char.codePointAt(0)!;
      if (code > 0x10ffff) return escape;
      const written = String.fromCodePoint(code);
      return /["'`]/.test(written) ? "" : written;
    });
}

/** The passwords and keys in an address, or null when it has none: the known ones
 *  of `map`, and what the patterns recognize. `program`: the text is no address,
 *  but a script or a diagram. */
export function aroundSecrets(
  address: string,
  map: Map<string, string> = new Map(),
  program?: ProgramSearch,
): FoundSecrets | null {
  const texts = [decodeAddress(address), address];
  if (program) texts.push(decodeAddress(withoutEscapes(address)));
  for (const text of new Set(texts)) {
    const found = knownSecretsOf(map).in(text, program);
    replacePatterns(
      text,
      (match, at) => {
        if (!isOrdinaryName(match, text.charAt(at - 1)) && !found.has(match)) found.set(match, undefined);
        return match;
      },
      patternsFor(program),
    );
    if (!program || program.hasAddress || program.diagram) {
      for (const { start, end } of addressPasswordsIn(text)) {
        const password = text.slice(start, end);
        // `${PASSWORD}` is `$%7BPASSWORD%7D` in an address.
        if (!found.has(password) && !isStandIn(decodeAddress(password))) found.set(password, undefined);
      }
    }
    if (found.size === 0) continue;
    // Longest first: one can be part of another.
    const parts = [...found.keys()]
      .sort((a, b) => b.length - a.length)
      .reduce((all, secret) => all.flatMap((part) => part.split(secret)), [text]);
    return { parts, markers: [...new Set(found.values())].filter((marker) => marker !== undefined) };
  }
  return null;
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
