import { describe, expect, it } from "vitest";
import { convertAdoc } from "@markdraw/core/asciidoc.ts";
import { convertMarkdown } from "@markdraw/core/markdown.ts";
import {
  decodePreviewImageDrag,
  encodePreviewImageDrag,
  formatImageText,
  imageAddressForDrop,
  imageDocumentKind,
  isAppAddress,
  isDocumentAddress,
  isWebAddress,
  parseImagesdir,
  previewImageDragText,
  relativeImageAddress,
  resolveImageFilePath,
  type PreviewImageDrag,
} from "./image-drag.ts";

const read = { readFile: async () => null };

describe("imageDocumentKind", () => {
  it.each([
    ["doc.md", "markdown"], ["doc.MARKDOWN", "markdown"], ["doc.mdown", "markdown"],
    ["doc.adoc", "asciidoc"], ["doc.asciidoc", "asciidoc"], ["doc.asc", "asciidoc"],
    ["doc.html", "other"], ["doc.json", "other"], ["doc.txt", "other"], ["", "other"],
  ] as const)("%s is %s", (name, kind) => {
    expect(imageDocumentKind(name)).toBe(kind);
  });
  it("no name is another language", () => {
    expect(imageDocumentKind(null)).toBe("other");
    expect(imageDocumentKind(undefined)).toBe("other");
  });
});

describe("address kinds", () => {
  it.each([
    "asset://localhost/%2Fa.png", "http://asset.localhost/C%3A%5Ca.png", "http://asset.page.localhost/a.png", "blob:http://tauri.localhost/1",
  ])("%s is of the app: not of the document, and not of the internet", (address) => {
    expect([isAppAddress(address), isWebAddress(address), isDocumentAddress(address)]).toEqual([true, false, false]);
  });

  it("an address that only looks like one of the app is of the internet", () => {
    for (const address of ["https://asset.localhost.test/a.png", "https://x.test/asset.localhost/a.png"]) {
      expect([isAppAddress(address), isWebAddress(address)]).toEqual([false, true]);
    }
  });

  it("a web address is http or https only", () => {
    expect(isWebAddress("https://x.test/a.png")).toBe(true);
    expect(isWebAddress("http://x.test/a.png")).toBe(true);
    expect(isWebAddress("ftp://x.test/a.png")).toBe(false);
    expect(isWebAddress("foto.png")).toBe(false);
  });
  it.each(["asset://localhost/a.png", "blob:http://x/a", "data:,", "file:///a.png", "", "//x.test/a.png"])(
    "%j is no document address",
    (address) => expect(isDocumentAddress(address)).toBe(false),
  );
  it.each(["foto.png", "img/foto de teste.png", "../a.png", "/img/a.png", "a:b.png", "10:30 foto.png"])(
    "%j is a document address",
    (address) => expect(isDocumentAddress(address)).toBe(true),
  );
});

describe("resolveImageFilePath", () => {
  it.each([
    ["foto.png", "docs/doc.md", "docs/foto.png"],
    ["foto%20de%20teste.png", "docs/doc.md", "docs/foto de teste.png"],
    ["../img/a.png", "docs/sub/doc.md", "docs/img/a.png"],
    ["./a.png", "docs/doc.md", "docs/a.png"],
    ["/img/a.png", "docs/doc.md", "img/a.png"],
    ["a%23b.png", "doc.md", "a#b.png"],
    ["a%2520b.png", "doc.md", "a%20b.png"],
    ["..%2F..%2Fa.png", "docs/doc.md", "docs/..%2F..%2Fa.png"],
  ] as const)("%s in %s is %s", (address, source, file) => {
    expect(resolveImageFilePath(address, source)).toBe(file);
  });
  it("a scheme, a dot folder of the app or no document names no file", () => {
    expect(resolveImageFilePath("https://x.test/a.png", "doc.md")).toBeNull();
    expect(resolveImageFilePath("asset://localhost/a.png", "doc.md")).toBeNull();
    expect(resolveImageFilePath("foto.png", null)).toBeNull();
  });
});

describe("relativeImageAddress", () => {
  it.each([
    ["docs", "docs/a.png", "a.png"],
    ["docs/sub", "docs/a.png", "../a.png"],
    ["other", "docs/a.png", "../docs/a.png"],
    ["", "docs/a.png", "docs/a.png"],
    ["docs", "docs/img/a.png", "img/a.png"],
  ] as const)("%s to %s is %s", (from, file, address) => {
    expect(relativeImageAddress(from, file)).toBe(address);
  });
});

describe("parseImagesdir", () => {
  it("reads the last :imagesdir: line, as Asciidoctor takes the last", () => {
    expect(parseImagesdir(":imagesdir: imgs\n\nimage::a.png[]")).toBe("imgs");
    expect(parseImagesdir("text\n:imagesdir:   imgs/sub  \n")).toBe("imgs/sub");
    expect(parseImagesdir(":imagesdir: one\n:imagesdir: two\n")).toBe("two");
    expect(parseImagesdir("image::a.png[]")).toBeUndefined();
  });
});

describe("formatImageText", () => {
  it("Markdown keeps the address, letter for letter, in angle brackets when it needs them", () => {
    expect(formatImageText("markdown", "foto.png", "alt")).toBe("![alt](foto.png)");
    expect(formatImageText("markdown", "foto de teste.png", "alt")).toBe("![alt](<foto de teste.png>)");
    expect(formatImageText("markdown", "foto (1).png", "alt")).toBe("![alt](<foto (1).png>)");
    expect(formatImageText("markdown", "a%23b.png", "alt")).toBe("![alt](a%23b.png)");
    expect(formatImageText("markdown", "a#b.png", "alt")).toBe("![alt](a#b.png)");
    expect(formatImageText("markdown", "https://x.test/a.png?size=2#top", "alt")).toBe("![alt](https://x.test/a.png?size=2#top)");
  });
  it("AsciiDoc on a line of its own, and in the middle of a text", () => {
    expect(formatImageText("asciidoc", "foto.png", "alt")).toBe("image::foto.png[alt]");
    expect(formatImageText("asciidoc", "foto.png", "alt", "inline")).toBe("image:foto.png[alt]");
    expect(formatImageText("asciidoc", "foto de teste.png", "alt")).toBe("image::foto de teste.png[alt]");
    expect(formatImageText("asciidoc", "a#b.png", "alt")).toBe("image::a#b.png[alt]");
    expect(formatImageText("asciidoc", "https://x.test/a.png?size=2#top", "alt")).toBe("image::https://x.test/a.png?size=2#top[alt]");
  });
  it("another language gets the address alone", () => {
    expect(formatImageText("other", "foto.png", "alt")).toBe("foto.png");
    expect(formatImageText("other", "https://x.test/a.png", "alt")).toBe("https://x.test/a.png");
  });
  it("a hostile alt writes one image and nothing else", () => {
    expect(formatImageText("markdown", "a.png", "x]\n<script>alert(1)</script>")).toBe(
      "![x\\] <script>alert(1)</script>](a.png)",
    );
    expect(formatImageText("asciidoc", "a.png", "x]\ny")).toBe("image::a.png[x] y]");
    expect(formatImageText("asciidoc", "a.png", "x]\ny", "inline")).toBe("image:a.png[x\\] y]");
    expect(formatImageText("asciidoc", "a.png", 'photo, "2026"')).toBe('image::a.png["photo, \\"2026\\""]');
    expect(formatImageText("markdown", "a.png", "a[b")).toBe("![a\\[b](a.png)");
  });
  it("a hostile address writes one image and nothing else", () => {
    expect(formatImageText("markdown", "a>\nb.png", "x")).toBe("![x](<a%3E%0Ab.png>)");
    expect(formatImageText("asciidoc", "a]b.png", "x")).toBe("image::a%5Db.png[x]");
    expect(formatImageText("asciidoc", "a[b.png", "x")).toBe("image::a%5Bb.png[x]");
  });
  it("the drag text is the form of the document that shows the image", () => {
    expect(previewImageDragText({ address: "foto.png", alt: "alt", sourcePath: "doc.md", sourceRootId: null, sourceTabId: null, kind: "markdown" }))
      .toBe("![alt](foto.png)");
    expect(previewImageDragText({ address: "foto.png", alt: "alt", sourcePath: "doc.adoc", sourceRootId: null, sourceTabId: null, kind: "asciidoc" }))
      .toBe("image::foto.png[alt]");
  });
});

describe("payload", () => {
  const payload: PreviewImageDrag = {
    address: "foto de teste.png", alt: "alt", sourcePath: "docs/doc.md", sourceRootId: "one", sourceTabId: "tab-1", kind: "markdown",
  };
  it("round-trips through JSON", () => {
    expect(decodePreviewImageDrag(encodePreviewImageDrag(payload))).toEqual(payload);
  });
  it.each([
    "not json", "[]", JSON.stringify({ address: 1, alt: "x" }),
    JSON.stringify({ address: "asset://localhost/a.png", alt: "x", kind: "markdown" }),
    JSON.stringify({ address: "blob:http://x/a", alt: "x", kind: "markdown" }),
    JSON.stringify({ address: "foto.png", alt: "x", kind: "weird" }),
    JSON.stringify({ address: "foto.png", kind: "markdown" }),
  ])("refuses %j", (data) => expect(decodePreviewImageDrag(data)).toBeNull());
});

describe("imageAddressForDrop", () => {
  const payload: PreviewImageDrag = {
    address: "foto.png", alt: "alt", sourcePath: "docs/doc.md", sourceRootId: "one", sourceTabId: "tab-1", kind: "markdown",
  };
  const same = { kind: "markdown" as const, fileName: "doc.md", documentKey: "tab-1", docText: "x" };

  it("the same document keeps the address letter for letter", () => {
    expect(imageAddressForDrop({ ...payload, address: "foto%20de%20teste.png" }, same)).toBe("foto%20de%20teste.png");
  });
  it("two documents with the same name in different folders are not the same one", () => {
    expect(imageAddressForDrop(payload, { ...same, documentKey: "tab-2" })).toBeNull();
    expect(imageAddressForDrop(payload, { ...same, documentKey: null, fileName: "doc.md" })).toBeNull();
  });
  it("a web address goes in any document", () => {
    expect(imageAddressForDrop(
      { ...payload, address: "https://x.test/foto de teste.png" },
      { kind: "asciidoc", fileName: "other.adoc", documentKey: "tab-2", documentPath: "other/y.adoc", documentRootId: "two", docText: "" },
    )).toBe("https://x.test/foto de teste.png");
  });
  it("another document of the same open folder gets the relative path", () => {
    expect(imageAddressForDrop(payload, {
      kind: "markdown", fileName: "y.md", documentKey: "tab-2", documentPath: "other/y.md", documentRootId: "one", docText: "",
    })).toBe("../docs/foto.png");
    expect(imageAddressForDrop(payload, {
      kind: "markdown", fileName: "y.md", documentKey: "tab-2", documentPath: "docs/y.md", documentRootId: "one", docText: "",
    })).toBe("foto.png");
  });
  it("a name made from the path of a file is encoded once, in the relative path", () => {
    expect(imageAddressForDrop(
      { ...payload, address: "foto%20de%20teste.png" },
      { kind: "markdown", fileName: "y.md", documentKey: "tab-2", documentPath: "other/y.md", documentRootId: "one", docText: "" },
    )).toBe("../docs/foto%20de%20teste.png");
    expect(imageAddressForDrop(
      { ...payload, address: "a%23b%3Fc.png" },
      { kind: "markdown", fileName: "y.md", documentKey: "tab-2", documentPath: "other/y.md", documentRootId: "one", docText: "" },
    )).toBe("../docs/a%23b%3Fc.png");
  });
  it("another open folder writes nothing", () => {
    expect(imageAddressForDrop(payload, {
      kind: "markdown", fileName: "y.md", documentKey: "tab-2", documentPath: "other/y.md", documentRootId: "two", docText: "",
    })).toBeNull();
  });
  it("another document without the target folder writes nothing", () => {
    expect(imageAddressForDrop(payload, {
      kind: "markdown", fileName: "y.md", documentKey: "tab-2", docText: "",
    })).toBeNull();
  });
  it("AsciiDoc takes one imagesdir off the address of the same document", () => {
    expect(imageAddressForDrop(
      { ...payload, address: "imgs/foto.png", kind: "asciidoc", sourcePath: "docs/doc.adoc" },
      { kind: "asciidoc", fileName: "doc.adoc", documentKey: "tab-1", docText: ":imagesdir: imgs\n" },
    )).toBe("foto.png");
    expect(imageAddressForDrop(
      { ...payload, address: "./foto.png", kind: "asciidoc", sourcePath: "docs/doc.adoc" },
      { kind: "asciidoc", fileName: "doc.adoc", documentKey: "tab-1", docText: ":imagesdir: .\n" },
    )).toBe("foto.png");
  });
  it("AsciiDoc in another document writes without the target's imagesdir", () => {
    expect(imageAddressForDrop(
      { ...payload, address: "imgs/foto.png", kind: "asciidoc", sourcePath: "docs/doc.adoc" },
      { kind: "asciidoc", fileName: "y.adoc", documentKey: "tab-2", documentPath: "other/y.adoc", documentRootId: "one", docText: ":imagesdir: imgs\n" },
    )).toBe("../../docs/imgs/foto.png");
  });
});

describe("the text the drop writes shows the same file", () => {
  const names = [
    "foto de teste.png", "100%.png", "a#b.png", "a?b.png", "foto (1).png", "a[b].png",
    "gráfico.png", 'foto "x".png', "50%desconto natal.png",
  ];
  // The file the preview shows for the written text: the `src` the real
  // converter gives, read back as a name. A `#` or a `?` of the name is
  // part of it here — unlike `imagePath`, which reads them as a query.
  const filePathOf = async (html: string, docPath: string) => {
    const src = /<img[^>]*src="([^"]*)"/.exec(html)?.[1];
    expect(src).toBeDefined();
    const raw = src!.replaceAll("&amp;", "&");
    if (raw.startsWith("/")) return decodeNameList(raw.slice(1));
    const parts = docPath.split("/").slice(0, -1);
    for (const part of raw.split("/")) {
      if (part === "..") parts.pop();
      else if (part !== "" && part !== ".") parts.push(decodeName(part));
    }
    return parts.join("/");
  };
  const LETTER = /%[0-7][\da-f]|%[cd][\da-f]%[89ab][\da-f]|%e[\da-f](?:%[89ab][\da-f]){2}|%f[0-7](?:%[89ab][\da-f]){3}/gi;
  const decodeName = (part: string) => part.replace(LETTER, (letter) => {
    try { return decodeURIComponent(letter); } catch { return letter; }
  });
  const decodeNameList = (path: string) => path.split("/").map(decodeName).join("/");

  it.each(names)("Markdown: %s", async (name) => {
    const docPath = "docs/doc.md";
    const text = formatImageText("markdown", name, "alt");
    const { html } = await convertMarkdown({ filePath: docPath, fileContent: `${text}\n`, ...read });
    expect(await filePathOf(html, docPath)).toBe(`docs/${name}`);
  });

  it.each(names)("AsciiDoc block: %s", async (name) => {
    const docPath = "docs/doc.adoc";
    const text = formatImageText("asciidoc", name, "alt");
    const { html } = await convertAdoc({ filePath: docPath, fileContent: `${text}\n`, ...read });
    expect(await filePathOf(html, docPath)).toBe(`docs/${name}`);
  });

  it.each(names)("AsciiDoc inline: %s", async (name) => {
    const docPath = "docs/doc.adoc";
    const text = formatImageText("asciidoc", name, "alt", "inline");
    const { html } = await convertAdoc({ filePath: docPath, fileContent: `see ${text} here.\n`, ...read });
    expect(await filePathOf(html, docPath)).toBe(`docs/${name}`);
  });

  it.each(["photo, 2026", 'the "old" house', "a=b", "x] y", "a \\ b", "[1] one", "x\\", "a, x\\", "x\\\\", "x]\\", 'x\\" y', "a = \\\\", "x&#92;", "&copy; 2026", "a & b"])("the text of the image is read back whole: %s", async (alt) => {
    const shown = (html: string) => new DOMParser().parseFromString(html, "text/html").querySelector("img")!;
    const one = { fileContent: `${formatImageText("markdown", "a.png", alt)}\n`, filePath: "a.md", ...read };
    expect(shown((await convertMarkdown(one)).html).alt).toBe(alt);
    for (const text of [formatImageText("asciidoc", "a.png", alt), `see ${formatImageText("asciidoc", "a.png", alt, "inline")} here`]) {
      const img = shown((await convertAdoc({ filePath: "a.adoc", fileContent: `${text}\n`, ...read })).html);
      expect([img.alt, img.getAttribute("width")]).toEqual([alt, null]);
    }
  });

  // The `src` that the converter gives is what the drag has. Null: nothing is written.
  const DIRS = [
    "imgs", "imgs/", "./imgs", ".", "./", "{docdir}", "{docdir}/", "{docdir}/imgs", "{docdir}/imgs/", "imgs//",
    "{docdir}/./imgs", "imgs/../pics", "../imgs", "{docdir}/../imgs", "imgs/sub",
  ];
  const IMAGES = ["foto%20a.png", "sub/foto.png", "../foto.png", "../../top.png"];
  const show = async (docPath: string, dir: string, line: string) =>
    (await convertAdoc({ filePath: docPath, fileContent: `:imagesdir: ${dir}\n\n${line}\n`, ...read })).html;
  const drop = async (from: string, to: string, dir: string, image: string) => {
    const before = await show(from, dir, `image::${image}[]`);
    const address = /<img[^>]*src="([^"]*)"/.exec(before)![1]!;
    const written = imageAddressForDrop(
      { address, alt: "", sourcePath: from, sourceRootId: "one", sourceTabId: from, kind: "asciidoc" },
      { kind: "asciidoc", fileName: "doc.adoc", documentKey: to, documentPath: to, documentRootId: "one", docText: `:imagesdir: ${dir}\n` },
    );
    return { written, wanted: await filePathOf(before, from), shown: written === null ? null : await filePathOf(await show(to, dir, formatImageText("asciidoc", written, "")), to) };
  };
  it.each([...DIRS, "/imgs", "/imgs/", "a:b"])("AsciiDoc with the imagesdir %s: the drop in the same document shows the same file", async (dir) => {
    const none: string[] = [];
    for (const image of IMAGES) {
      const { written, wanted, shown } = await drop("a/b/c/doc.adoc", "a/b/c/doc.adoc", dir, image);
      if (written === null) none.push(`${dir} ${image}`);
      else expect([image, shown]).toEqual([image, wanted]);
    }
    // The preview takes `{docdir}/../imgs` for `imgs`: from there the folder is not known.
    expect(none).toEqual(dir === "{docdir}/../imgs" ? IMAGES.slice(0, 3).map((image) => `${dir} ${image}`) : []);
  });
  it.each(DIRS)("AsciiDoc with the imagesdir %s: the drop in another document shows the same file", async (dir) => {
    for (const image of IMAGES) {
      for (const to of ["a/b/c/other.adoc", "a/b/d/other.adoc", "x/y/z/other.adoc", "a/other.adoc"]) {
        const { wanted, shown } = await drop("a/b/c/doc.adoc", to, dir, image);
        expect([image, to, shown]).toEqual([image, to, wanted]);
      }
    }
  });
  it.each(["/imgs", "a:b", "{assets}"])("the imagesdir %s writes nothing in another document", async (dir) => {
    expect((await drop("a/b/c/doc.adoc", "a/b/d/other.adoc", dir, "foto.png")).written).toBeNull();
  });

  it("an imagesdir made of another attribute writes nothing, but an address from the root stays", () => {
    const drop = (address: string) => imageAddressForDrop(
      { address, alt: "", sourcePath: "docs/doc.adoc", sourceRootId: "one", sourceTabId: "tab-1", kind: "asciidoc" },
      { kind: "asciidoc", fileName: "doc.adoc", documentKey: "tab-1", docText: ":assets: imgs\n:imagesdir: {assets}\n" },
    );
    expect([drop("imgs/a.png"), drop("/other/a.png")]).toEqual([null, "/other/a.png"]);
  });

  it("AsciiDoc with imagesdir: the written text does not double it", async () => {
    const docPath = "docs/doc.adoc";
    const text = formatImageText("asciidoc", "foto de teste.png", "alt");
    const { html } = await convertAdoc({
      filePath: docPath,
      fileContent: `:imagesdir: imgs\n\n${text}\n`,
      ...read,
    });
    expect(await filePathOf(html, docPath)).toBe("docs/imgs/foto de teste.png");
  });
});
