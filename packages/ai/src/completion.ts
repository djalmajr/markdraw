// Completion classification for tool-calling runs (ported from skedly's
// `classifySkiaTurnCompletion` / `isPendingLookupText`,
// skia/loop.ts:240-336). A run that spent its steps on tool calls can end
// with an empty answer or with a promise ("I'll check…") instead of the
// answer itself; both are intermediate text, never a final response. The
// 280-char ceiling and last-sentence rule keep a real answer that merely
// opens with "Let me check…" from being rejected: only the LAST sentence
// counts, and only in a short text.

/** Extra instruction for the single completion-nudge model call: the run
 *  looked the data up but did not answer, so answer now from what it found. */
export const NUDGE_INSTRUCTION =
  "You looked the data up but did not answer. Answer now from what you found, " +
  "and say what is missing if anything is missing. Do not call any tool.";

const PENDING_LOOKUP_PATTERNS: readonly RegExp[] = [
  // Portuguese (ported from skedly).
  /\b(vou|irei|já vou|deixa eu|deixe-me|vou só)\s+(consultar|verificar|checar|buscar|procurar|olhar|conferir|pesquisar|ver)\b/i,
  /\b(estou|vou ficar)\s+(consultando|verificando|checando|buscando|procurando|conferindo|pesquisando)\b/i,
  /\b(um momento|só um instante|um instante|aguarde)\b/i,
  // English equivalents.
  /\b(i will|i'll|let me|allow me to|just let me)\s+(check|look|search|find|verify|inspect|examine|fetch|pull|gather|consult|see)\b/i,
  /\b(i am|i'm)\s+(checking|looking|searching|verifying|inspecting|examining|fetching|gathering)\b/i,
  /\b(just a moment|one moment|one second|a moment|hold on|wait a moment)\b/i,
];

/** Last sentence of `text`: the stretch after the last `.`, `!`, `?` or `…`
 *  followed by a space; trailing punctuation is not part of the sentence. */
function lastSentence(text: string): string {
  let start = 0;
  for (const match of text.matchAll(/[.!?…] /g)) {
    if (match.index === undefined) continue;
    start = match.index + 2;
  }
  const sentence = text.slice(start);
  const withoutTrailing = sentence.replace(/[.!?…]+$/, "");
  return (withoutTrailing.length > 0 ? withoutTrailing : sentence).trim();
}

/** `true` when the text (after `trim()`, at most 280 chars) ends in a
 *  promise-to-look-up sentence — intermediate text, not a final answer. */
export function isPendingLookupText(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > 280) return false;
  const sentence = lastSentence(trimmed);
  if (sentence.length === 0) return false;
  return PENDING_LOOKUP_PATTERNS.some((pattern) => pattern.test(sentence));
}

export type CompletionOutcome = "final" | "empty" | "pending";

/** Classify a run's final text. Empty text is always `"empty"`; a pending
 *  promise only counts when the run actually called tools (`ranTools`) —
 *  a run without tools never promised a lookup it then skipped, so its
 *  text stands as `"final"`. */
export function classifyCompletion(text: string, ranTools: boolean): CompletionOutcome {
  if (text.trim().length === 0) return "empty";
  if (ranTools && isPendingLookupText(text)) return "pending";
  return "final";
}
