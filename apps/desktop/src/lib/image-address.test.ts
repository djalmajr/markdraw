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
import { imagePath } from "@markdraw/core/image-address.ts";
import { imageAddress } from "./image-address.ts";
import { routeMediaAsset } from "./media-asset.ts";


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
