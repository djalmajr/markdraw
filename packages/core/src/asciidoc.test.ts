import { describe, expect, it } from "bun:test";
import {
  collectIncludes,
  convertAdoc,
  getIncludePaths,
  scanIncludes,
} from "./asciidoc.ts";

const noopRead = async () => null;

describe("scanIncludes", () => {
  it("matches include:: only at the start of a line", () => {
    const source = `= Doc\n\ninclude::a.adoc[]\n\nincluded prose include::b.adoc[]\n\ninclude::c.adoc[lines=1..10]`;
    expect(scanIncludes(source)).toEqual(["a.adoc", "c.adoc"]);
  });
});

describe("getIncludePaths", () => {
  it("resolves relative includes against the doc's directory", () => {
    const paths = getIncludePaths(
      `include::../shared/header.adoc[]\ninclude::sub/foot.adoc[]`,
      "guides/intro",
    );
    expect(paths).toEqual(["guides/shared/header.adoc", "guides/intro/sub/foot.adoc"]);
  });

  it("treats /-prefixed targets as workspace-absolute", () => {
    expect(getIncludePaths(`include::/x.adoc[]`, "deep/nested")).toEqual(["x.adoc"]);
  });
});

describe("collectIncludes", () => {
  it("recursively walks nested includes and returns a path -> content map", async () => {
    const files: Record<string, string> = {
      "shared/header.adoc": "= Header\ninclude::sub.adoc[]",
      "shared/sub.adoc": "Sub content",
    };

    const cache = await collectIncludes(
      `include::shared/header.adoc[]`,
      "",
      async (p) => files[p] ?? null,
    );

    expect(cache.has("shared/header.adoc")).toBe(true);
    expect(cache.has("shared/sub.adoc")).toBe(true);
  });

  it("does not infinite-loop on circular includes (visited guard)", async () => {
    const files: Record<string, string> = {
      "a.adoc": "include::b.adoc[]",
      "b.adoc": "include::a.adoc[]",
    };
    const cache = await collectIncludes(
      `include::a.adoc[]`,
      "",
      async (p) => files[p] ?? null,
    );
    expect(cache.size).toBeGreaterThanOrEqual(1);
    expect(cache.size).toBeLessThanOrEqual(2);
  });
});

describe("collectIncludes — layered batch reads", () => {
  // A diamond with a cycle and a missing file: main -> a, b; a -> c, gone;
  // b -> c, a (a is already seen); c -> deep/d; deep/d -> ../a (cycle back).
  const files: Record<string, string> = {
    "a.adoc": "include::c.adoc[]\ninclude::gone.adoc[]",
    "b.adoc": "include::c.adoc[]\ninclude::a.adoc[]",
    "c.adoc": "include::deep/d.adoc[]",
    "deep/d.adoc": "include::../a.adoc[]",
  };
  const main = "include::a.adoc[]\ninclude::b.adoc[]";

  it("reads one batch per layer instead of one read per nested file", async () => {
    const batches: string[][] = [];
    let singles = 0;
    const cache = await collectIncludes(
      main,
      "",
      async () => { singles++; return null; },
      new Set(),
      async (paths) => {
        batches.push([...paths]);
        return new Map(paths.filter((p) => p in files).map((p) => [p, files[p]!]));
      },
    );
    // layer 0: a, b; layer 1: c, gone (a is already visited); layer 2: deep/d;
    // layer 3 has nothing new (../a is visited) so no fourth batch.
    expect(batches).toEqual([
      ["a.adoc", "b.adoc"],
      ["c.adoc", "gone.adoc"],
      ["deep/d.adoc"],
    ]);
    expect(singles).toBe(0);
    expect([...cache.keys()].sort()).toEqual(["a.adoc", "b.adoc", "c.adoc", "deep/d.adoc"]);
  });

  it("yields the same map as the per-file reader (same keys, contents, one read per file)", async () => {
    const perFileReads: string[] = [];
    const sequential = await collectIncludes(main, "", async (p) => {
      perFileReads.push(p);
      return files[p] ?? null;
    });
    const batched = await collectIncludes(
      main,
      "",
      async () => null,
      new Set(),
      async (paths) => new Map(paths.filter((p) => p in files).map((p) => [p, files[p]!])),
    );
    expect(Object.fromEntries(batched)).toEqual(Object.fromEntries(sequential));
    // each resolved path is requested exactly once, whatever the order
    expect(new Set(perFileReads).size).toBe(perFileReads.length);
  });

  it("does not expand a file the batch reports missing, null or undefined", async () => {
    const batches: string[][] = [];
    const cache = await collectIncludes(
      "include::x.adoc[]\ninclude::y.adoc[]\ninclude::z.adoc[]",
      "",
      async () => null,
      new Set(),
      async (paths) => {
        batches.push([...paths]);
        return new Map<string, string | null>([["x.adoc", "include::nested.adoc[]"], ["y.adoc", null]]);
      },
    );
    expect([...cache.keys()]).toEqual(["x.adoc"]);
    // nested.adoc is requested (x was readable); y and z are not expanded
    expect(batches).toEqual([["x.adoc", "y.adoc", "z.adoc"], ["nested.adoc"]]);
  });

  it("resolves `..` and absolute targets per including file and never leaves the root", async () => {
    const tree: Record<string, string> = {
      "docs/guide/a.adoc": "include::../shared/b.adoc[]\ninclude::/top.adoc[]\ninclude::../../../../escape.adoc[]",
      "docs/shared/b.adoc": "include::./c.adoc[]",
      "docs/shared/c.adoc": "leaf",
      "top.adoc": "leaf",
      "escape.adoc": "leaf",
    };
    const asked: string[] = [];
    await collectIncludes(
      "include::guide/a.adoc[]",
      "docs",
      async () => null,
      new Set(),
      async (paths) => {
        asked.push(...paths);
        return new Map(paths.filter((p) => p in tree).map((p) => [p, tree[p]!]));
      },
    );
    expect(asked).toEqual([
      "docs/guide/a.adoc",
      "docs/shared/b.adoc",
      "top.adoc",
      "escape.adoc", // pop() past the root clamps at the root, same as before
      "docs/shared/c.adoc",
    ]);
  });

  it("an include removed between layers just drops out of the result", async () => {
    let call = 0;
    const cache = await collectIncludes(
      "include::a.adoc[]",
      "",
      async () => null,
      new Set(),
      async (paths) => {
        call++;
        if (call === 1) return new Map([["a.adoc", "include::b.adoc[]"]]);
        return new Map(); // b vanished before layer 1 was read
      },
    );
    expect([...cache.keys()]).toEqual(["a.adoc"]);
  });

  it("without a doc-level include (0 layers) never calls the batch reader", async () => {
    let calls = 0;
    const cache = await collectIncludes("= Plain\n\nno includes", "", async () => null, new Set(), async () => { calls++; return new Map(); });
    expect(cache.size).toBe(0);
    expect(calls).toBe(0);
  });
});

describe("convertAdoc", () => {
  it("renders a basic document and surfaces frontmatter", async () => {
    const { html, frontmatter } = await convertAdoc({
      filePath: "doc.adoc",
      fileContent: `---\ntitle: T\n---\n= Hello\n\n== Section\n\nbody paragraph`,
      readFile: noopRead,
    });

    expect(frontmatter).toEqual({ title: "T" });
    expect(html).toContain("Hello");
    expect(html).toContain("body paragraph");
    expect(html).toContain('id="toc"');
  });

  it("inlines a referenced include::", async () => {
    const files: Record<string, string> = {
      "shared/intro.adoc": "I am from a partial.",
    };
    const { html } = await convertAdoc({
      filePath: "main.adoc",
      fileContent: `= Main\n\ninclude::shared/intro.adoc[]`,
      readFile: async (p) => files[p] ?? null,
    });
    expect(html).toContain("I am from a partial.");
  });

  it("does not throw when an include target cannot be resolved (degrades gracefully)", async () => {
    const { html } = await convertAdoc({
      filePath: "main.adoc",
      fileContent: `= Main\n\n== Section\n\ninclude::missing.adoc[]`,
      readFile: noopRead,
    });
    // Either a warning marker or just the surrounding content survives;
    // the key invariant is the call completes and produces the rest of the document.
    expect(html).toContain("Main");
    expect(html).toContain("Section");
  });

  it("rewrites xref:file.adoc[label] into an inter-document HTML link", async () => {
    const { html } = await convertAdoc({
      filePath: "doc.adoc",
      fileContent: `= Doc\n\nSee xref:other.adoc[Other Doc].`,
      readFile: noopRead,
    });
    expect(html).toContain('href="other.html"');
    expect(html).toContain("Other Doc");
  });

  it("rewrites <<file.adoc#anchor,label>> shorthand into HTML link with fragment", async () => {
    const { html } = await convertAdoc({
      filePath: "doc.adoc",
      fileContent: `= Doc\n\nSee <<other.adoc#section,Section>>.`,
      readFile: noopRead,
    });
    expect(html).toContain('href="other.html#section"');
    expect(html).toContain(">Section<");
  });

  it("rewrites <<file.adoc>> shorthand without label using the file basename", async () => {
    const { html } = await convertAdoc({
      filePath: "doc.adoc",
      fileContent: `= Doc\n\nSee <<other.adoc>>.`,
      readFile: noopRead,
    });
    expect(html).toContain('href="other.html"');
    expect(html).toContain(">other<");
  });

  it("renders [mermaid] blocks as <div class=\"mermaid\">", async () => {
    const { html } = await convertAdoc({
      filePath: "doc.adoc",
      fileContent: `= Doc\n\n[mermaid]\n----\ngraph TD; A-->B\n----`,
      readFile: noopRead,
    });
    expect(html).toContain('<div class="mermaid">');
  });

  it("renders [plantuml] blocks as <div class=\"kroki\" data-type=\"plantuml\">", async () => {
    const { html } = await convertAdoc({
      filePath: "doc.adoc",
      fileContent: `= Doc\n\n[plantuml]\n----\n@startuml\nA -> B\n@enduml\n----`,
      readFile: noopRead,
    });
    expect(html).toContain('data-type="plantuml"');
  });

  it("supports nested includes resolved relative to the included file", async () => {
    const files: Record<string, string> = {
      "a/outer.adoc": `Outer line.\n\ninclude::sub/inner.adoc[]`,
      "a/sub/inner.adoc": "Inner content",
    };
    const { html } = await convertAdoc({
      filePath: "doc.adoc",
      fileContent: `= Doc\n\n== Section\n\ninclude::a/outer.adoc[]`,
      readFile: async (p) => files[p] ?? null,
    });
    expect(html).toContain("Inner content");
    expect(html).toContain("Outer line");
  });
});

describe("the name of a document in capital letters", () => {
  const hrefs = async (fileContent: string, files: Record<string, string> = {}) => {
    const { html } = await convertAdoc({ filePath: "doc.adoc", fileContent, readFile: async (path) => files[path] ?? null });
    return [...html.matchAll(/<a href="([^"]*)">([^<]*)<\/a>/g)].map((match) => [match[1], match[2]]);
  };

  // On Linux GUIDE.ADOC and guide.adoc are two files, so the link has the letters.
  it.each([
    ["xref:docs/GUIDE.ADOC[Go]", "docs/GUIDE.ADOC", "Go"],
    ["xref:docs/GUIDE.ADOC#part[]", "docs/GUIDE.ADOC#part", "GUIDE"],
    ["<<Guide.Adoc#part,Go>>", "Guide.Adoc#part", "Go"],
    ["<<GUIDE.ADOC>>", "GUIDE.ADOC", "GUIDE"],
    ["xref:guide.adoc[Go]", "guide.html", "Go"],
    ["xref:GUIDE.adoc[Go]", "GUIDE.html", "Go"],
  ])("%s goes to %s", async (source, href, text) => {
    expect(await hrefs(source)).toEqual([[href, text]]);
  });

  it("only the extension can be in capitals, not the macro", async () => {
    expect(await hrefs("XREF:GUIDE.ADOC[Go]")).toEqual([]);
  });

  it.each([
    ["<<GUIDE.ADOC#part,Go>>", "GUIDE.ADOC#part"],
    ["xref:GUIDE.ADOC#part[Go]", "GUIDE.ADOC#part"],
    ["<<guide.adoc#part,Go>>", "guide.html#part"],
    ["link:guide.adoc.html#part[Go]", "guide.adoc.html#part"],
    ["https://example.org/GUIDE.ADOC.html#part[Go]", "https://example.org/GUIDE.ADOC.html#part"],
    ["link://example.org/GUIDE.ADOC.html#part[Go]", "//example.org/GUIDE.ADOC.html#part"],
  ])("%s in an included file goes to %s", async (source, href) => {
    expect(await hrefs("include::part.adoc[]", { "part.adoc": source })).toEqual([[href, "Go"]]);
  });

  it.each(["part.adoc", "PART.ADOC", "Part.Adoc", "PART.ADOC.TXT"])("%s, included, has its own includes and conditions read", async (name) => {
    const files = { [name]: "include::inner.adoc[]\n\nifdef::never[]\nhidden\nendif::[]", "inner.adoc": "inner text" };
    const { html } = await convertAdoc({
      filePath: "doc.adoc", fileContent: `include::${name}[]`, readFile: async (path) => files[path] ?? null,
    });
    expect(html.replace(/<[^>]*>/g, "").trim()).toBe("inner text");
  });
});
