import { Fzf } from "fzf";
import type { IndexedFile } from "./file-index.ts";

export interface RankedResult {
  file: IndexedFile;
  score: number;
  // Sorted highlight positions; only the matched column's array is non-empty.
  namePositions: number[];
  pathPositions: number[];
}

export interface FuzzyOptions {
  // `${rootId}::${path}` keys to boost: Quick Open feeds `getRecentFiles()`
  // so recent files rank ahead of equal-quality matches.
  recents?: ReadonlySet<string>;
  // Cap on the returned list; default 50 (the rows the overlay renders).
  limit?: number;
}

// Bonuses clear the realistic spread of fzf raw scores (0-200); mutations in
// fuzzy.test.ts pin that zeroing either breaks observable ranking.
const NAME_BONUS = 100, RECENT_BONUS = 100;

// fzf 0.5.2's fuzzyMatchV2 restricted to all-ASCII texts and queries whose
// fold stays ASCII (scores mirror fzf exactly). Non-ASCII text or query, or a
// pair past fzf's own slab, is scored by fzf, keeping its Unicode map out.
const SCORE_MATCH = 16, SCORE_GAP_START = -3, SCORE_GAP_EXTENSION = -1;
const BONUS_BOUNDARY = SCORE_MATCH / 2;
const BONUS_CAMEL_123 = BONUS_BOUNDARY + SCORE_GAP_EXTENSION, BONUS_NON_WORD = SCORE_MATCH / 2;
const BONUS_FIRST_CHAR_MULTIPLIER = 2, BONUS_CONSECUTIVE = -(SCORE_GAP_START + SCORE_GAP_EXTENSION);
const SLAB = 100 * 1024;

const foldOf = Uint8Array.from({ length: 128 }, (_, c) => (c >= 65 && c <= 90 ? c + 32 : c));
const classOf = Uint8Array.from({ length: 128 }, (_, c) =>
  c >= 97 && c <= 122 ? 1 : c >= 65 && c <= 90 ? 2 : c >= 48 && c <= 57 ? 4 : 0);

// fzf's bonus for the byte at `off + col` against the class of the byte before.
function bonusAt(bytes: Uint8Array, off: number, col: number): number {
  const prev = col === 0 ? 0 : classOf[bytes[off + col - 1]!]!;
  const curr = classOf[bytes[off + col]!]!;
  if (prev === 0 && curr !== 0) return BONUS_BOUNDARY;
  if ((prev === 1 && curr === 2) || (prev !== 4 && curr === 4)) return BONUS_CAMEL_123;
  return curr === 0 ? BONUS_NON_WORD : 0;
}

// One text column flattened once per list: original bytes of the all-ASCII
// texts (fzf scores the rest from the objects), plus per text the folded
// letters present — refusing a query on a missing letter never refuses a
// match. From list contents: mutate files in place ⇒ pass a new array.
interface PassData {
  bytes: Uint8Array;
  starts: Int32Array;
  mask: Int32Array;
  nonAscii: Uint8Array;
}
interface Prepared {
  name: PassData;
  path: PassData;
  recent?: { set: ReadonlySet<string>; byRoot: Map<string, Set<string>> };
}
const preparedLists = new WeakMap<readonly IndexedFile[], Prepared>();

function buildPass(files: readonly IndexedFile[], selector: (f: IndexedFile) => string): PassData {
  const n = files.length;
  const starts = new Int32Array(n + 1);
  const nonAscii = new Uint8Array(n);
  let total = 0;
  for (let i = 0; i < n; i += 1) {
    starts[i] = total;
    const text = selector(files[i]!);
    if (/[\u0080-\uFFFF]/.test(text)) nonAscii[i] = 1; else total += text.length;
  }
  starts[n] = total;
  const bytes = new Uint8Array(total);
  const mask = new Int32Array(n * 4);
  for (let i = 0; i < n; i += 1) {
    if (nonAscii[i] === 1) continue;
    const text = selector(files[i]!);
    let pos = starts[i]!;
    const base = i * 4;
    for (let k = 0; k < text.length; k += 1) {
      const c = text.charCodeAt(k);
      bytes[pos++] = c;
      const folded = foldOf[c]!;
      mask[base + (folded >> 5)]! |= 1 << (folded & 31);
    }
  }
  return { bytes, starts, mask, nonAscii };
}

function prepare(files: readonly IndexedFile[], recents: ReadonlySet<string>): Prepared {
  let prep = preparedLists.get(files);
  if (prep === undefined) {
    prep = { name: buildPass(files, (f) => f.name), path: buildPass(files, (f) => f.path) };
    preparedLists.set(files, prep);
  }
  if (recents.size > 0 && prep.recent?.set !== recents) {
    // Match keys against every root prefix in the list: exact whatever `::`
    // shows up in a path or a root id.
    const byRoot = new Map<string, Set<string>>();
    const roots = new Set(files.map((f) => f.rootId));
    for (const key of recents) {
      for (const root of roots) {
        if (key.startsWith(`${root}::`)) {
          const set = byRoot.get(root) ?? new Set<string>();
          set.add(key.slice(root.length + 2));
          byRoot.set(root, set);
        }
      }
    }
    prep.recent = { set: recents, byRoot };
  }
  return prep;
}

const isRecent = (prep: Prepared, file: IndexedFile): boolean =>
  prep.recent?.byRoot.get(file.rootId)?.has(file.path) === true;

// Working arrays: rows cap at 8192 runes and patterns at 256 units; past that fzf scores.
const fr = new Int32Array(256), slabH = new Int16Array(SLAB), slabC = new Int16Array(SLAB);

// The fzf V2 score for an all-ASCII text and plain query, null if not a
// subsequence. Row 0 scans straight into the slab; scanning from 0 rather than
// fzf's firstIdx is safe: the gap chain clamps to 0 before the DP reads.
function asciiScore(data: PassData, i: number, p: readonly number[]): number | null {
  const M = p.length;
  const off = data.starts[i]!;
  const len = data.starts[i + 1]! - off;
  const bytes = data.bytes;
  let maxScore = 0, pidx = 0, lastIdx = 0, prevH0 = 0, inGap = false, pchar = p[0]!;
  for (let pos = 0; pos < len; pos += 1) {
    const b = bonusAt(bytes, off, pos);
    const char = foldOf[bytes[off + pos]!]!;
    if (char === pchar) {
      if (pidx < M) {
        fr[pidx] = pos; pidx += 1; pchar = p[Math.min(pidx, M - 1)]!;
      }
      lastIdx = pos;
    }
    const hit = char === p[0];
    slabH[pos] = hit ? SCORE_MATCH + b * BONUS_FIRST_CHAR_MULTIPLIER
      : Math.max(prevH0 + (inGap ? SCORE_GAP_EXTENSION : SCORE_GAP_START), 0);
    slabC[pos] = hit ? 1 : 0;
    inGap = !hit;
    if (hit && M === 1 && slabH[pos]! > maxScore) {
      maxScore = slabH[pos]!;
      if (b === BONUS_BOUNDARY) break;
    }
    prevH0 = slabH[pos]!;
  }
  if (pidx !== M) return null;
  if (M === 1) return maxScore;
  const f0 = fr[0]!, width = lastIdx - f0 + 1;
  slabH.copyWithin(0, f0, lastIdx + 1); slabC.copyWithin(0, f0, lastIdx + 1);
  slabH.fill(0, width, width * M); slabC.fill(0, width, width * M);
  for (let r = 1; r < M; r += 1) {
    const first = fr[r]!;
    const base = r * width + first - f0;
    slabH[base - 1] = 0;
    let inGap2 = false;
    for (let col = first; col <= lastIdx; col += 1) {
      const o = base + (col - first);
      let s1 = 0, consecutive = 0;
      const s2: number = slabH[o - 1] + (inGap2 ? SCORE_GAP_EXTENSION : SCORE_GAP_START);
      if (p[r] === foldOf[bytes[off + col]!]!) {
        s1 = slabH[o - 1 - width] + SCORE_MATCH;
        let bo = bonusAt(bytes, off, col);
        consecutive = slabC[o - 1 - width]! + 1;
        if (bo === BONUS_BOUNDARY) consecutive = 1;
        else if (consecutive > 1) bo = Math.max(bo, BONUS_CONSECUTIVE, bonusAt(bytes, off, col - consecutive + 1));
        if (s1 + bo < s2) { s1 += bonusAt(bytes, off, col); consecutive = 0; } else s1 += bo;
      }
      slabC[o] = consecutive;
      inGap2 = s1 < s2;
      const score = Math.max(s1, s2, 0);
      if (r === M - 1 && score > maxScore) maxScore = score;
      slabH[o] = score;
    }
  }
  return maxScore;
}

interface Pick {
  eff: number;
  pass: 0 | 1;
  raw: number;
  index: number;
  boost: number;
  shown?: { score: number; positions: number[] };
}
// fzf's match order (score desc, input order) made pass-stable: eff, then
// name before path at equal eff, then raw, then input.
const comparePicks = (a: Pick, b: Pick): number =>
  b.eff - a.eff || a.pass - b.pass || b.raw - a.raw || a.index - b.index;

function bitmapRejects(data: PassData, i: number, runes: number[]): boolean {
  const base = i * 4;
  for (const rune of runes) {
    if ((data.mask[base + (rune >> 5)]! & (1 << (rune & 31))) === 0) return true;
  }
  return false;
}

type Match = [index: number, score: number, positions: number[]];

// Scores `idxs` with fzf itself; duplicate IndexedFile objects report per entry.
function libMatches(files: readonly IndexedFile[], idxs: readonly number[], pass: 0 | 1, query: string): Match[] {
  if (idxs.length === 0) return [];
  const byItem = new Map<IndexedFile, number[]>();
  for (const i of idxs) {
    const b = byItem.get(files[i]!);
    if (b) b.push(i);
    else byItem.set(files[i]!, [i]);
  }
  const fzf = new Fzf(idxs.map((i) => files[i]!), {
    selector: pass === 0 ? (f: IndexedFile) => f.name : (f: IndexedFile) => f.path,
    fuzzy: "v2", casing: "case-insensitive", normalize: true,
  });
  const out: Match[] = [];
  for (const m of fzf.find(query)) {
    const positions = [...m.positions].sort((a, b) => a - b);
    for (const i of byItem.get(m.item)!) out.push([i, m.score, positions]);
  }
  return out;
}

export function fuzzyFilter(query: string, files: readonly IndexedFile[], opts: FuzzyOptions = {}): RankedResult[] {
  const limit = opts.limit ?? 50, recents = opts.recents ?? new Set<string>();
  const emptyRanked = (file: IndexedFile): RankedResult => ({ file, score: 0, namePositions: [], pathPositions: [] });

  if (query === "") {
    if (recents.size === 0) return files.slice(0, Math.max(0, limit)).map(emptyRanked);
    // Prepares the list: the grouping and the next keystroke both use it.
    const prep = prepare(files, recents);
    const recent: IndexedFile[] = [], rest: IndexedFile[] = [];
    for (const file of files) {
      (isRecent(prep, file) ? recent : rest).push(file);
      if (recent.length === limit) return recent.map(emptyRanked);
    }
    return recent.concat(rest).slice(0, Math.max(0, limit)).map(emptyRanked);
  }

  // fzf folds the query with NFC + lowercase + a letter map; its only
  // single-unit fold is a letter plus one canonical diacritic (NFD: letter +
  // mark U+0300..U+036F); anything else (ø, ß, astral) hands fzf the whole
  // query. `lower.length` is the rune count fzf will use.
  const lower = query.normalize().toLowerCase();
  const runes: number[] = [];
  let plain = true;
  for (let k = 0; k < lower.length; k += 1) {
    const unit = lower.charCodeAt(k);
    if (unit < 128) runes.push(unit);
    else {
      const decomposed = lower[k]!.normalize("NFD");
      const base = decomposed.charCodeAt(0);
      if (decomposed.length === 2 && base < 128 && classOf[base] !== 0 &&
        decomposed.charCodeAt(1) >= 0x300 && decomposed.charCodeAt(1) <= 0x36f) runes.push(foldOf[base]!);
      else plain = false;
    }
  }
  if (limit <= 0 || files.length === 0) return [];
  const prep = prepare(files, recents);
  // Dedup between passes by index; consistent lists (flattenWorkspace output)
  // give equal keys equal names, so this is a dedup by key.
  const matchedName = new Uint8Array(files.length);
  const recentBoost = recents.size === 0 ? 0 : RECENT_BONUS;
  const M = runes.length;
  const picks: Pick[] = [];
  let worstAt = 0, worstStale = true;
  const worst = (): Pick => {
    if (worstStale) {
      worstAt = 0;
      for (let k = 1; k < picks.length; k += 1) if (comparePicks(picks[k]!, picks[worstAt]!) > 0) worstAt = k;
      worstStale = false;
    }
    return picks[worstAt]!;
  };
  const admit = (pass: 0 | 1, i: number, raw: number, positions?: number[]): void => {
    if (pass === 1 && matchedName[i] === 1) return;
    if (pass === 0) matchedName[i] = 1;
    const boost = recentBoost && isRecent(prep, files[i]!) ? RECENT_BONUS : 0;
    const pick: Pick = {
      eff: raw + (pass === 0 ? NAME_BONUS : 0) + boost, pass, raw, index: i, boost,
      shown: positions && { score: raw, positions },
    };
    if (picks.length < limit) picks.push(pick);
    else if (comparePicks(pick, worst()) < 0) picks[worstAt] = pick;
    else return;
    worstStale = true;
  };

  const scanPass = (pass: 0 | 1): void => {
    const data = pass === 0 ? prep.name : prep.path;
    const lib: number[] = [];
    for (let i = 0; i < files.length; i += 1) {
      if (pass === 1 && matchedName[i] === 1) continue;
      const len = data.starts[i + 1]! - data.starts[i]!;
      if (data.nonAscii[i] !== 0 || lower.length > len || !plain || len > 8192 || M > 256 || len * M > SLAB) lib.push(i);
      else if (!bitmapRejects(data, i, runes)) {
        const score = asciiScore(data, i, runes);
        if (score !== null) admit(pass, i, score);
      }
    }
    for (const [i, raw, positions] of libMatches(files, lib, pass, query)) admit(pass, i, raw, positions);
  };

  scanPass(0);
  // No fzf score beats 24*units + 8 (first 16+2*8, later 16+8), so a full
  // pick list at the ceiling makes the path pass dead weight.
  if (picks.length < limit || 24 * lower.length + 8 + recentBoost >= worst().eff) scanPass(1);

  picks.sort(comparePicks);
  // Positions from fzf once, only for fast-path winners: library picks carry
  // theirs from the scoring call (a re-score could re-tie the match path).
  for (const pass of [0, 1] as const) {
    const byIdx = new Map(picks.filter((p) => p.pass === pass && p.shown === undefined).map((p) => [p.index, p]));
    for (const [i, score, positions] of libMatches(files, [...byIdx.keys()], pass, query))
      byIdx.get(i)!.shown = { score, positions };
  }
  return picks.map((p) => {
    const s = p.shown!;
    return {
      file: files[p.index]!,
      score: s.score + (p.pass === 0 ? NAME_BONUS : 0) + p.boost,
      namePositions: p.pass === 0 ? s.positions : [],
      pathPositions: p.pass === 1 ? s.positions : [],
    };
  });
}
