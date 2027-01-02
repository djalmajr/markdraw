// MRK-436: an image dragged from the preview is written as the document
// has it, never as the app loads it. The real Preview and Editor handlers.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { convertAdoc } from "@markdraw/core/asciidoc.ts";
import { convertMarkdown } from "@markdraw/core/markdown.ts";
import { switchLocale } from "@markdraw/i18n/solid";
import { Preview } from "./preview.tsx";
import { Editor, type EditorApi } from "./editor.tsx";
import { encodePreviewImageDrag, IMAGE_DRAG_TYPE, type PreviewImageDrag } from "../lib/image-drag.ts";

const read = { readFile: async () => null };
const markdown = async (fileContent: string) => (await convertMarkdown({ filePath: "docs/doc.md", fileContent, ...read })).html;
const adoc = async (fileContent: string) => (await convertAdoc({ filePath: "docs/doc.adoc", fileContent, ...read })).html;

const resolveImageSrc = (src: string) =>
  /^[a-z][a-z0-9+.-]*:/i.test(src) ? null : src.startsWith(".") ? `blob:markdraw/${encodeURIComponent(src)}` : `asset://localhost/folder/${src}`;

const previewDefaults = {
  frontmatter: null, loading: false, searchOpen: false, syncScrollActive: false, syncScrollTargetRatio: null,
  syncScrollTargetVersion: 0, wrapTables: false, findTrigger: 0, pendingFragment: null, tocVisible: false,
  onFragmentHandled: () => {}, onNavigate: () => {}, onScrollRatioChange: () => {},
  onSearchOpenChange: () => {}, onTocChange: () => {},
  currentFilePath: "docs/doc.md", currentTabId: "tab-1", currentRootId: "one",
};

beforeEach(() => switchLocale("en"));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** A DataTransfer the handlers can read and write, as the unit tests give
 *  it to the real handlers: happy-dom has no real drag. */
class FakeDataTransfer {
  private store = new Map<string, string>();
  setData(type: string, value: string) { this.store.set(type, value); }
  getData(type: string) {
    const wanted = type.toLowerCase() === "text" ? "text/plain" : type.toLowerCase();
    for (const [key, value] of this.store) if (key.toLowerCase() === wanted) return value;
    return "";
  }
  get types() { return [...this.store.keys()]; }
  get values() { return new Map(this.store); }
}

function dragStart(img: Element): FakeDataTransfer {
  const dt = new FakeDataTransfer();
  const event = new Event("dragstart", { bubbles: true, cancelable: true }) as DragEvent;
  (event as unknown as { dataTransfer: FakeDataTransfer }).dataTransfer = dt;
  img.dispatchEvent(event);
  return dt;
}

const showPreview = async (html: string, currentFilePath = "docs/doc.md") => {
  const { container } = render(() => (
    <Preview {...previewDefaults} currentFilePath={currentFilePath} html={html} resolveImageSrc={resolveImageSrc} />
  ));
  await waitFor(() => expect(container.querySelector("article")!.textContent).toContain("the end"));
  return container.querySelector("article")!;
};

describe("dragging an image of the preview", () => {
  it("carries the address of the document, never the one of the app, in every type", async () => {
    const article = await showPreview(await markdown("![a foto](<foto de teste.png>)\n\nthe end"));
    const img = article.querySelector("img")!;
    expect(img.getAttribute("src")).toBe("asset://localhost/folder/foto%20de%20teste.png");
    const dt = dragStart(img);
    expect(dt.getData(IMAGE_DRAG_TYPE)).toBe(JSON.stringify({
      address: "foto%20de%20teste.png", alt: "a foto", sourcePath: "docs/doc.md",
      sourceRootId: "one", sourceTabId: "tab-1", kind: "markdown",
    }));
    expect(dt.getData("text/plain")).toBe("![a foto](foto%20de%20teste.png)");
    expect(dt.getData("text/html")).toBe('<img src="foto%20de%20teste.png" alt="a foto">');
    expect(dt.getData("text/uri-list")).toBe("");
    expect([...dt.values.values()].join("\n")).not.toMatch(/asset:|blob:/);
  });

  it("also in a file that has just opened, when the preview was empty until its text came", async () => {
    const pages = { one: await markdown("![one](one.png)\n\nthe end"), two: await markdown("![two](two.png)\n\nthe end") };
    const [shown, setShown] = createSignal<{ html: string; path: string }>({ html: "", path: "docs/one.md" });
    const { container } = render(() => (
      <Preview {...previewDefaults} currentFilePath={shown().path} html={shown().html} resolveImageSrc={resolveImageSrc} />
    ));
    for (const name of ["one", "two", "one"] as const) {
      setShown({ html: "", path: `docs/${name}.md` });
      await waitFor(() => expect(container.querySelector("article img")).toBeNull());
      setShown({ html: pages[name], path: `docs/${name}.md` });
      await waitFor(() => expect(container.querySelector(`article img[alt="${name}"]`)).not.toBeNull());
      const data = JSON.parse(dragStart(container.querySelector("article img")!).getData(IMAGE_DRAG_TYPE) || "null");
      expect(data).toMatchObject({ address: `${name}.png`, sourcePath: `docs/${name}.md` });
    }
  });

  it("is put in the drag once, also in an article that came back from another tab", async () => {
    const pages = { one: await markdown("![one](one.png)\n\nthe end"), two: await markdown("![two](two.png)\n\nthe end") };
    const [tab, setTab] = createSignal<{ id: "one" | "two"; version: number }>({ id: "one", version: 1 });
    const { container } = render(() => (
      <Preview {...previewDefaults} cacheTabs={[{ id: "one" }, { id: "two" }]} currentTabId={tab().id} tabActivationVersion={tab().version}
        currentFilePath={`docs/${tab().id}.md`} html={pages[tab().id]} resolveImageSrc={resolveImageSrc} />
    ));
    const image = (name: string) => container.querySelector(`article img[alt="${name}"]`);
    await waitFor(() => expect(image("one")).not.toBeNull());
    const first = image("one");
    for (const [at, id] of (["two", "one", "two", "one"] as const).entries()) {
      setTab({ id, version: at + 2 });
      await waitFor(() => expect(image(id)).not.toBeNull());
    }
    expect(image("one")).toBe(first);
    const put = vi.spyOn(FakeDataTransfer.prototype, "setData");
    expect(JSON.parse(dragStart(first!).getData(IMAGE_DRAG_TYPE))).toMatchObject({ address: "one.png", sourceTabId: "one" });
    expect(put.mock.calls.filter(([type]) => type === IMAGE_DRAG_TYPE)).toHaveLength(1);
  });

  it("AsciiDoc carries the block form, and the imagesdir stays in the address", async () => {
    const article = await showPreview(await adoc(":imagesdir: imgs\n\nimage::a.png[um]\n\nthe end"), "docs/doc.adoc");
    const dt = dragStart(article.querySelector("img")!);
    expect(JSON.parse(dt.getData(IMAGE_DRAG_TYPE)).address).toBe("imgs/a.png");
    expect(dt.getData("text/plain")).toBe("image::imgs/a.png[um]");
  });

  it("an image of the internet carries its own address", async () => {
    const article = await showPreview(await markdown("![web](<https://x.test/foto de teste.png>)\n\nthe end"));
    const dt = dragStart(article.querySelector("img")!);
    expect(JSON.parse(dt.getData(IMAGE_DRAG_TYPE)).address).toBe("https://x.test/foto%20de%20teste.png");
    expect(dt.getData("text/uri-list")).toBe("https://x.test/foto%20de%20teste.png");
    expect(dt.getData("text/plain")).toBe("![web](https://x.test/foto%20de%20teste.png)");
  });

  it("an image in a dot folder, shown from a blob, still carries the document address", async () => {
    const article = await showPreview(await markdown("![dot](.assets/a.png)\n\nthe end"));
    expect(article.querySelector("img")!.getAttribute("src")!.startsWith("blob:")).toBe(true);
    const dt = dragStart(article.querySelector("img")!);
    expect(JSON.parse(dt.getData(IMAGE_DRAG_TYPE)).address).toBe(".assets/a.png");
    expect([...dt.values.values()].join("\n")).not.toContain("blob:");
  });

  it("an image inside a link carries the document address too", async () => {
    const article = await showPreview(await markdown("[![alt](foto.png)](https://x.test/)\n\nthe end"));
    const dt = dragStart(article.querySelector("img")!);
    expect(JSON.parse(dt.getData(IMAGE_DRAG_TYPE)).address).toBe("foto.png");
  });

  it("an image that did not load puts nothing in the drag", async () => {
    const article = await showPreview(`<img alt="broken" src="asset://localhost/%2Fhome%2Fme%2Fa.png"><p>the end</p>`);
    expect(article.querySelector("img")!.getAttribute("src")).toBe("data:,");
    const dt = dragStart(article.querySelector("img")!);
    expect([...dt.values.values()]).toEqual(["", "", "", ""]);
  });

  it("a drag that does not start on an image touches nothing", async () => {
    const article = await showPreview(await markdown("![alt](foto.png)\n\nthe end"));
    const dt = dragStart(article.querySelector("p")!);
    expect(dt.values.size).toBe(0);
  });

  it("a drag starting on the link around an image carries the image", async () => {
    const article = await showPreview(await markdown("[![alt](foto.png)](https://x.test/)\n\nthe end"));
    const link = article.querySelector("a")!;
    expect(link.getAttribute("href")).toBe("https://x.test/");
    const dt = dragStart(link);
    expect(JSON.parse(dt.getData(IMAGE_DRAG_TYPE)).address).toBe("foto.png");
    expect(dt.getData("text/html")).toBe('<img src="foto.png" alt="alt">');
  });

  it("a selection with several images and a sound: each has its own address, and none is of the app", async () => {
    const article = await showPreview(`<p>a <img src="data:image/png;base64,AA" alt="1"> <img src="two.png" alt="2"> <img src="three.png" alt="3">
      <audio src="asset://localhost/folder/s.mp3"></audio> z</p><p>the end</p>`);
    const p = article.querySelector("p")!;
    window.getSelection()!.setBaseAndExtent(p, 0, p, p.childNodes.length);
    const html = dragStart(p).getData("text/html");
    const shown = new DOMParser().parseFromString(html, "text/html");
    expect([...shown.querySelectorAll("img")].map((img) => [img.alt, img.getAttribute("src")])).toEqual([["1", "data:image/png;base64,AA"], ["2", "two.png"], ["3", "three.png"]]);
    expect(html).not.toMatch(/asset:|blob:/);
    window.getSelection()!.removeAllRanges();
  });

  it("a selection of text with an image puts the address of the document in its HTML", async () => {
    const article = await showPreview(await markdown("before ![alt](foto.png) after\n\nthe end"));
    const img = article.querySelector("img")!;
    expect(img.getAttribute("src")).toContain("asset:");
    const selection = window.getSelection()!;
    selection.setBaseAndExtent(article.firstChild!.firstChild!, 0, img.nextSibling!, 1);
    const dt = dragStart(article.firstChild!);
    expect(dt.getData("text/html")).toContain('src="foto.png"');
    expect(dt.getData("text/html")).not.toContain("asset:");
    // The other types are left as the browser puts them.
    expect(dt.getData("text/plain")).toBe("");
    expect(dt.getData(IMAGE_DRAG_TYPE)).toBe("");
    selection.removeAllRanges();
  });
});

function editorProps(overrides: Record<string, unknown> = {}) {
  return {
    content: "body",
    darkMode: false, findTrigger: 0, indentMode: "spaces" as const, indentSize: 2,
    redoTrigger: 0, searchOpen: false, showInvisibles: false, showLineNumbers: true,
    syncScrollActive: false, syncScrollTargetRatio: null, syncScrollTargetVersion: 0,
    undoTrigger: 0, wrapText: true,
    onChange: () => {}, onHistoryStateChange: () => {}, onScrollRatioChange: () => {},
    onSearchOpenChange: () => {},
    ...overrides,
  };
}

async function dropOn(container: HTMLElement, payload: PreviewImageDrag) {
  const dt = new FakeDataTransfer();
  dt.setData(IMAGE_DRAG_TYPE, encodePreviewImageDrag(payload));
  dt.setData("text/plain", "![alt](foto.png)");
  const event = new Event("drop", { bubbles: true, cancelable: true }) as DragEvent;
  (event as unknown as { dataTransfer: FakeDataTransfer }).dataTransfer = dt;
  (event as unknown as { clientX: number }).clientX = 0;
  (event as unknown as { clientY: number }).clientY = 0;
  container.querySelector(".cm-content")!.dispatchEvent(event);
  // CodeMirror runs a drop handler in a microtask when the view is busy.
  await new Promise((resolve) => setTimeout(resolve, 0));
  return dt;
}

describe("dropping an image of the preview on the editor", () => {
  const basePayload: PreviewImageDrag = {
    address: "foto.png", alt: "alt", sourcePath: "docs/doc.md",
    sourceRootId: "one", sourceTabId: "tab-1", kind: "markdown",
  };

  it("Markdown: writes the image of the same document, one undo takes it out", async () => {
    const changes: string[] = [];
    const [undoTrigger, setUndoTrigger] = createSignal(0);
    let api: EditorApi | undefined;
    const { container } = render(() => (
      <Editor {...editorProps({
        fileName: "doc.md", documentKey: "tab-1", undoTrigger: undoTrigger(),
        onChange: (value: string) => changes.push(value),
        onReady: (value: EditorApi) => { api = value; },
      })} />
    ));
    await waitFor(() => expect(api).toBeDefined());
    await dropOn(container, basePayload);
    expect(changes.at(-1)).toBe("![alt](foto.png)body");
    expect(api!.getCursorOffset()).toBe("![alt](foto.png)".length);
    setUndoTrigger(1);
    await waitFor(() => expect(changes.at(-1)).toBe("body"));
  });

  // The drop of the tests is at the start of the document.
  it.each([
    ["with nothing around it: the block form", "", "image::foto.png[alt]"],
    ["with an empty line after it: the block form", "\n\ntexto", "image::foto.png[alt]\n\ntexto"],
    ["next to a text: a part of it", "texto", "image:foto.png[alt]texto"],
    ["over a text: a part of it", "\ntexto", "image:foto.png[alt]\ntexto"],
  ])("AsciiDoc, %s, and the image shows", async (_, content, written) => {
    const changes: string[] = [];
    render(() => <Editor {...editorProps({
      content, fileName: "doc.adoc", documentKey: "tab-1",
      onChange: (value: string) => changes.push(value),
    })} />);
    await dropOn(document.body, { ...basePayload, address: "foto.png", sourcePath: "docs/doc.adoc", kind: "asciidoc" });
    expect(changes.at(-1)).toBe(written);
    expect(await adoc(written)).toMatch(/<img [^>]*src="foto\.png"/);
  });

  it("AsciiDoc: takes one imagesdir off the address of the same document", async () => {
    const changes: string[] = [];
    render(() => <Editor {...editorProps({
      content: "\n\n:imagesdir: imgs\n", fileName: "doc.adoc", documentKey: "tab-1",
      onChange: (value: string) => changes.push(value),
    })} />);
    await dropOn(document.body, { ...basePayload, address: "imgs/foto.png", sourcePath: "docs/doc.adoc", kind: "asciidoc" });
    expect(changes.at(-1)).toBe("image::foto.png[alt]\n\n:imagesdir: imgs\n");
  });

  it("another document of the same open folder gets the relative path", async () => {
    const changes: string[] = [];
    render(() => <Editor {...editorProps({
      content: "", fileName: "y.md", documentKey: "tab-2", documentPath: "other/y.md", documentRootId: "one",
      onChange: (value: string) => changes.push(value),
    })} />);
    await dropOn(document.body, basePayload);
    expect(changes.at(-1)).toBe("![alt](../docs/foto.png)");
  });

  it("another open folder, and another document without its folder, write nothing", async () => {
    const changes: string[] = [];
    const first = render(() => <Editor {...editorProps({
      content: "stay", fileName: "y.md", documentKey: "tab-2", documentPath: "other/y.md", documentRootId: "two",
      onChange: (value: string) => changes.push(value),
    })} />);
    await dropOn(document.body, basePayload);
    first.unmount();
    render(() => <Editor {...editorProps({
      content: "stay", fileName: "y.md", documentKey: "tab-2",
      onChange: (value: string) => changes.push(value),
    })} />);
    await dropOn(document.body, basePayload);
    expect(changes).toEqual([]);
  });

  it("an editor of another language gets the address alone", async () => {
    const changes: string[] = [];
    render(() => <Editor {...editorProps({
      content: "", fileName: "doc.json", documentKey: "tab-1",
      onChange: (value: string) => changes.push(value),
    })} />);
    await dropOn(document.body, basePayload);
    expect(changes.at(-1)).toBe("foto.png");
  });

  it("a payload with an address of the app writes nothing", async () => {
    const changes: string[] = [];
    render(() => <Editor {...editorProps({
      content: "stay", fileName: "doc.md", documentKey: "tab-1",
      onChange: (value: string) => changes.push(value),
    })} />);
    const dt = new FakeDataTransfer();
    dt.setData(IMAGE_DRAG_TYPE, JSON.stringify({ address: "asset://localhost/foto.png", alt: "alt", kind: "markdown" }));
    const event = new Event("drop", { bubbles: true, cancelable: true }) as DragEvent;
    (event as unknown as { dataTransfer: FakeDataTransfer }).dataTransfer = dt;
    (event as unknown as { clientX: number }).clientX = 0;
    (event as unknown as { clientY: number }).clientY = 0;
    document.querySelector(".cm-content")!.dispatchEvent(event);
    expect(changes).toEqual([]);
  });

  it("a plain text drop still reaches CodeMirror", async () => {
    const changes: string[] = [];
    render(() => <Editor {...editorProps({ content: "", onChange: (value: string) => changes.push(value) })} />);
    const dt = new FakeDataTransfer();
    dt.setData("text/plain", "plain text");
    const event = new Event("drop", { bubbles: true, cancelable: true }) as DragEvent;
    (event as unknown as { dataTransfer: FakeDataTransfer }).dataTransfer = dt;
    (event as unknown as { clientX: number }).clientX = 0;
    (event as unknown as { clientY: number }).clientY = 0;
    document.querySelector(".cm-content")!.dispatchEvent(event);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(changes.at(-1)).toBe("plain text");
  });
});
