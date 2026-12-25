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

/** A marker (left alone), or a run long enough to be a piece of a key. */
const MARKER_OR_RUN = /\[secret-[a-z0-9-]+\]|[A-Za-z0-9+/=_-]{16,}/g;

/** A secret whose pieces are recognizable by themselves: a private key block,
 *  or a key with no name before it. The value of `token = …` is not one: it can
 *  be an ordinary word or path that other texts have too. */
function isRecognizableInPieces(secret: string): boolean {
  return secret.startsWith("-----BEGIN ") || !/[\s:=]/.test(secret);
}

export interface ScrubResult {
  /** Placeholder → original secret, for {@link restoreSecrets}. */
  map: Map<string, string>;
  text: string;
}

/** Replace recognized secrets with stable `[secret-<nonce>-N]` placeholders.
 *  Pass the `map` from a previous result to keep placeholders stable across
 *  multiple scrub calls in one turn (context + several tool results). */
export function scrubSecrets(text: string, map: Map<string, string> = new Map()): ScrubResult {
  let out = text;
  // Reverse lookup so an already-seen secret reuses its placeholder; count
  // only placeholder entries so the nonce entry never skews the numbering.
  const bySecret = new Map<string, string>();
  let count = 0;
  for (const [placeholder, secret] of map) {
    if (placeholder === NONCE_KEY) continue;
    bySecret.set(secret, placeholder);
    count += 1;
  }
  const placeholderOf = (match: string): string => {
    // A private key block can hold a match of an earlier pattern. The map keeps
    // the real text, so that one restore gives all of it back.
    const secret = match.includes("[secret-") ? restoreSecrets(match, map) : match;
    const existing = bySecret.get(secret);
    if (existing) return existing;
    count += 1;
    // Nonce derived lazily, so a secret-free scrub leaves the map empty.
    const placeholder = `[secret-${mapNonce(map)}-${count}]`;
    map.set(placeholder, secret);
    bySecret.set(secret, placeholder);
    return placeholder;
  };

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

  // A piece of a key already seen (one line of a private key in a search
  // result, a key cut by an excerpt) matches no pattern by itself.
  const whole = [...bySecret.keys()].filter(isRecognizableInPieces);
  if (whole.length > 0) {
    out = out.replace(MARKER_OR_RUN, (run) =>
      !run.startsWith("[") && /\d/.test(run) && whole.some((secret) => secret.includes(run))
        ? placeholderOf(run)
        : run,
    );
  }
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
  let out = text;
  for (const [placeholder, secret] of map) {
    if (placeholder === NONCE_KEY) continue;
    out = out.split(placeholder).join(secret);
  }
  return out;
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

/** The placeholder-shaped tokens of a text. After a restore, these are the ones
 *  that this session cannot turn into the real value. */
export function unrestoredPlaceholders(text: string): string[] {
  return text.match(PLACEHOLDER_SHAPE) ?? [];
}
