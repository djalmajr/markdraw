import { describe, expect, it } from "bun:test";
import fc from "fast-check";
import { Fzf } from "fzf";
import type { IndexedFile } from "../file-index.ts";
import { fuzzyFilter } from "../fuzzy.ts";

// Alphabet wide enough to exercise the fold (accents, case), astral runes and
// separator bonuses, so the equivalence property below covers what the port
// reimplements from fzf, not only the ASCII happy path.
const baseName = fc.stringMatching(/^[a-zA-Zéàüñ\u{1F600}][a-zA-Z0-9_\-éàüñ \u{1F600}]{2,12}\.(md|adoc|tsx?|json)$/u);
const segment = fc.stringMatching(/^[a-zA-Zéàüñ\u{1F600}][a-zA-Z0-9_\-éàüñ \u{1F600}]{0,8}$/u);

const fileArb: fc.Arbitrary<IndexedFile> = fc.tuple(
  fc.uuid(),
  fc.array(segment, { minLength: 0, maxLength: 4 }),
  baseName,
).map(([rootId, dirs, name]) => {
  const parentDir = dirs.join("/");
  const path = parentDir ? `${parentDir}/${name}` : name;
  return { rootId, rootName: "root", path, name, parentDir };
});

// Generate a list with unique (rootId, path) keys — the dedup invariant of
// `flattenWorkspace` would otherwise be a precondition we'd have to model.
const fileListArb = fc.uniqueArray(fileArb, {
  selector: (f) => `${f.rootId}::${f.path}`,
  minLength: 1,
  maxLength: 30,
});

describe("fuzzy invariants (property)", () => {
  it("typing the exact basename surfaces that file in the top-3 results", () => {
    fc.assert(
      fc.property(fileListArb, fc.nat(), (files, idxSeed) => {
        const target = files[idxSeed % files.length]!;
        const results = fuzzyFilter(target.name, files);
        // Must appear at all
        const hit = results.findIndex((r) => r.file.path === target.path && r.file.rootId === target.rootId);
        expect(hit).toBeGreaterThanOrEqual(0);
        // And in the top 3 — fzf's exact basename match scores highest
        // among any peers whose names only partially overlap.
        expect(hit).toBeLessThan(3);
        return true;
      }),
      { numRuns: 50 },
    );
  });

  it("empty query returns every input file when below the limit", () => {
    fc.assert(
      fc.property(fileListArb, (files) => {
        const results = fuzzyFilter("", files, { limit: 100 });
        expect(results).toHaveLength(files.length);
        const inputKeys = new Set(files.map((f) => `${f.rootId}::${f.path}`));
        const outputKeys = new Set(results.map((r) => `${r.file.rootId}::${r.file.path}`));
        expect(outputKeys).toEqual(inputKeys);
        return true;
      }),
      { numRuns: 30 },
    );
  });

  it("empty query with recents groups every recent before every non-recent", () => {
    fc.assert(
      fc.property(fileListArb, fc.nat(), (files, recentSeed) => {
        const recentCount = (recentSeed % files.length);
        const recentSet = new Set(
          files.slice(0, recentCount).map((f) => `${f.rootId}::${f.path}`),
        );
        const results = fuzzyFilter("", files, { recents: recentSet, limit: 100 });

        // Find the boundary index where the first non-recent appears; every
        // result before that boundary must be a recent, every result after
        // it must be non-recent.
        let firstNonRecent = -1;
        for (let i = 0; i < results.length; i += 1) {
          const key = `${results[i]!.file.rootId}::${results[i]!.file.path}`;
          if (!recentSet.has(key)) {
            firstNonRecent = i;
            break;
          }
        }
        if (firstNonRecent === -1) return true; // entire list is recent

        for (let i = firstNonRecent; i < results.length; i += 1) {
          const key = `${results[i]!.file.rootId}::${results[i]!.file.path}`;
          expect(recentSet.has(key)).toBe(false);
        }
        return true;
      }),
      { numRuns: 30 },
    );
  });

  it("results are always score-monotonically non-increasing", () => {
    fc.assert(
      fc.property(fileListArb, fc.string({ minLength: 1, maxLength: 6 }), (files, query) => {
        const results = fuzzyFilter(query, files);
        for (let i = 1; i < results.length; i += 1) {
          expect(results[i]!.score).toBeLessThanOrEqual(results[i - 1]!.score);
        }
        return true;
      }),
      { numRuns: 50 },
    );
  });

  it("never returns more entries than the limit, regardless of input", () => {
    fc.assert(
      fc.property(fileListArb, fc.string({ maxLength: 6 }), fc.integer({ min: 1, max: 50 }), (files, query, limit) => {
        const results = fuzzyFilter(query, files, { limit });
        expect(results.length).toBeLessThanOrEqual(limit);
        return true;
      }),
      { numRuns: 50 },
    );
  });
});

interface LegacyRow {
  file: IndexedFile;
  score: number;
  namePositions: number[];
  pathPositions: number[];
}

// The previous implementation, kept verbatim as the oracle for the rewrite:
// two fzf indexes rebuilt per call (MRK-412's point is exactly that this is
// too slow, but it stays the definition of the correct answer).
function legacyFilter(
  query: string,
  files: readonly IndexedFile[],
  opts: { recents?: ReadonlySet<string>; limit?: number } = {},
): LegacyRow[] {
  const limit = opts.limit ?? 50;
  const recents = opts.recents ?? new Set<string>();
  const key = (f: IndexedFile) => `${f.rootId}::${f.path}`;
  if (query === "") {
    const recent: LegacyRow[] = [];
    const rest: LegacyRow[] = [];
    for (const file of files) {
      const result = { file, score: 0, namePositions: [], pathPositions: [] };
      if (recents.has(key(file))) recent.push(result);
      else rest.push(result);
    }
    return [...recent, ...rest].slice(0, limit);
  }
  const fileList = files as IndexedFile[];
  const nameFzf = new Fzf(fileList, {
    selector: (f) => f.name,
    fuzzy: "v2",
    casing: "case-insensitive",
    normalize: true,
  });
  const nameMatches = nameFzf.find(query);
  const seen = new Set(nameMatches.map((m) => key(m.item)));
  const remaining = fileList.filter((f) => !seen.has(key(f)));
  const pathFzf = new Fzf(remaining, {
    selector: (f) => f.path,
    fuzzy: "v2",
    casing: "case-insensitive",
    normalize: true,
  });
  const pathMatches = pathFzf.find(query);
  const combined: LegacyRow[] = [];
  for (const match of nameMatches) {
    const boost = recents.has(key(match.item)) ? 100 : 0;
    combined.push({
      file: match.item,
      score: match.score + 100 + boost,
      namePositions: [...match.positions].sort((a, b) => a - b),
      pathPositions: [],
    });
  }
  for (const match of pathMatches) {
    const boost = recents.has(key(match.item)) ? 100 : 0;
    combined.push({
      file: match.item,
      score: match.score + boost,
      namePositions: [],
      pathPositions: [...match.positions].sort((a, b) => a - b),
    });
  }
  combined.sort((a, b) => b.score - a.score);
  return combined.slice(0, limit);
}

const shape = (rows: LegacyRow[]) =>
  rows.map(
    (r) =>
      `${r.file.rootId}|${r.file.path}|${r.score}|${r.namePositions.join(",")}|${r.pathPositions.join(",")}`,
  );

// Queries built to match AND tie: broad single letters, shared extensions,
// a fold-sensitive accent and an astral char, whole accented words (foldable
// and not), plus short generated pairs.
const queryArb: fc.Arbitrary<string> = fc.oneof(
  fc.constant(""),
  fc.constant("a"),
  fc.constant("e"),
  fc.constant("r"),
  fc.constant("md"),
  fc.constant("é"),
  fc.constant("\u{1F600}"),
  fc.constant("ab"),
  fc.constant("a-1"),
  fc.constant(".md"),
  fc.constant("café"),
  fc.constant("relatório"),
  fc.constant("Ünïcödé"),
  fc.constant(" nø"),
  fc.tuple(fc.nat(), fc.nat()).map(([s, l]) => `${s % 97}${String.fromCharCode(97 + (l % 26))}`),
);

// fzf folds per rune (lowercase + a diacritic map, ø→o included) over NFC
// text split into UTF-16 units. fzf 0.5.2 shares one DP slab across
// instances, so on fold-ambiguous texts an equal-score match can resolve to
// another optimal path depending on prior find() calls (probeD.mts), and
// extended-query spaces match with their own rules (probeG.mts). Scores and
// order are invariant; exact positions are therefore pinned only where our
// own code produced them (all-ASCII rows). Delegated rows must report a
// sorted, in-range position set of the same size as the oracle's.
const isAscii = (s: string): boolean => !/[\u0080-\uFFFF]/.test(s);
function wellFormed(positions: number[], text: string): boolean {
  const n = text.normalize().length;
  return positions.every((p, i) => p < n && (i === 0 || p > positions[i - 1]!));
}

function expectSameRows(
  query: string,
  files: readonly IndexedFile[],
  expected: readonly LegacyRow[],
  actual: readonly LegacyRow[],
): void {
  const strictPos = isAscii(query) && files.every((f) => isAscii(f.name) && isAscii(f.path));
  expect(actual.length).toBe(expected.length);
  for (let i = 0; i < expected.length; i += 1) {
    const e = expected[i]!, a = actual[i]!;
    expect(`${a.file.rootId}|${a.file.path}`).toBe(`${e.file.rootId}|${e.file.path}`);
    expect(a.score).toBe(e.score);
    if (strictPos) {
      expect([a.namePositions, a.pathPositions]).toEqual([e.namePositions, e.pathPositions]);
    } else {
      expect(a.namePositions.length).toBe(e.namePositions.length);
      expect(a.pathPositions.length).toBe(e.pathPositions.length);
      expect(wellFormed(a.namePositions, a.file.name)).toBe(true);
      expect(wellFormed(a.pathPositions, a.file.path)).toBe(true);
    }
  }
}

describe("fuzzy rewrite equivalence (MRK-412)", () => {
  it("answers exactly what the pre-rewrite implementation answered", () => {
    fc.assert(
      fc.property(
        fileListArb,
        queryArb,
        fc.nat(),
        fc.nat(),
        fc.integer({ min: 1, max: 40 }),
        (files, query, recentSeed, orderSeed, limit) => {
          // Recent set: a prefix of a rotated view of the list, sometimes empty.
          const rotated = files
            .slice(orderSeed % files.length)
            .concat(files.slice(0, orderSeed % files.length));
          const recents = new Set(
            rotated.slice(0, recentSeed % (files.length + 1)).map((f) => `${f.rootId}::${f.path}`),
          );
          const expected = legacyFilter(query, files, { recents, limit });
          // Query the rewrite twice: the second call runs on the prepared
          // state cached from the first and must answer identically.
          const first = fuzzyFilter(query, files, { recents, limit });
          expectSameRows(query, files, expected, first);
          expect(shape(fuzzyFilter(query, files, { recents, limit }))).toEqual(shape(first));
        },
      ),
      { numRuns: 150 },
    );
  });

  it("mixed accented and plain lists rank and highlight as the oracle does", () => {
    const mk = (rootIdx: number, dir: string, name: string): IndexedFile => ({
      rootId: `r${rootIdx}`,
      rootName: "root",
      path: dir ? `${dir}/${name}` : name,
      name,
      parentDir: dir,
    });
    const files = [
      mk(0, "", "cafe.md"), mk(0, "", "café.md"), mk(1, "docs", "RELATORIO.md"),
      mk(1, "docs", "relatório.md"), mk(0, "", "Cafe.tsx"), mk(2, "", "nø.md"),
      mk(2, "sub", "relatorio.tex"), mk(1, "", "cafe.adoc"),
    ];
    for (const query of ["cafe", "relatorio", "café", "CAFE", "relat", "ø", " nø", "ç"]) {
      const recents = new Set(["r0::café.md", "r1::docs/relatório.md"]);
      expectSameRows(
        query, files,
        legacyFilter(query, files, { recents, limit: 40 }),
        fuzzyFilter(query, files, { recents, limit: 40 }),
      );
    }
    // Equal fold with one spelling accented: the recent accented spelling
    // outranks the plain one under a plain query, then ties fall to list order.
    const rows = fuzzyFilter("cafe", files, { recents: new Set(["r0::café.md"]), limit: 40 });
    expect(rows[0]!.file.path).toBe("café.md");
    expect(rows[1]!.file.path).toBe("cafe.md");
  });

  // A rule of the score that is wrong shows only where many files are almost as good as each
  // other and few are shown: few letters, short names, short queries, a small limit.
  it("ranks names that are almost the same as the library does", () => {
    let seed = 395;
    const pick = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return Math.floor((seed / 0x80000000) * n);
    };
    const letters = [..."abcABC12-_. /", "re", "Re", "port"];
    const word = (max: number) => Array.from({ length: 1 + pick(max) }, () => letters[pick(letters.length)]!).join("");
    for (let round = 0; round < 400; round += 1) {
      const files = Array.from({ length: 30 }, (_, i): IndexedFile => {
        const name = word(9);
        const parentDir = `${word(3)}${i}`;
        return { rootId: "/r", rootName: "r", name, path: `${parentDir}/${name}`, parentDir };
      });
      for (const query of [word(1), word(2), word(4), word(6)]) {
        const limit = [1, 2, 3, 10][pick(4)]!;
        const rows = (found: readonly { file: IndexedFile; score: number }[]) => found.map(({ file, score }) => `${files.indexOf(file)}: ${score}`);
        expect(rows(fuzzyFilter(query, files, { limit })), query).toEqual(rows(legacyFilter(query, files, { limit })));
      }
    }
  });
});
