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

  it("resolves `..` and absolute targets per including file, and does not ask for one that leaves the root", async () => {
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

describe("links to other documents keep the name as written", () => {
  const hrefs = async (fileContent: string, filePath = "doc.adoc", files: Record<string, string> = {}) => {
    const { html } = await convertAdoc({ filePath, fileContent, readFile: async (path) => files[path] ?? null });
    return [...html.matchAll(/<a href="([^"]*)"[^>]*>([^<]*)<\/a>/g)].map((match) => [match[1], match[2]]);
  };

  it.each([
    ["xref:x.asciidoc[Go]", "x.asciidoc", "Go"],
    ["xref:x.asc[Go]", "x.asc", "Go"],
    ["xref:x.ad[Go]", "x.ad", "Go"],
    ["<<x.asc#part,Go>>", "x.asc#part", "Go"],
    ["<<x.ad>>", "x.ad", "x"],
    ["<<x.asciidoc>>", "x.asciidoc", "x"],
    ["<<x.asciidoc#part,Go>>", "x.asciidoc#part", "Go"],
    ["<<dir.adoc/x.adoc,Go>>", "dir.adoc/x.html", "Go"],
    ["xref:guide.adoc[Go]", "guide.html", "Go"],
    ["<<guide.adoc>>", "guide.html", "guide"],
    ["xref:x%20y.adoc[Go]", "x%20y.html", "Go"],
    ["xref:a+b.adoc[Go]", "a+b.html", "Go"],
    ["xref:a..b.adoc[Go]", "a..b.html", "Go"],
    ["xref:../x.adoc[Go]", "../x.html", "Go"],
    ["<<x.asc#part,Go window=_blank>>", "x.asc#part", "Go window=_blank"],
    ["<<x.asc#part,Go ^>>", "x.asc#part", "Go ^"],
  ])("%s goes to %s", async (source, href, text) => {
    expect(await hrefs(source)).toEqual([[href, text]]);
  });

  it("keeps the name also in an included file", async () => {
    expect(await hrefs("include::p.adoc[]", "doc.adoc", { "p.adoc": "xref:x.asciidoc[Go] <<x.asc#part,Go>>" }))
      .toEqual([["x.asciidoc", "Go"], ["x.asc#part", "Go"]]);
  });

  it("shows an example of a link as written, in a block, a comment and inline code", async () => {
    for (const block of [
      "----\nxref:x.asciidoc[Go]\n----",
      "....\nxref:x.asciidoc[Go]\n....",
      "    xref:x.asciidoc[Go]",
      "++++\nxref:x.asciidoc[Go]\n++++",
      "```\nxref:x.asciidoc[Go]\n```",
      "+xref:x.asciidoc[Go]+",
      "+<<x.asc#part,Go>>+",
      "++<<x.asc#part,Go>>++",
    ]) {
      const { html } = await convertAdoc({ filePath: "doc.adoc", fileContent: `= Doc\n\n${block}`, readFile: noopRead });
      expect(html).not.toContain("<a href=");
      expect(html).toContain(block.includes("<<") ? "&lt;&lt;" : "x.asciidoc");
    }
    // A comment block shows nothing at all.
    const commented = await convertAdoc({ filePath: "doc.adoc", fileContent: "= Doc\n\n////\nxref:x.asciidoc[Go]\n////", readFile: noopRead });
    expect(commented.html).not.toContain("x.asciidoc");
    const listed = await convertAdoc({ filePath: "doc.adoc", fileContent: "= Doc\n\n----\n<<x.asc#part,Go>>\n----", readFile: noopRead });
    expect(listed.html).toContain("&lt;&lt;x.asc#part,Go&gt;&gt;");
  });

  it("keeps real links in a list, a table cell, a title and an included file", async () => {
    expect(await hrefs("* <<x.asc#part,Go>>")).toEqual([["x.asc#part", "Go"]]);
    expect(await hrefs("|===\n| <<x.asc#part,Go>>\n|===")).toEqual([["x.asc#part", "Go"]]);
    // A title also gets a link to itself, of the section.
    expect(await hrefs("== See <<x.asc#part,Go>>")).toContainEqual(["x.asc#part", "Go"]);
    expect(await hrefs("include::p.adoc[]", "doc.adoc", { "p.adoc": "See <<x.asc#part,Go>>." })).toEqual([["x.asc#part", "Go"]]);
  });

  it("goes to the anchor when the name is an anchor of the document", async () => {
    expect(await hrefs("[[V1.AD]]\n\nSee <<V1.AD>>.")).toEqual([["#V1.AD", "[V1.AD]"]]);
  });

  it("shows an escaped link as written", async () => {
    const { html } = await convertAdoc({ filePath: "doc.adoc", fileContent: "= Doc\n\n\\xref:x.adoc[Go] and \\<<x.adoc>>.", readFile: noopRead });
    expect(html).toContain("xref:x.adoc[Go]");
    expect(html).toContain("&lt;&lt;x.adoc&gt;&gt;");
    expect(html).not.toContain('<a href="x.html"');
  });

  it("a line of many `<<` with no end converts in less than a second", async () => {
    const start = performance.now();
    const { html } = await convertAdoc({ filePath: "doc.adoc", fileContent: `= Doc\n\n${"<<".repeat(300000)}`, readFile: noopRead });
    expect(performance.now() - start).toBeLessThan(1000);
    expect(html).toContain("<h1>");
  });

  it.each([
    ["link:{docdir}/b.adoc[]", "b.adoc"],
    ["link:{docdir}/b.adoc[Go]", "b.adoc"],
    ["xref:{docdir}/x.adoc[Go]", "x.html"],
    ["<<{docdir}/x.adoc,Go>>", "x.html"],
  ])("%s in docs/ goes to %s", async (source, href) => {
    expect((await hrefs(source, "docs/main.adoc")).map(([address]) => address)).toEqual([href]);
  });

  it("keeps a whole path of the disk as it is", async () => {
    expect(await hrefs("link:/home/ana/b.adoc[]")).toEqual([["/home/ana/b.adoc", "/home/ana/b.adoc"]]);
  });

  it("keeps {docdir} relative in an included file", async () => {
    expect(await hrefs("include::sub/p.adoc[]", "docs/main.adoc", { "docs/sub/p.adoc": "link:{docdir}/b.adoc[]" }))
      .toEqual([["b.adoc", "b.adoc"]]);
  });
});

describe("second round: what the macros lost", () => {
  const hrefs = async (fileContent: string, filePath = "doc.adoc", files: Record<string, string> = {}) => {
    const { html } = await convertAdoc({ filePath, fileContent, readFile: async (path) => files[path] ?? null });
    return [...html.matchAll(/<a href="([^"]*)"[^>]*>([^<]*)<\/a>/g)].map((match) => [match[1], match[2]]);
  };
  const htmlOf = async (fileContent: string, filePath = "doc.adoc", files: Record<string, string> = {}) =>
    (await convertAdoc({ filePath, fileContent, readFile: async (path) => files[path] ?? null })).html;

  it("B1: a text over two lines is still a link to the document", async () => {
    // The words keep their order; the line break becomes a space, as in Asciidoctor.
    expect(await hrefs("See <<x.adoc,a text that\ngoes on>> here.")).toEqual([["x.html", "a text that goes on"]]);
    expect(await hrefs("* <<x.adoc,a text that\ngoes on>>")).toContainEqual(["x.html", "a text that goes on"]);
    expect(await hrefs("|===\n| <<x.adoc,a text that\ngoes on>>\n|===")).toEqual([["x.html", "a text that goes on"]]);
    expect(await hrefs("include::p.adoc[]", "doc.adoc", { "p.adoc": "See <<x.adoc,a text that\ngoes on>>." }))
      .toEqual([["x.html", "a text that goes on"]]);
    expect((await htmlOf("See xref:x.adoc[a text that\ngoes on] here.")).match(/<a href="([^"]*)">/)?.[1]).toBe("x.html");
  });

  it("B2: the words of the text stay as the author wrote them", async () => {
    expect(await hrefs("<<x.adoc,E=mc2>>")).toEqual([["x.html", "E=mc2"]]);
    expect(await hrefs("<<x.adoc,a=1 test>>")).toEqual([["x.html", "a=1 test"]]);
    expect(await hrefs("<<x.adoc,Go window=_blank>>")).toEqual([["x.html", "Go window=_blank"]]);
    expect(await hrefs("<<x.adoc,Go ^>>")).toEqual([["x.html", "Go ^"]]);
    expect(await hrefs("xref:x.adoc[Go,window=_blank]")).toEqual([["x.html", "Go"]]);
    expect(await htmlOf("xref:x.adoc[Go,window=_blank]")).toContain('target="_blank"');
    expect(await htmlOf("xref:x.adoc[role=big]")).toContain('class="big"');
    expect(await hrefs("xref:x.adoc[a, b, c]")).toEqual([["x.html", "a, b, c"]]);
  });

  it("B3: a quote or an ampersand in the name does not break the address", async () => {
    expect(await hrefs('xref:a"b.adoc[z]')).toEqual([['a&quot;b.html', "z"]]);
    expect(await hrefs('<<a"b.adoc,z>>')).toEqual([['a&quot;b.html', "z"]]);
    expect(await hrefs("<<a&b.adoc>>")).toEqual([["a&amp;b.html", "a&amp;b"]]);
    expect(await hrefs("xref:a&b.adoc[z]")).toEqual([["a&amp;b.html", "z"]]);
    expect((await htmlOf('xref:a"b.adoc[z]')).match(/<a [^>]*>/)?.[0]).not.toContain('href="a"b');
  });

  it("B4: the name comes back as it was written", async () => {
    const cases: [string, string, string][] = [
      ["xref:a--b.adoc[Go]", "a--b.html", "Go"],
      ["<<a--b.adoc>>", "a--b.html", "a--b"],
      ["<<a--b.adoc#p--q,Go>>", "a--b.html#p--q", "Go"],
      ["xref:a...b.adoc[Go]", "a...b.html", "Go"],
      ["<<a...b.adoc>>", "a...b.html", "a...b"],
      ["xref:a(C)b.adoc[Go]", "a(C)b.html", "Go"],
      ["xref:a(R)b.adoc[Go]", "a(R)b.html", "Go"],
      ["xref:a(TM)b.adoc[Go]", "a(TM)b.html", "Go"],
      ["xref:a->b.adoc[Go]", "a->b.html", "Go"],
      ["xref:a=>b.adoc[Go]", "a=>b.html", "Go"],
      ["xref:a<=b.adoc[Go]", "a<=b.html", "Go"],
      ["xref:it's.adoc[Go]", "it's.html", "Go"],
      ["<<it's.adoc>>", "it's.html", "it's"],
      ["xref:a--b...c.adoc[Go]", "a--b...c.html", "Go"],
    ];
    for (const [source, href, text] of cases) expect(await hrefs(source)).toEqual([[href, text]]);
    expect(await hrefs("include::p.adoc[]", "doc.adoc", { "p.adoc": "See <<a--b.adoc,Go>>." })).toEqual([["a--b.html", "Go"]]);
  });

  // The document is `a/b/doc.adoc`: the address is from `a/b`, as the other ones are.
  for (const [header, target, expected] of [
    [":imagesdir: {docdir}/../imgs", "a.png", "../imgs/a.png"],
    ["", "{docdir}/../imgs/a.png", "../imgs/a.png"],
    [":imagesdir: ../imgs", "a.png", "../imgs/a.png"],
    [":imagesdir: {docdir}/../../imgs", "a.png", "../../imgs/a.png"],
    ["", "{docdir}/../../imgs/a.png", "../../imgs/a.png"],
    [":imagesdir: {docdir}/..", "a.png", "../a.png"],
    [":imagesdir: {docdir}/imgs", "../a.png", "a.png"],
    [":imagesdir: {docdir}/imgs", "../../a.png", "../a.png"],
    [":imagesdir: {docdir}/x/../imgs", "a.png", "imgs/a.png"],
    [":imagesdir: {docdir}", "a.png", "a.png"],
    [":imagesdir: {docdir}/", "a.png", "a.png"],
    [":imagesdir: {docdir}", "../a.png", "../a.png"],
    [":imagesdir: {docdir}/../imgs", "https://e.com/a.png", "https://e.com/a.png"],
    [":imagesdir: imgs", "{docdir}/a.png", "a.png"],
    [":imagesdir: imgs", "{docdir}/../a.png", "../a.png"],
    ["", "{docdir}/a b.png", "a%20b.png"],
  ] as const) {
    it(`an image ${target} with "${header}" is at ${expected}`, async () => {
      for (const image of [`image::${target}[]`, `text image:${target}[] text`, `video::${target}[]`, `|===\na| image::${target}[]\n|===`]) {
        const html = await htmlOf(`${header}\n\n${image}`.trimStart(), "a/b/doc.adoc");
        expect(/<(?:img|video)[^>]* src="([^"]*)"/.exec(html)?.[1]).toBe(expected);
      }
    });
  }

  it("an image in an included file is from the folder of the document too", async () => {
    const files = { "a/b/sub/p.adoc": "image::{docdir}/../imgs/a.png[]" };
    expect(await htmlOf("include::sub/p.adoc[]", "a/b/doc.adoc", files)).toContain('src="../imgs/a.png"');
  });

  it("B5: an example with {docdir} keeps it, and a link with it is of the open folder", async () => {
    expect(await htmlOf("----\nlink:{docdir}/b.adoc[]\n----")).toContain("link:{docdir}/b.adoc[]");
    expect(await htmlOf("....\nlink:{docdir}/b.adoc[]\n....")).toContain("link:{docdir}/b.adoc[]");
    expect(await htmlOf("+link:{docdir}/b.adoc[Go]+")).toContain("link:{docdir}/b.adoc[Go]");
    expect(await hrefs("*link:{docdir}/b.adoc[Go]*", "docs/main.adoc")).toEqual([["b.adoc", "Go"]]);
    expect(await hrefs(":base: {docdir}\n\nlink:{base}/b.adoc[Go]", "docs/main.adoc")).toEqual([["b.adoc", "Go"]]);
    expect(await hrefs("link:{docdir}/b.adoc[]", "docs/main.adoc")).toEqual([["b.adoc", "b.adoc"]]);
    expect(await htmlOf("image:{docdir}/i.png[]", "docs/main.adoc")).toContain('src="i.png"');
    expect(await htmlOf("include::{docdir}/part/in.adoc[]", "docs/main.adoc", { "docs/part/in.adoc": "included text" }))
      .toContain("included text");
    expect(await htmlOf("The folder is {docdir}.", "docs/main.adoc")).toContain("/docs");
  });
});

describe("third round: the mark of {docdir} shows", () => {
  const htmlOf = async (fileContent: string, filePath = "docs/a.adoc", files: Record<string, string> = {}) =>
    (await convertAdoc({ filePath, fileContent, readFile: async (path) => files[path] ?? null })).html;
  const noMark = (html: string) => expect(html).not.toMatch(/includenotice\d+/);

  it("M1: the id of a title is the one of the folder, and the same at each conversion", async () => {
    const first = await htmlOf("== In {docdir}/x\n\ntext");
    const second = await htmlOf("== In {docdir}/x\n\ntext");
    expect(first).toContain('id="in-docsx"');
    expect(first).toBe(second);
    expect(await htmlOf("== Sec {docdir}\n\nt")).toContain('id="sec-docs"');
    expect(await htmlOf("== A {docdir}/x\n\n== B {docdir}/y", "a.adoc")).toContain('id="a-x"');
  });

  it("M2: the words of a title show the folder; only a bare link shows the short one", async () => {
    expect(await htmlOf("== In {docdir}/x\n\ntext")).toContain(">In /docs/x<");
    expect(await htmlOf("link:{docdir}/b.adoc[]", "docs/a.adoc")).toContain('<a href="b.adoc" class="bare">b.adoc</a>');
    expect(await htmlOf("link:{docdir}[Folder]", "docs/a.adoc")).toContain('<a href="/docs">Folder</a>');
  });

  it("the text of a link is short only when it is the address of that link", async () => {
    for (const [text, html] of [
      ["link:{docdir}/b.adoc[]", '<a href="b.adoc" class="bare">b.adoc</a>'],
      ["link:y.adoc[{docdir}]", '<a href="y.adoc">/docs</a>'],
      ["xref:x.adoc[{docdir}]", '<a href="x.html">/docs</a>'],
      ["<<x.adoc,{docdir}>>", '<a href="x.html">/docs</a>'],
      ["link:{docdir}[]", '<a href="/docs" class="bare">/docs</a>'],
      ["link:{docdir}/b.adoc[{docdir}/c.adoc]", '<a href="b.adoc">/docs/c.adoc</a>'],
    ]) expect(await htmlOf(text!)).toContain(html!);
  });

  it("a block with attributes shows `{docdir}`, as written", async () => {
    expect(await htmlOf("[subs=attributes]\n----\nlink:{docdir}/b.adoc[]\n----")).toContain("link:{docdir}/b.adoc[]");
  });

  it("M3: the mark in the middle of an address is the folder of before", async () => {
    expect(await htmlOf("https://e.com/{docdir}/x[Go]", "docs/a.adoc")).toContain('href="https://e.com//docs/x"');
    expect(await htmlOf('[title="{docdir}/x"]\ntext', "docs/a.adoc")).toContain("/docs/x");
    // A `[[…]]` with a `/` is text, as before; what matters is the folder, not the mark.
    expect(await htmlOf("[[{docdir}/x]]\n\ntext", "docs/a.adoc")).toContain("[[/docs/x]]");
    noMark(await htmlOf("https://e.com/{docdir}/x[Go]", "docs/a.adoc"));
  });

  it("M4: no place where {docdir} can be written keeps the mark, and two conversions agree", async () => {
    const cases: [string, string][] = [
      ["title level 1", "= T {docdir}\n\ntext"],
      ["title level 2", "== T {docdir}\n\ntext"],
      ["title with toc", ":toc:\n\n== Sec {docdir}\n\nt"],
      ["caption", ".Cap {docdir}/x\n----\ncode\n----"],
      ["alt", "image:i.png[alt {docdir}/x]"],
      ["title attribute", '[title="{docdir}/x"]\ntext'],
      ["id attribute", "[[{docdir}/x]]\n\ntext"],
      ["list label", "* {docdir}/x"],
      ["footnote", "text footnote:see {docdir}/x[]"],
      ["table cell", "|===\n| {docdir}/x\n|==="],
      ["url", "https://e.com/{docdir}/x[Go]"],
      ["link text", "link:{docdir}/b.adoc[In {docdir}/x]"],
      ["listing with subs", "[subs=attributes]\n----\nlink:{docdir}/b.adoc[]\n----"],
      ["diagram", "[plantuml]\n----\n!include {docdir}/x\n----"],
      ["included file", "include::part/in.adoc[]"],
      ["front matter", "---\ntitle: {docdir}/x\n---\n\ntext"],
    ];
    const files = { "docs/part/in.adoc": "included {docdir}/x" };
    for (const [name, text] of cases) {
      const first = await htmlOf(text, "docs/a.adoc", files);
      const second = await htmlOf(text, "docs/a.adoc", files);
      noMark(first);
      expect(first, name).toBe(second);
    }
  });

  it("M5: an empty text is a link to the document, with the name of the file", async () => {
    expect(await htmlOf("<<x.adoc,>>")).toContain('<a href="x.html">x</a>');
    expect(await htmlOf("<<x.adoc,>>", "docs/a.adoc")).toContain('<a href="x.html">x</a>');
  });
});
