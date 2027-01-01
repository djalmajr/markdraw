import { describe, expect, it } from "bun:test";
import type { IndexedFile } from "./file-index.ts";
import { fuzzyFilter } from "./fuzzy.ts";

function f(rootId: string, path: string): IndexedFile {
  const slash = path.lastIndexOf("/");
  return {
    rootId,
    rootName: rootId,
    path,
    name: slash >= 0 ? path.slice(slash + 1) : path,
    parentDir: slash >= 0 ? path.slice(0, slash) : "",
  };
}

describe("fuzzy", () => {
  // Each `it` documents the mutation it locks in. Keep the comments — they
  // are the only thing standing between this test file and a future commit
  // that "simplifies" the ranking logic into a no-op.

  it("basename match scores at least NAME_BONUS higher than a path-only match — guards the bonus", () => {
    // Mutation captured: setting NAME_BONUS to 0 collapses the score delta
    // below 100 (fzf raw scores for these two queries are equal at ~80),
    // which fails the `> 50` lower bound. A pure ordering assertion would
    // not detect the mutation because Array.sort is stable and our name
    // pass pushes results before the path pass.
    const fooMd = f("r1", "deeply/nested/foo.md");
    const xMd = f("r1", "foo/x.md");
    const results = fuzzyFilter("foo", [fooMd, xMd]);

    expect(results[0]?.file.path).toBe("deeply/nested/foo.md");
    expect(results[1]?.file.path).toBe("foo/x.md");
    expect(results[0]!.score - results[1]!.score).toBeGreaterThan(50);
    expect(results[0]?.namePositions.length).toBeGreaterThan(0);
    expect(results[1]?.pathPositions.length).toBeGreaterThan(0);
  });

  it("recent file scores at least RECENT_BONUS higher than a non-recent peer — guards the boost", () => {
    // Mutation captured: zeroing RECENT_BONUS makes the two files tie on
    // raw + name bonus, and the score delta below collapses to 0. A pure
    // ordering assertion would mask the mutation because Array.sort is
    // stable: the recent file (pushed second after the non-recent in name
    // match output ordering) would actually move to second.
    const aReadme = f("r1", "a/README.md");
    const bReadme = f("r2", "b/README.md");
    const results = fuzzyFilter("readme", [aReadme, bReadme], {
      recents: new Set(["r2::b/README.md"]),
    });

    expect(results[0]?.file.rootId).toBe("r2");
    expect(results[0]!.score - results[1]!.score).toBeGreaterThan(50);
  });

  it("empty query with no recents preserves input order and respects the limit", () => {
    // Mutation captured: collapsing the empty-query branch into a generic
    // fzf.find("") would surface fzf's internal tie-break ordering (file
    // insertion order is no longer an output guarantee).
    const files = [
      f("r1", "a.md"),
      f("r1", "b.md"),
      f("r1", "c.md"),
      f("r1", "d.md"),
    ];
    const results = fuzzyFilter("", files, { limit: 3 });

    expect(results.map((r) => r.file.path)).toEqual(["a.md", "b.md", "c.md"]);
  });

  it("empty query with recents puts every recent before every non-recent", () => {
    // Mutation captured: deleting the `recent.push` branch (or letting
    // recents fall through) puts the input in raw insertion order.
    const files = [
      f("r1", "old/a.md"),
      f("r1", "old/b.md"),
      f("r1", "fresh/x.md"),
      f("r1", "fresh/y.md"),
    ];
    const results = fuzzyFilter("", files, {
      recents: new Set(["r1::fresh/x.md", "r1::fresh/y.md"]),
    });

    expect(results.slice(0, 2).map((r) => r.file.path).sort()).toEqual(["fresh/x.md", "fresh/y.md"]);
    expect(results.slice(2).map((r) => r.file.path).sort()).toEqual(["old/a.md", "old/b.md"]);
  });

  it("case-insensitive: a lowercase query matches a mixed-case basename", () => {
    // Behavior contract (MRK-97): Quick Open matching is case-insensitive
    // in BOTH directions, like the sidebar filter (file-tree.tsx lowercases
    // query and names). The lowercase half of the contract.
    const readme = f("r1", "README.md");
    const results = fuzzyFilter("readme", [readme]);
    expect(results).toHaveLength(1);
  });

  it("case-insensitive: an all-uppercase query matches a lowercase basename", () => {
    // Regression for bugbash QO1 / MRK-97 (Q4): fzf smart-case made an
    // all-uppercase query case-SENSITIVE, so typing "GUIDE" (caps lock)
    // found nothing for guide.adoc. Fails with casing: "smart-case" restored.
    const guide = f("r1", "docs/guide.adoc");
    const results = fuzzyFilter("GUIDE", [guide]);
    expect(results).toHaveLength(1);
    expect(results[0]?.file.path).toBe("docs/guide.adoc");
    // The match is on the basename, so the name-highlight positions must
    // point into "guide.adoc" for the row renderer.
    expect(results[0]?.namePositions.length).toBeGreaterThan(0);
    expect(results[0]?.pathPositions).toEqual([]);
  });

  it("case-insensitive: an uppercase query matches a path fragment too", () => {
    // Same contract on the path pass: the basename pass misses "SRC/APP"
    // on "src/app.tsx", the path pass must find it case-insensitively.
    const results = fuzzyFilter("SRC/APP", [f("r1", "src/app.tsx")]);
    expect(results).toHaveLength(1);
    expect(results[0]?.file.path).toBe("src/app.tsx");
    expect(results[0]?.pathPositions.length).toBeGreaterThan(0);
    expect(results[0]?.namePositions).toEqual([]);
  });

  it("case-insensitive matching does not relax the no-match contract", () => {
    // Guards against "fixing" case-insensitivity by matching everything:
    // an unrelated uppercase query still returns nothing.
    const results = fuzzyFilter("GUIDE", [f("r1", "docs/notes.md"), f("r1", "src/app.tsx")]);
    expect(results).toEqual([]);
  });

  it("returns an empty list when nothing matches a non-empty query", () => {
    const results = fuzzyFilter("zzzzz", [f("r1", "alpha.md"), f("r1", "beta.md")]);
    expect(results).toEqual([]);
  });

  it("never returns the same file twice, even when both name and path would match", () => {
    // The path-match pass filters out files already returned by the name
    // pass via the `seen` set — without that filter, a file like
    // "foo/foo.md" would match "foo" once on the basename and once on
    // the path. Mutation captured: removing the `seen` filter.
    const result = fuzzyFilter("foo", [f("r1", "foo/foo.md")]);
    expect(result).toHaveLength(1);
  });

  it("highlight positions are sorted ascending", () => {
    // Downstream renderer assumes sorted positions to splice the basename
    // into <mark> chunks. fzf returns a Set, so explicit sort is required.
    const results = fuzzyFilter("rdm", [f("r1", "README.md")]);
    const positions = results[0]?.namePositions ?? [];
    expect(positions.length).toBeGreaterThan(1);
    for (let i = 1; i < positions.length; i += 1) {
      expect(positions[i]!).toBeGreaterThan(positions[i - 1]!);
    }
  });
});

describe("fuzzy prepared ranking (MRK-412)", () => {
  // Each `it` names the fast-path mechanism it locks in; the wrong versions
  // listed here were run as mutations and died on exactly these tests.

  it("two lists with the same length and different contents each answer from their own data", () => {
    // Mutation captured: the once-per-list prepared state reused across lists
    // (or keyed by something that collides, like length): the second list
    // would answer with the first list's files.
    const listA = [f("r1", "alpha.md"), f("r1", "beta.md")];
    const listB = [f("r2", "gamma.md"), f("r2", "delta.md")];
    expect(fuzzyFilter("alp", listA).map((r) => r.file.path)).toEqual(["alpha.md"]);
    expect(fuzzyFilter("gam", listB).map((r) => r.file.path)).toEqual(["gamma.md"]);
    expect(fuzzyFilter("alp", listB)).toEqual([]);
    expect(fuzzyFilter("gam", listA)).toEqual([]);
    // Repeat queries on the same list reuse the prepared state unchanged.
    expect(fuzzyFilter("bet", listA).map((r) => r.file.path)).toEqual(["beta.md"]);
    expect(fuzzyFilter("alp", listA).map((r) => r.file.path)).toEqual(["alpha.md"]);
  });

  it("the recent boost follows the set passed to the current call", () => {
    // Mutation captured: the prepared state keeping the FIRST non-empty
    // recents set forever (a `prep.recent === undefined` guard): changing
    // the set between calls on one list leaves the old file boosted.
    const files = [f("r1", "alpha.md"), f("r1", "beta.md")];
    const rank = (recents: Set<string>) => fuzzyFilter("a", files, { recents }).map((r) => r.file.path);
    expect(rank(new Set(["r1::beta.md"]))).toEqual(["beta.md", "alpha.md"]);
    expect(rank(new Set(["r1::alpha.md"]))).toEqual(["alpha.md", "beta.md"]);
  });

  it("a query with astral or non-foldable runes is scored whole by fzf", () => {
    // Mutation captured: routing chosen without the plain-query check: the
    // ASCII scorer runs on the astral query with the emoji dropped, and the
    // plain "a.md" match that fzf's whole-query term forbids reappears.
    const files = [f("r1", "a.md"), f("r1", "\u{1F600}a.md")];
    expect(fuzzyFilter("\u{1F600}a", files).map((r) => r.file.path)).toEqual(["\u{1F600}a.md"]);
  });

  it("the rune-set fast rejection rejects only true non-matches", () => {
    // Mutations captured: a bitmap over UNFOLDED runes ("cafe"/"resume" stop
    // matching "café.md"/"resumé.md" whose é folds to e); a wrong mask word
    // (letters stop matching); rejecting non-ASCII query runes outright
    // (the emoji query returns nothing).
    expect(fuzzyFilter("cafe", [f("r1", "caf\u00e9.md")])).toHaveLength(1);
    expect(fuzzyFilter("café", [f("r1", "cafe.md")])).toHaveLength(1); // folded query over ASCII text
    expect(fuzzyFilter("resume", [f("r1", "resume\u0301.md")])).toHaveLength(1); // NFC → "resumé.md"
    const digits = fuzzyFilter("report-12", [f("r1", "invoce-2.md"), f("r1", "report-12-1.md")]);
    expect(digits.map((r) => r.file.path)).toEqual(["report-12-1.md"]);
    const emoji = fuzzyFilter("\u{1F600}", [f("r1", "\u{1F600}\u{1F600}.md")]);
    expect(emoji).toHaveLength(1);
    // fzf 0.5.2 splits astral chars into two UTF-16 runes, so the query is
    // two runes long and both surrogates of the first char are highlighted.
    expect(emoji[0]?.namePositions).toEqual([0, 1]);
    expect(emoji[0]!.score).toBeGreaterThan(100);
    // All runes present but out of order: rejected by the scan, not the bitmap.
    expect(fuzzyFilter("daer", [f("r1", "read.md")])).toEqual([]);
  });

  it("a full result set of tied scores returns the first `limit` files in input order", () => {
    // Mutations captured: inverting the tie-break of the bounded pick list
    // (input order or raw-score order), or sorting matches in an order that
    // is not stable in the pass ordering.
    const many = Array.from({ length: 60 }, (_, i) => f(`r${i}`, `tie/zz-${i}.md`));
    const rows = fuzzyFilter("zz", many, { limit: 50 });
    expect(rows).toHaveLength(50);
    expect(rows.map((r) => r.file.rootId)).toEqual(many.slice(0, 50).map((x) => x.rootId));
  });

  it("a recent path-only match can enter the top when name matches fill the limit", () => {
    // Mutation captured: the path-pass score ceiling omitting the recent
    // boost skips the pass even though the boosted path pick beats the
    // weakest name pick, losing the top row.
    const names = Array.from({ length: 5 }, (_, i) => f(`n${i}`, `a${i}b.md`));
    const pathHit = f("p0", "dir/ab/file.md");
    const rows = fuzzyFilter("ab", [...names, pathHit], {
      recents: new Set(["p0::dir/ab/file.md"]),
      limit: 5,
    });
    expect(rows[0]?.file.path).toBe("dir/ab/file.md");
    expect(rows[0]!.namePositions).toEqual([]);
    expect(rows[0]!.pathPositions.length).toBeGreaterThan(0);
  });

  it("an overlong path is scored by fzf itself and matches the fzf score exactly", async () => {
    // The V1 fallback past fzf's scoring slab: entries whose path × pattern
    // exceeds 100*1024 runes are delegated to fzf. Oracle: fzf's own score,
    // not anything derived from fuzzy.ts.
    const { Fzf } = await import("fzf");
    const path = `d/${"a".repeat(15_000)}/target.md`;
    const file: IndexedFile = {
      rootId: "r1", rootName: "r1", path, name: "target.md",
      parentDir: `d/${"a".repeat(15_000)}`,
    };
    const rows = fuzzyFilter("d/target", [file]);
    expect(rows).toHaveLength(1);
    const probe = new Fzf([file], {
      selector: (f) => f.path,
      fuzzy: "v2",
      casing: "case-insensitive",
      normalize: true,
    });
    const expected = probe.find("d/target");
    expect(expected).toHaveLength(1);
    expect(rows[0]?.score).toBe(expected[0]!.score);
    expect(rows[0]?.pathPositions).toEqual([...expected[0]!.positions].sort((a, b) => a - b));
  });
});
