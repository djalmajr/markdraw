import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mockConvertFileSrc } from "@tauri-apps/api/mocks";
import { createRoot, flush } from "solid-js";
import { convertAdoc } from "@markdraw/core/asciidoc.ts";
import { convertMarkdown } from "@markdraw/core/markdown.ts";
import type { FSEntry } from "@markdraw/core/types.ts";
import { createPaneManager } from "@markdraw/ui/composables/create-pane-manager.ts";
import type { PaneStore } from "@markdraw/ui/composables/create-pane-store.ts";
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

  it("gives none for an address with a scheme, a pane with no file or a folder that is not open", () => {
    const { left, right } = twoPanes();
    open(left, "x.md", "one");
    expect(imageAddress("https://x.test/a.png", left, roots)).toBeNull();
    expect(imageAddress("a.png", left, new Map())).toBeNull();
    expect(imageAddress("a.png", right, roots)).toBeNull();
  });
});
