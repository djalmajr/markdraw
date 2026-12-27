import { describe, expect, it } from "bun:test";
import {
  extractIncludes,
  extractLinks,
  type BacklinkIndex,
  buildBacklinkIndex,
  findBacklinks,
} from "./backlinks.ts";

/**
 * The backlink panel is only as good as its parser. Coverage walks
 * through the link shapes our markdown / asciidoc renderers
 * understand — anything we don't extract here will silently
 * disappear from the panel.
 */
describe("extractLinks", () => {
  it("extracts the target of a markdown link", () => {
    // Mutation: dropping the `\\(([^)]+)\\)` capture would extract
    // the visible label instead of the path — backlinks would
    // resolve to nothing.
    expect(extractLinks("see [intro](other.md) here", "doc.md"))
      .toEqual(["other.md"]);
  });

  it("extracts only relative document targets — not http URLs", () => {
    // Mutation: forgetting to filter `http://` / `https://` would
    // pollute the index with unresolvable web links.
    const links = extractLinks(
      "external [site](https://example.test) and [local](sibling.md)",
      "doc.md",
    );
    expect(links).toEqual(["sibling.md"]);
  });

  it("strips the `#fragment` from a markdown link target", () => {
    // Mutation: keeping the fragment would mismatch the index key
    // (`other.md#section` ≠ `other.md`).
    expect(extractLinks("see [hi](other.md#hello)", "doc.md"))
      .toEqual(["other.md"]);
  });

  it("extracts the target of an asciidoc xref", () => {
    // Mutation: failing on the `xref:` macro shape silently drops
    // every adoc cross-reference — the most common link kind in
    // asciidoc workspaces.
    expect(extractLinks("xref:other.adoc[the other doc]", "doc.adoc"))
      .toEqual(["other.adoc"]);
  });

  it("leaves out an include that is outside the open folder, and keeps the one after it", () => {
    expect(extractIncludes("include::../../b.adoc[]\ninclude::/../b.adoc[]\ninclude::../c.adoc[]", "docs/doc.adoc"))
      .toEqual(["c.adoc"]);
  });

  it("keeps a link with more steps back than folders: the rule is of the includes", () => {
    expect(extractLinks("[b](../../b.md)\nxref:../../c.adoc[]", "docs/doc.adoc")).toEqual(["../b.md", "../c.adoc"]);
  });

  it("extracts the target of an asciidoc include::", () => {
    // Mutation: ignoring `include::` would miss the canonical way
    // adoc docs compose modular content.
    const text = "include::partials/intro.adoc[]\ninclude::https://example.test/x.adoc[]\ninclude::doc.adoc[]\nxref:other.adoc[o]";
    expect(extractIncludes(text, "doc.adoc")).toEqual(["partials/intro.adoc"]);
    // A click does not follow it.
    expect(extractLinks(text, "doc.adoc")).toEqual(["other.adoc"]);
  });

  it("resolves a `../foo` target against the source file's directory", () => {
    // Mutation: skipping the relative-resolve step would index raw
    // strings, so the panel would ask for `..` segments that never
    // match any indexed file path.
    expect(extractLinks("[up](../shared/util.md)", "deep/nested/doc.md"))
      .toEqual(["deep/shared/util.md"]);
  });

  it("keeps a target that climbs out of the folder apart from the ones in it", () => {
    // Mutation: dropping the `..` that has nothing to climb from makes a file
    // beside the folder pass for one of its own.
    expect(extractLinks("[a](../two/b.md) [b](../../../c.md) [c](../d.md)", "docs/doc.md"))
      .toEqual(["two/b.md", "../../c.md", "d.md"]);
    expect(extractLinks("[a](../two/../b.md)", "doc.md")).toEqual(["../b.md"]);
  });

  it("ignores unrelated bracket pairs that don't form a link", () => {
    // Mutation: a too-greedy regex would match `[note]:` or
    // `[citation]` and inject phantom backlinks.
    expect(extractLinks("see [note] for context", "doc.md"))
      .toEqual([]);
  });

  it("dedupes when the same target appears multiple times in one source", () => {
    // Mutation: not deduping inflates backlink rows in the panel
    // (one source listed three times for the same target).
    const links = extractLinks(
      "[a](other.md), then [a again](other.md), and [a once more](other.md)",
      "doc.md",
    );
    expect(links).toEqual(["other.md"]);
  });
});

describe("buildBacklinkIndex", () => {
  const file = (path: string, content: string, rootId = "/w") => ({ path, rootId, links: extractLinks(content, path), includes: extractIncludes(content, path) });
  const sources = (path: string, index: BacklinkIndex, rootId = "/w") =>
    findBacklinks({ path, rootId }, index).map((source) => `${source.rootId}/${source.path}`);

  it("inverts a forward link map into target → sources", () => {
    // Mutation: keying by source instead of target produces a
    // *forward* link map — backlinks would query the wrong key
    // and always return [].
    const index = buildBacklinkIndex([
      file("a.md", "[link](b.md)"),
      file("c.md", "[link](b.md)"),
    ]);
    expect(sources("b.md", index).sort()).toEqual(["/w/a.md", "/w/c.md"]);
  });

  it("returns an empty array when nothing references the target", () => {
    // Mutation: returning `undefined` from `findBacklinks` would
    // crash any caller that does `.length` or `.map`.
    const index = buildBacklinkIndex([
      file("a.md", "no links here"),
    ]);
    expect(sources("b.md", index)).toEqual([]);
  });

  it("excludes a doc from referring to itself (self-link is not a backlink)", () => {
    // Mutation: counting self-links would surface "this doc links
    // back to itself" rows that are pure noise to the reader.
    const index = buildBacklinkIndex([
      file("a.md", "[me](a.md) and [b](b.md)"),
    ]);
    expect(sources("a.md", index)).toEqual([]);
  });

  it("keeps the same path of two folders apart", () => {
    // Mutation: a key of the path alone shows the files of one folder in the other.
    const index = buildBacklinkIndex([file("a.md", "[b](b.md)", "/one"), file("c.md", "[b](b.md)", "/two")]);
    expect(sources("b.md", index, "/one")).toEqual(["/one/a.md"]);
    expect(sources("b.md", index, "/two")).toEqual(["/two/c.md"]);
  });

  it("puts a link where the host says it leads, once for each source", () => {
    const index = buildBacklinkIndex(
      [file("a.md", "[b](b.md) [again](../two/b.md) [out](../gone.md)", "/one")],
      (link) => link === "../gone.md" ? null : { rootId: "/two", path: "b.md" },
    );
    expect(sources("b.md", index, "/two")).toEqual(["/one/a.md"]);
    expect(index.size).toBe(1);
  });
});
