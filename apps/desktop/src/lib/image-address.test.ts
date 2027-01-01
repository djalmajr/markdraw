import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mockConvertFileSrc } from "@tauri-apps/api/mocks";
import { createRoot, flush } from "solid-js";
import { convertAdoc } from "@markdraw/core/asciidoc.ts";
import { convertMarkdown } from "@markdraw/core/markdown.ts";
import type { FSEntry } from "@markdraw/core/types.ts";
import { createPaneManager } from "@markdraw/ui/composables/create-pane-manager.ts";
import type { PaneStore } from "@markdraw/ui/composables/create-pane-store.ts";
import { routeMediaAsset } from "./media-asset.ts";
import { imageAddress, imagePath } from "./image-address.ts";

describe("imagePath", () => {
  it.each([
    ["a plain name", "foto.png", "docs/foto.png"],
    ["an encoded space", "foto%20de%20teste.png", "docs/foto de teste.png"],
    ["a space as it is", "foto de teste.png", "docs/foto de teste.png"],
    ["uppercase escapes", "gr%C3%A1fico.png", "docs/gr\u00e1fico.png"],
    ["lowercase escapes", "gr%c3%a1fico.png", "docs/gr\u00e1fico.png"],
    ["an accent of two code points, encoded", "gra%CC%81fico.png", "docs/gra\u0301fico.png"],
    ["an accent of one code point, as it is", "gr\u00e1fico.png", "docs/gr\u00e1fico.png"],
    ["an accent of two code points, as it is", "gra\u0301fico.png", "docs/gra\u0301fico.png"],
    ["parentheses", "foto%20(1).png", "docs/foto (1).png"],
    ["an ampersand", "a&b.png", "docs/a&b.png"],
    ["a plus, which is no space", "a+b.png", "docs/a+b.png"],
    ["an encoded plus", "a%2Bb.png", "docs/a+b.png"],
    ["an encoded number sign", "a%23b.png", "docs/a#b.png"],
    ["an encoded question mark", "a%3Fb.png", "docs/a?b.png"],
    ["an encoded percent sign", "100%25.png", "docs/100%.png"],
    ["a name that has %20 in it", "a%2520b.png", "docs/a%20b.png"],
    ["a percent sign alone", "100%.png", "docs/100%.png"],
    ["half an escape", "50%2", "docs/50%2"],
    ["a percent sign alone beside an escape", "foto%20100%.png", "docs/foto 100%.png"],
    ["an escape that is no text", "caf%E9.png", "docs/caf%E9.png"],
    ["a query", "foto.png?v=2", "docs/foto.png"],
    ["a fragment", "foto.svg#part", "docs/foto.svg"],
    ["a query with a slash and a fragment", "foto.svg?a=/../b#c/d", "docs/foto.svg"],
    ["a folder with a space", "minhas%20fotos/a.png", "docs/minhas fotos/a.png"],
    ["the same folder", "./a.png", "docs/a.png"],
    ["the folder above", "../img%20s/a.png", "img s/a.png"],
    ["more steps up than there are folders", "../../../a.png", "a.png"],
    ["the open folder", "/img%20s/a.png", "img s/a.png"],
    ["the open folder, with a step up", "/../a.png", "../a.png"],
    ["a Windows separator as it is", "img\\a.png", "docs/img\\a.png"],
  ])("%s: %s", (_case, address, path) => {
    expect(imagePath(address, "docs/a b.md")).toBe(path);
  });

  it("starts at the open folder for a document that is there", () => {
    expect(imagePath("foto%20a.png", "doc.md")).toBe("foto a.png");
  });

  it.each([
    "..%2F..%2Fa.png",
    "..%2f..%2fa.png",
    "..%5C..%5Ca.png",
    "%2e%2e%5c%2E%2E%5ca.png",
    "%2e%2e\\%2e%2e\\a.png",
    "a\\%2e%2e\\b.png",
    "a%2Fb%20c.png",
    "a%5Cb.png",
    "a%00.png",
  ])("an escape makes no separator: %s stays one name", (address) => {
    expect(imagePath(address, "docs/a.md")).toBe(`docs/${address}`);
    expect(imagePath(`/${address}`, "docs/a.md")).toBe(address);
  });

  it.each(["%2e%2e/a.png", "%2E./a.png", "..%20/a.png", ".%2e%20./a.png"])("an escape makes no step up: %s", (address) => {
    expect(imagePath(address, "docs/a.md")).toBe(`docs/${address}`);
    expect(imagePath(`/${address}`, "docs/a.md")).toBe(address);
  });

  it.each(["", "?v=1", "#part", "https://x.test/a%20b.png", "HTTP://x.test/a.png", "data:image/png;base64,AA==", "file:///a%20b.png", "asset://localhost/%2Fa.png"])(
    "leaves %p as it is",
    (address) => {
      expect(imagePath(address, "docs/a.md")).toBeNull();
    },
  );
});

/** What the person writes in each language, and the file that it shows. */
describe("the images of a converted document", () => {
  const readFile = async () => null;
  const pathOf = async (html: string) => {
    let src: string | null = null;
    // The parser gives the text of the attribute, without its entities.
    await new HTMLRewriter().on("img", { element: (el) => { src = el.getAttribute("src"); } }).transform(new Response(html)).text();
    return src === null ? null : imagePath((src as string).replaceAll("&amp;", "&"), "notas/doc.md");
  };

  it.each([
    ["![a](foto%20de%20teste.png)", "foto de teste.png"],
    ["![a](<foto de teste.png>)", "foto de teste.png"],
    ["![a](gráfico.png)", "gráfico.png"],
    ["![a](foto(1).png)", "foto(1).png"],
    ["![a](<foto (1).png>)", "foto (1).png"],
    ["![a](100%.png)", "100%.png"],
    ["![a](<foto 100%.png>)", "foto 100%.png"],
    ["![a](<50%desconto natal.png>)", "50%desconto natal.png"],
    ["![a](<50%café.png>)", "50%café.png"],
    ["![a](<foto – 1.png>)", "foto – 1.png"],
    ["![a](<praia 🏖 50%f0.png>)", "praia 🏖 50%f0.png"],
    ["![a](a%2520b.png)", "a%20b.png"],
    ["![a](a%23b.png)", "a#b.png"],
    ["![a](a&b.png)", "a&b.png"],
    ["![a](a+b.png)", "a+b.png"],
    ['<img src="foto de teste.png">', "foto de teste.png"],
    ['<img src="foto%20de%20teste.png">', "foto de teste.png"],
    ['<img src="gráfico.png">', "gráfico.png"],
    ['<img src="foto (1).png">', "foto (1).png"],
    ['<img src="100%.png">', "100%.png"],
    ['<img src="a%23b.png">', "a#b.png"],
    ['<img src="a&amp;b.png">', "a&b.png"],
  ])("Markdown %s", async (fileContent, name) => {
    const { html } = await convertMarkdown({ filePath: "notas/doc.md", fileContent, readFile });
    expect(await pathOf(html)).toBe(`notas/${name}`);
  });

  it.each([
    ["foto de teste.png", "foto de teste.png"],
    ["foto%20de%20teste.png", "foto de teste.png"],
    ["gráfico.png", "gráfico.png"],
    ["foto (1).png", "foto (1).png"],
    ["100%.png", "100%.png"],
    ["foto 100%.png", "foto 100%.png"],
    ["50%desconto natal.png", "50%desconto natal.png"],
    ["50%café.png", "50%café.png"],
    ["a%23b.png", "a#b.png"],
    ["a&b.png", "a&b.png"],
    ["a+b.png", "a+b.png"],
  ])("AsciiDoc %s, as a block and in a line", async (target, name) => {
    for (const fileContent of [`image::${target}[]\n`, `Veja image:${target}[] aqui.\n`]) {
      const { html } = await convertAdoc({ filePath: "notas/doc.adoc", fileContent, readFile });
      expect(await pathOf(html)).toBe(`notas/${name}`);
    }
  });
});

describe("imageAddress", () => {
  const scope = globalThis as unknown as Record<string, unknown>;
  const navigatorBefore = Object.getOwnPropertyDescriptor(globalThis, "navigator")!;
  const windowBefore = Object.getOwnPropertyDescriptor(globalThis, "window");
  const storageBefore = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  let dispose = () => {};

  const system = (platform: string, name: string) => {
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { platform } });
    mockConvertFileSrc(name);
  };
  beforeEach(() => {
    const kept = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => kept.get(key) ?? null,
        setItem: (key: string, value: string) => { kept.set(key, value); },
        removeItem: (key: string) => { kept.delete(key); },
      },
    });
    Object.defineProperty(globalThis, "window", { configurable: true, value: globalThis });
    system("Linux x86_64", "linux");
  });
  afterEach(() => {
    dispose();
    delete scope.__TAURI_INTERNALS__;
    Object.defineProperty(globalThis, "navigator", navigatorBefore);
    if (windowBefore) Object.defineProperty(globalThis, "window", windowBefore);
    else delete scope.window;
    if (storageBefore) Object.defineProperty(globalThis, "localStorage", storageBefore);
    else delete scope.localStorage;
  });

  const open = (pane: PaneStore, path: string, rootId: string) => {
    const entry: FSEntry = { kind: "file", name: path.split("/").at(-1)!, path };
    pane.tabs.openTab(entry, rootId);
    pane.setSelectedFile(entry);
    pane.setSelectedRootId(rootId);
    flush();
  };
  const twoPanes = () => {
    const manager = createRoot((stop) => {
      dispose = stop;
      return createPaneManager();
    });
    manager.splitFromActive();
    flush();
    const [left, right] = manager.panes() as [PaneStore, PaneStore];
    return { left, right, manager };
  };
  const roots = new Map([["one", "/home/u/um"], ["two", "/home/u/dois"]]);

  it("starts at the document of the pane that shows it, whichever pane has the focus", () => {
    const { left, right, manager } = twoPanes();
    open(left, "a/x.md", "one");
    open(right, "b c/y.md", "two");
    for (const active of [0, 1]) {
      manager.setActivePane(active);
      flush();
      expect(manager.activePaneIndex()).toBe(active);
      expect(imageAddress("foto%20a.png", left, roots)).toBe("asset://localhost/%2Fhome%2Fu%2Fum%2Fa%2Ffoto%20a.png");
      expect(imageAddress("foto%20a.png", right, roots)).toBe("asset://localhost/%2Fhome%2Fu%2Fdois%2Fb%20c%2Ffoto%20a.png");
    }
  });

  it("starts at the folder of the document, not at the one selected in the tree", () => {
    const { left } = twoPanes();
    open(left, "x.md", "one");
    left.setSelectedRootId("two");
    flush();
    expect(imageAddress("a.png", left, roots)).toBe("asset://localhost/%2Fhome%2Fu%2Fum%2Fa.png");
  });

  it("encodes the name once, in an open folder of Windows", () => {
    system("Win32", "windows");
    const { left } = twoPanes();
    open(left, "docs/x.md", "win");
    expect(imageAddress("gr%C3%A1fico%201.png", left, new Map([["win", "C:\\Meus docs"]])))
      .toBe("http://asset.page.localhost/C%3A%5CMeus%20docs%2Fdocs%2Fgr%C3%A1fico%201.png");
  });

  it.each([
    ["![a](img\\a.png)", "docs/img/a.png"],
    ["![a](..\\img\\a%201.png)", "img/a 1.png"],
    ["![a](\\img\\a.png)", "img/a.png"],
    ["image::img\\a.png[]", "docs/img/a.png"],
    ["![a](50%5c.png)", "docs/50%5c.png"],
    ["![a](.assets\\a.png)", "docs/.assets/a.png"],
    // The language takes the bar before a sign: the guide says so.
    ["![a](img\\_a.png)", "docs/img_a.png"],
  ])("on Windows %s is the file %s", async (source, file) => {
    system("Win32", "windows");
    const { left } = twoPanes();
    open(left, "docs/x.md", "win");
    const { html } = source.startsWith("image::")
      ? await convertAdoc({ filePath: "docs/x.adoc", fileContent: source, readFile: async () => null })
      : await convertMarkdown({ filePath: "docs/x.md", fileContent: source, readFile: async () => null });
    const address = imageAddress(/<img[^>]*src="([^"]*)"/.exec(html)![1]!, left, new Map([["win", "C:/w"]]))!;
    expect(decodeURIComponent(new URL(address).pathname.slice(1))).toBe(`C:/w/${file}`);
  });

  it.each([
    ["\\\\server\\a.png", "/server/a.png"],
    ["%5C%5Cserver%5Ca.png", "/server/a.png"],
    ["..\\..\\..\\a.png", "a.png"],
    ["a\\%2e%2e\\..%2f\\b.png", "docs/a/%2e%2e/..%2f/b.png"],
  ])("on Windows %s stays in the folder that is open, as with the slash", (address, path) => {
    system("Win32", "windows");
    expect(imagePath(address, "docs/x.md")).toBe(path);
    expect(imagePath(address.replace(/\\|%5C/g, "/"), "docs/x.md")).toBe(path);
  });

  it("gives none for an address with a scheme, a pane with no file or a folder that is not open", () => {
    const { left, right } = twoPanes();
    open(left, "x.md", "one");
    expect(imageAddress("https://x.test/a.png", left, roots)).toBeNull();
    expect(imageAddress("a.png", left, new Map())).toBeNull();
    expect(imageAddress("a.png", right, roots)).toBeNull();
  });
});

/** L3: an image of a dot folder never goes through `asset:`, which refuses dot
 *  components, but through the confined read of `read_file_bytes_confined`. */
describe("images in dot folders", () => {
  const base = join(import.meta.dir, "../../../../.tmp/rare-links");
  const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 42]);
  let root = "";
  beforeEach(() => {
    mkdirSync(base, { recursive: true });
    root = mkdtempSync(join(base, "dot-img-"));
    mkdirSync(join(root, ".assets"), { recursive: true });
    mkdirSync(join(root, "notes/.img"), { recursive: true });
    writeFileSync(join(root, ".assets/a.png"), bytes);
    writeFileSync(join(root, "notes/.img/a.png"), bytes);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it.each([
    [".assets/a.png", "doc.md", ".assets/a.png"],
    [".img/a.png", "notes/doc.md", "notes/.img/a.png"],
    ["/.assets/a.png", "notes/doc.md", ".assets/a.png"],
  ])("%s in %s reads the confined bytes of %s", async (address, documentPath, relative) => {
    const path = imagePath(address, documentPath);
    expect(path).toBe(relative);
    const calls: { command: string; args: Record<string, unknown> }[] = [];
    const converted: string[] = [];
    const route = routeMediaAsset(root, path!, {
      convertFileSrc: (p) => { converted.push(p); return `asset://localhost/${p}`; },
      invoke: (async (command: string, args: Record<string, unknown>) => {
        calls.push({ command, args });
        return new Uint8Array(readFileSync(join(root, relative)));
      }) as never,
    });
    expect(route.kind).toBe("blob");
    if (route.kind !== "blob") throw new Error("unreachable");
    const blob = await route.load();
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes);
    expect(calls).toEqual([{ command: "read_file_bytes_confined", args: { root, relativePath: relative } }]);
    expect(converted).toEqual([]);
  });
});

/** L4: a `:` or `\` in a name, or a text like `50%5c.png` / `50%2f.png`, is a
 *  real file on Linux and Mac. The oracle is the bytes of the file that the
 *  address (decoded once, as `local_files.rs` does) actually reads. */
describe("images with rare names (L4)", () => {
  const base = join(import.meta.dir, "../../../../.tmp/rare-links");
  const scope = globalThis as unknown as Record<string, unknown>;
  const navigatorBefore = Object.getOwnPropertyDescriptor(globalThis, "navigator")!;
  const windowBefore = scope.window;
  const storageBefore = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  let root = "";
  let dispose = () => {};
  beforeEach(() => {
    mkdirSync(base, { recursive: true });
    root = mkdtempSync(join(base, "rare-"));
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { platform: "Linux x86_64" } });
    const kept = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => kept.get(key) ?? null,
        setItem: (key: string, value: string) => { kept.set(key, value); },
        removeItem: (key: string) => { kept.delete(key); },
      },
    });
    scope.window = globalThis;
    mockConvertFileSrc("linux");
  });
  afterEach(() => {
    dispose();
    delete scope.__TAURI_INTERNALS__;
    scope.window = windowBefore;
    Object.defineProperty(globalThis, "navigator", navigatorBefore);
    if (storageBefore) Object.defineProperty(globalThis, "localStorage", storageBefore);
    else delete scope.localStorage;
    rmSync(root, { recursive: true, force: true });
  });
  const paneWith = (relativeDoc: string) => {
    const manager = createRoot((stop) => { dispose = stop; return createPaneManager(); });
    const pane = manager.panes()[0]!;
    const entry: FSEntry = { kind: "file", name: relativeDoc.split("/").at(-1)!, path: relativeDoc };
    pane.tabs.openTab(entry, "one");
    pane.setSelectedFile(entry);
    pane.setSelectedRootId("one");
    flush();
    return pane;
  };
  /** The path that `local_files.rs` gets from an `asset:` address (one decode). */
  const fileOf = (address: string) => {
    const { pathname, protocol, host } = new URL(address);
    expect([protocol, host]).toEqual(["asset:", "localhost"]);
    return decodeURIComponent(pathname.slice(1));
  };

  it.each([
    ["![a](a:b.png)", "a:b.png", "colon"],
    ["![a](<a:b.png>)", "a:b.png", "colon"],
    ["![a](50%5c.png)", "50%5c.png", "percent-5c"],
    ["![a](50%2f.png)", "50%2f.png", "percent-2f"],
    ["image::a\\b.png[]", "a\\b.png", "backslash"],
  ])("%s reads the real file %s", async (source, name, content) => {
    mkdirSync(join(root, "docs"), { recursive: true });
    writeFileSync(join(root, "docs", name), content);
    const html = source.startsWith("image::")
      ? (await convertAdoc({ filePath: "docs/doc.adoc", fileContent: source, readFile: async () => null })).html
      : (await convertMarkdown({ filePath: "docs/doc.md", fileContent: source, readFile: async () => null })).html;
    const attr = /<img[^>]*src="([^"]*)"/.exec(html)?.[1]!.replaceAll("&amp;", "&")!;
    const address = imageAddress(attr, paneWith("docs/doc.md"), new Map([["one", root]]));
    expect(address).not.toBeNull();
    const file = fileOf(address!);
    expect(file).toBe(`${root}/docs/${name}`);
    expect(readFileSync(file, "utf8")).toBe(content);
  });

  it.each(["..%2F..%2Fa.png", "C:secret.png", "C:/secret.png", "c:/secret.png"])(
    "%s never leaves the open folder",
    (address) => {
      mkdirSync(join(root, "docs"), { recursive: true });
      writeFileSync(join(root, "outside.png"), "outside");
      writeFileSync(join(root, "docs", "..%2F..%2Fa.png"), "encoded-inside");
      const pane = paneWith("docs/doc.md");
      const resolved = imageAddress(address, pane, new Map([["one", root]]));
      if (resolved === null) return;
      const file = fileOf(resolved);
      expect(file.startsWith(`${root}/`)).toBe(true);
      expect(readFileSync(file, "utf8")).not.toBe("outside");
    },
  );
});
