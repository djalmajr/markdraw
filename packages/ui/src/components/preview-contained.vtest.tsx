// MRK-316: what a document draws stays in the reading area, and nothing that it
// writes gets the look of the app.
//
// The real Preview with the real style sheets, asked what it computes. There is
// no layout here: the boxes and the clicks are measured in the real app, by
// tests/e2e/tauri/document-stays-in-its-area.e2e.ts.
import { readFileSync } from "node:fs";
import { createSignal, flush } from "solid-js";
import { cleanup, render } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";
import { Preview } from "./preview.tsx";
import { TocPanel } from "./toc-panel.tsx";
import { sanitizeDrawing } from "../lib/html-fragment.ts";

const device = (window as unknown as { happyDOM: { settings: { device: { mediaType: string } } } }).happyDOM.settings.device;
let sheet: HTMLStyleElement;

beforeEach(() => {
  sheet = document.createElement("style");
  // In the order of the app. The directives of Tailwind are not CSS, and
  // happy-dom drops a layer: without the box around it, its rules count.
  sheet.textContent = ["asciidoc.css", "index.css"].map((name) => readFileSync(`src/styles/${name}`, "utf8")).join("\n")
    .replace(/^@(import|source|custom-variant)\b[^;]*;/gm, "")
    .replace(/@layer base \{([\s\S]*?)\n\}/g, "$1");
  document.head.append(sheet);
});

afterEach(() => {
  cleanup();
  device.mediaType = "screen";
  sheet.remove();
  document.body.replaceChildren();
});

function onPaper() {
  device.mediaType = "print";
  sheet.remove();
  document.head.append(sheet);
}

const settle = async () => {
  for (let i = 0; i < 5; i++) {
    await new Promise((done) => setTimeout(done, 0));
    flush();
  }
};

async function show(html: string, props: Partial<Parameters<typeof Preview>[0]> = {}) {
  const view = render(() => (
    <div class="content">
      <Preview
        findTrigger={0} html={html} frontmatter={null} loading={false} searchOpen={false}
        syncScrollActive={false} syncScrollTargetRatio={null} syncScrollTargetVersion={0}
        tocVisible wrapTables={false} currentFilePath="a.md" pendingFragment={null}
        onFragmentHandled={() => {}} onNavigate={() => {}} onScrollRatioChange={() => {}}
        onSearchOpenChange={() => {}} onTocChange={() => {}} {...props}
      />
    </div>
  ));
  await settle();
  return view.container.querySelector<HTMLElement>("article")!;
}
const styleOf = (el: Element, name: string) => getComputedStyle(el).getPropertyValue(name);

describe("the area of a document", () => {
  it("is the article: it cuts what is drawn, and holds what is fixed and what is above", async () => {
    const article = await show("<p>text</p>");
    expect(styleOf(article, "contain")).toBe("paint");
  });

  it("has the room of the margin, where the sign of a heading is", async () => {
    const article = await show('<h2 id="a"><a class="anchor" href="#a"></a>A</h2>');
    const room = parseFloat(styleOf(article, "padding-left"));
    expect(room).toBeGreaterThanOrEqual(-parseFloat(styleOf(article.querySelector(".anchor")!, "left")));
    // The text stays where it was.
    expect(parseFloat(styleOf(article, "margin-left"))).toBe(-room);
    expect(parseFloat(styleOf(article, "margin-right"))).toBe(-parseFloat(styleOf(article, "padding-right")));
  });

  it("on paper cuts nothing", async () => {
    const article = await show("<p>text</p>");
    onPaper();
    expect(styleOf(article, "contain")).toBe("none");
    expect(["margin-left", "padding-left", "margin-top", "padding-top"].map((name) => parseFloat(styleOf(article, name)))).toEqual([0, 0, 0, 0]);
  });

  it("in the outline is the box of the outline, which is of the app", () => {
    let tree!: HTMLElement;
    render(() => <TocPanel tocVisible hasRoot hasToc tocLevels={3} setTocLevels={() => {}} setTocExpanded={() => {}} contentRef={(el) => { tree = el; }} />);
    expect(tree.className).toBe("toc-panel-tree");
    expect(styleOf(tree, "contain")).toBe("paint");
  });
});

describe("what is wider than the text", () => {
  const observers = new Set<{ el: Element; answer: () => void }>();
  /** The width of the pane, with the margin of the page on each side. */
  let width: number;
  const MARGIN = 48;

  // A small layout, for the `id` that says a place and a width: `at100-w1500`. The
  // limits come from the real sheet. The real boxes are measured in the real app.
  const hasEdge = (el: Element) => /auto|hidden/.test(getComputedStyle(el).overflowX || getComputedStyle(el).overflow);
  function boxOf(el: Element): { left: number; right: number } {
    if (el.localName === "article") return { left: 0, right: width };
    const parent = el.parentElement!;
    if (getComputedStyle(el).display === "contents") return { left: 0, right: 0 };
    const place = getComputedStyle(parent).display === "contents" ? parent.parentElement! : parent;
    const outer = place.localName === "article" ? { left: MARGIN, right: width - MARGIN } : boxOf(place);
    const [, at = "0", own] = /^(?:at(\d+)-)?w(\d+)/.exec(el.id) ?? [];
    const left = outer.left + Number(at);
    let size = own ? Number(own) : outer.right - left;
    if (/%|px/.test(getComputedStyle(el).maxWidth)) {
      size = Math.min(size, Number.parseFloat((el as HTMLElement).style.getPropertyValue("--wide-room")) || outer.right - outer.left);
    }
    return { left, right: left + size };
  }
  function endOf(el: Element): number {
    return Math.max(boxOf(el).right, ...Array.from(el.children, (child) => hasEdge(child) ? boxOf(child).right : endOf(child)));
  }

  beforeEach(() => {
    width = 960;
    vi.stubGlobal("ResizeObserver", class {
      mine: { el: Element; answer: () => void }[] = [];
      constructor(private callback: () => void) {}
      observe(el: Element) {
        const one = { el, answer: () => this.callback() };
        this.mine.push(one);
        observers.add(one);
        queueMicrotask(() => { if (observers.has(one)) one.answer(); });
      }
      unobserve() {}
      disconnect() { for (const one of this.mine) observers.delete(one); }
    });
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      return (this.closest("article") ? { ...boxOf(this), top: 0, bottom: 20, height: 20 } : { left: 0, right: 0, top: 0, bottom: 0, height: 0 }) as DOMRect;
    });
    const size = (name: string, of: (el: Element) => number) => {
      const proto = Object.hasOwn(HTMLElement.prototype, name) ? HTMLElement.prototype : Element.prototype;
      vi.spyOn(proto, name as never, "get" as never).mockImplementation(function (this: Element) {
        return this.closest("article") ? of(this) : 0;
      } as never);
    };
    size("clientWidth", (el) => boxOf(el).right - boxOf(el).left);
    size("scrollWidth", (el) => endOf(el) - boxOf(el).left);
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    observers.clear();
  });
  const resize = (to: number) => {
    width = to;
    for (const { el, answer } of [...observers]) if (el.localName === "article") answer();
  };
  const wide = (article: Element) => Array.from(article.querySelectorAll("[data-wide]"), (el) => el.className || el.localName);
  const SVG = '<svg id="w1500"><rect></rect></svg>';

  it.each([
    ["a drawing alone", SVG, ["doc-svg-scroll"]],
    ["a drawing in a paragraph", `<p>text ${SVG} text</p>`, ["doc-svg-scroll"]],
    ["a drawing in a link", `<p><a href="#a">${SVG}</a></p>`, ["doc-svg-scroll"]],
    ["a box of a fixed width", '<div id="w1500">text</div><p>text</p>', ["div"]],
    ["a box in a note", '<div class="note"><p>a</p><div id="w1500">text</div></div>', ["div"]],
    ["a long formula in a line", '<p>text <span class="katex" id="w1500">x</span></p><p>text</p>', ["p"]],
    // The sign of an item is outside it: the list scrolls, with the sign.
    ["a long formula in a list", '<ul><li>a</li><li><span class="katex" id="w1500">x</span></li></ul><p>text</p>', ["ul"]],
    ["a row whose last box is outside", '<div style="display: flex"><div id="w600">a</div><div id="at600-w600">b</div></div>', ["div"]],
    // happy-dom does not read `overflow-x` from the `overflow` of the sheet.
    ["a box in an admonition, which cuts its corners", '<div class="admonitionblock" style="overflow-x: hidden"><div id="w1500">text</div></div>', ["div"]],
  ])("scrolls in the smallest box that can: %s", async (_what, html, expected) => {
    const article = await show(html);
    expect(wide(article)).toEqual(expected);
    const scroller = article.querySelector("[data-wide]")!;
    expect([styleOf(scroller, "overflow-x"), styleOf(scroller, "display")]).toEqual(["auto", scroller.matches("[style*=flex]") ? "flex" : "block"]);
    // Nothing passes the edge of the area any more, so nothing is cut.
    expect(endOf(article)).toBeLessThanOrEqual(width);
    onPaper();
    expect(styleOf(scroller, "overflow-x")).not.toBe("auto");
  });

  it("a row of boxes scrolls itself, and does not crush the last one", async () => {
    const article = await show('<div style="display: flex"><div id="w600">a</div><div id="at600-w600">b</div></div>');
    expect(article.querySelector("[data-wide]")).toBe(article.firstElementChild);
  });

  it("a box that starts far from the edge has the room that is left", async () => {
    const article = await show('<div id="at700-w800">text</div>');
    expect(boxOf(article.firstElementChild!)).toEqual({ left: 748, right: 961 });
  });

  it("a diagram of Kroki has its own scroll, on the screen only, and keeps its size", async () => {
    const article = await show('<div class="kroki" id="kroki"></div>');
    const box = article.querySelector("#kroki")!;
    expect(styleOf(box, "overflow-x")).toBe("auto");
    box.append(document.importNode(sanitizeDrawing('<svg width="1500"></svg>'), true));
    expect(styleOf(box.querySelector("svg")!, "max-width")).not.toBe("100%");
    onPaper();
    expect(styleOf(box, "overflow-x")).not.toBe("auto");
  });

  it("nothing changes in a document that fits, nor in what already scrolls", async () => {
    const article = await show('<p>text <span class="katex" id="w300">x</span></p><div id="w800">a</div><svg id="w40"></svg><table id="w1500"><tbody><tr><td>a</td></tr></tbody></table><pre>a</pre>');
    expect(wide(article)).toEqual([]);
    const wrapper = article.querySelector("svg")!.parentElement!;
    // Its wrapper has no box, so it is in its line as before.
    expect(styleOf(wrapper, "display")).toBe("contents");
  });

  it("what already scrolls stays as it is beside something that does not fit", async () => {
    const article = await show('<table id="w1500"><tbody><tr><td>a</td></tr></tbody></table><pre><code id="w1500">a</code></pre><div id="w1500">b</div>');
    expect(Array.from(article.children, (el) => [el.localName, el.hasAttribute("data-wide")])).toEqual([["div", false], ["pre", false], ["div", true]]);
  });

  it("a formula and a diagram keep their own drawings as they are", async () => {
    const article = await show('<p><span class="katex"><svg></svg></span></p><div class="mermaid"></div><p><svg><svg></svg></svg></p>');
    expect(Array.from(article.querySelectorAll(".doc-svg-scroll"), (el) => el.parentElement!.localName)).toEqual(["p"]);
  });

  it("follows the width of the pane, and keeps the place of a scroll", async () => {
    const article = await show('<div id="w800">text</div><div id="w1500">text</div>');
    const [small, large] = article.children;
    expect([small, large].map((el) => el!.hasAttribute("data-wide"))).toEqual([false, true]);
    large!.scrollLeft = 70;
    resize(700);
    expect([small, large].map((el) => el!.hasAttribute("data-wide"))).toEqual([true, true]);
    expect(large!.scrollLeft).toBe(70);
    resize(2000);
    expect(wide(article)).toEqual([]);
  });

  // The six conditions of MRK-380 that had no test.

  /** The person types: the same document with a new text, and no new size. */
  async function typeIn(first: string) {
    const [html, setHtml] = createSignal(first);
    const article = await show(first, { get html() { return html(); } });
    const type = async (...texts: string[]) => {
      // All before the observer answers.
      for (const text of texts) { setHtml(text); flush(); }
      await settle();
    };
    return { article, type };
  }

  it("marks new content whose height does not change", async () => {
    const { article, type } = await typeIn('<p>text</p><div id="w1500">old</div>');
    expect(wide(article)).toEqual(["div"]);
    await type('<p>text</p><div id="w1500">new</div>');
    expect(article.textContent).toBe("textnew");
    expect(wide(article)).toEqual(["div"]);
  });

  it.each([
    ["in the middle", 300, 300],
    // Without the marks the text is 25 px shorter, and the pane cannot stay at its end.
    ["at the end", 425, 425],
  ])("typing leaves the pane where it was, %s", async (_name, at, after) => {
    const { article, type } = await typeIn('<div id="w1500">text</div><p>read</p>');
    const pane = article.closest<HTMLElement>(".content")!;
    const more = () => (article.querySelector("[data-wide]") ? 25 : 0);
    let top = 0;
    const end = () => 400 + more();
    Object.defineProperty(pane, "scrollTop", { get: () => (top = Math.min(top, end())), set: (to: number) => { top = Math.min(to, end()); } });
    Object.defineProperty(pane, "scrollHeight", { get: () => 600 + end() });
    Object.defineProperty(pane, "clientHeight", { get: () => 600 });
    vi.spyOn(pane, "getBoundingClientRect").mockReturnValue({ height: 600, left: 0, right: width, top: 80 } as DOMRect);
    const boxes = vi.mocked(Element.prototype.getBoundingClientRect).getMockImplementation()!;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      return this.localName === "p" ? { ...boxOf(this), top: 500 + more() - pane.scrollTop, height: 20 } as DOMRect : boxes.call(this);
    });
    Object.defineProperty(document, "elementsFromPoint", { configurable: true, value: () => [article.querySelector("p")] });
    onTestFinished(() => { Reflect.deleteProperty(document, "elementsFromPoint"); });
    pane.scrollTop = at;
    for (const text of ["a", "ab"]) {
      await type(`<div id="w1500">text</div><p>read ${text}</p>`);
      expect(wide(article)).toEqual(["div"]);
      expect(pane.scrollTop).toBe(after);
    }
    // Fast typing: a second text before the layout of the first.
    await type('<div id="w1500">text</div><p>read abc</p>', '<div id="w1500">text</div><p>read abcd</p>');
    expect(article.textContent).toBe("textread abcd");
    expect(pane.scrollTop).toBe(after);
  });

  it("leaves the marks alone when the pane is hidden", async () => {
    const article = await show('<div id="w1500">text</div>');
    const before = wide(article);
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this === article ? 0 : boxOf(this).right - boxOf(this).left;
    });
    resize(width);
    expect(wide(article)).toEqual(before);
    expect(article.querySelector("#w1500")!.hasAttribute("data-wide")).toBe(true);
  });

  it("gives a box that starts far from the edge its new room when the pane grows", async () => {
    const article = await show('<div id="at700-w800">text</div>');
    const box = article.firstElementChild!;
    expect(box.style.getPropertyValue("--wide-room")).toBe("213px");
    resize(1400);
    expect(box.style.getPropertyValue("--wide-room")).toBe("653px");
    expect(boxOf(box)).toEqual({ left: 748, right: 1401 });
  });

  it("does not mark a positioned box", async () => {
    const article = await show('<div id="w1500" style="position: absolute">a</div><section id="w1600" style="position: fixed">b</section><p id="w1700">text</p>');
    expect(wide(article)).toEqual(["p"]);
  });

  it("leaves a drawing in a table to the scroll of the table", async () => {
    const article = await show('<table class="tableblock"><tr><td><svg id="w1500"><rect></rect></svg></td></tr></table><p id="w1600">text</p>');
    expect(article.querySelector(".table-wrapper svg")).not.toBeNull();
    expect(wide(article)).toEqual(["p"]);
  });

  it.each([["the same width", 960], ["a new width", 800]])("leaves the text where it was, with %s", async (_name, next) => {
    const article = await show('<div id="w1500">text</div><p>read</p>');
    const [box, read] = Array.from(article.children) as HTMLElement[];
    const pane = article.closest<HTMLElement>(".content")!;
    pane.scrollTop = 400;
    // The box with a mark is 25 px taller: its text is in two lines.
    const place = (el: Element, top: () => number) => {
      el.getBoundingClientRect = () => ({ ...boxOf(el), top: top(), height: 20 }) as DOMRect;
    };
    place(read!, () => 500 + (box!.hasAttribute("data-wide") ? 25 : 0) - pane.scrollTop);
    vi.spyOn(pane, "getBoundingClientRect").mockReturnValue({ height: 600, left: 0, right: width, top: 80 } as DOMRect);
    Object.defineProperty(document, "elementsFromPoint", { configurable: true, value: () => [read] });
    onTestFinished(() => { Reflect.deleteProperty(document, "elementsFromPoint"); });
    box!.removeAttribute("data-wide");
    pane.dispatchEvent(new Event("scroll"));
    await new Promise((done) => requestAnimationFrame(done));
    const before = read!.getBoundingClientRect().top;
    resize(next);
    expect(box!.hasAttribute("data-wide")).toBe(true);
    expect(read!.getBoundingClientRect().top).toBe(before);
    expect(pane.scrollTop).toBe(425);
  });

  it("lets a box that has a minimum width get narrower", async () => {
    const article = await show('<div id="w1500">text</div>');
    const scroller = article.querySelector("[data-wide]")!;
    expect(styleOf(scroller, "min-width")).toBe("0");
  });
});

describe("the distance below the properties", () => {
  const beside = (html: string) => show(html, { frontmatter: { status: "draft" } as never });

  it("is in the article, where the margin of any first block counts with it and not after it", async () => {
    const article = await beside("<details><summary>a</summary>b</details>");
    const panel = article.previousElementSibling!;
    expect(panel.className).toContain("frontmatter-panel");
    // The article starts where the panel ends, and has nothing before the empty block.
    expect(parseFloat(styleOf(article, "margin-top"))).toBe(-parseFloat(styleOf(panel, "margin-bottom")));
    expect(parseFloat(styleOf(article, "padding-top"))).toBe(0);
    // happy-dom computes no style of a pseudo-element, so this reads the sheet.
    const [, rule] = /\.frontmatter-panel \+ \.doc-body::before \{([^}]*)\}/.exec(readFileSync("src/styles/index.css", "utf8"))!;
    expect(rule!.trim().split(/;\s*/)).toEqual(['content: ""', "display: block", `margin-bottom: ${styleOf(panel, "margin-bottom")}`, ""]);
  });

  it("is only of a document with properties", async () => {
    const article = await show("<p>a</p>");
    expect([styleOf(article, "margin-top"), styleOf(article, "padding-top")]).toEqual(["-16px", "16px"]);
  });
});

describe("a \"%\" in the name of a heading", () => {
  const HTML = '<h2 id="50%-off">A</h2><p><a href="#50%-off">to it</a><a href="b.md#50%-off">other</a><a href="#missing%">none</a></p>';

  /** The place where a click takes the document. */
  async function goes(html: string, link: (article: HTMLElement) => HTMLElement, props = {}) {
    const article = await show(html, props);
    const scroll = vi.fn();
    article.closest<HTMLElement>(".content")!.scrollTo = scroll as never;
    article.querySelector("h2")!.getBoundingClientRect = () => ({ top: 500 }) as DOMRect;
    link(article).click();
    return scroll.mock.calls.map(([to]) => to.top);
  }

  it("does not stop a link in the text", async () => {
    expect(await goes(HTML, (article) => article.querySelector("a")!)).toEqual([484]);
  });

  it("does not stop a link of the outline", async () => {
    const tocContainer = document.body.appendChild(document.createElement("div"));
    expect(await goes(`<div id="toc"><a href="#50%-off">A</a></div>${HTML}`, () => tocContainer.querySelector("a")!, { tocContainer })).toEqual([484]);
  });

  it("does not stop a link to another document, nor one to nothing", async () => {
    const onNavigate = vi.fn();
    const onUnresolvedFragment = vi.fn();
    const article = await show('<p><a href="b.md#50%-off">other</a><a href="#missing%">none</a></p>', { onNavigate, onUnresolvedFragment });
    for (const link of article.querySelectorAll("a")) link.click();
    expect(onNavigate.mock.calls).toEqual([["b.md", "50%-off"]]);
    expect(onUnresolvedFragment.mock.calls).toEqual([["missing%"]]);
  });
});

describe("a class that a document writes", () => {
  it.each([
    ["win-controls", "position", "fixed"],
    ["toolbar-center", "position", "absolute"],
    ["search-overlay-hidden", "display", "none"],
  ])("%s has no look of the app", async (name, property, ofTheApp) => {
    const control = document.body.appendChild(Object.assign(document.createElement("div"), { className: name }));
    expect(styleOf(control, property)).toBe(ofTheApp);
    const article = await show(`<div class="${name} note">text</div>`);
    const el = article.querySelector("div")!;
    expect(el.className).toBe("note");
    expect(styleOf(el, property)).not.toBe(ofTheApp);
  });

  it("is the one of the notice, when the app says that a document does not convert", async () => {
    const article = await show('<div class="error">Error converting file: reason</div>');
    expect(styleOf(article.querySelector("div")!, "background")).toBe("#fef2f2");
  });

  it("still gives a note, a table and a diagram their look", async () => {
    const article = await show('<div class="note">a</div><div class="admonitionblock tip"><table><tbody><tr><td class="icon"><i class="fa icon-tip"></i></td><td class="content">b</td></tr></tbody></table></div><table class="tableblock"><tbody><tr><td>c</td></tr></tbody></table>');
    expect(styleOf(article.querySelector(".note")!, "border-left-width")).toBe("4px");
    expect(styleOf(article.querySelector(".admonitionblock td.icon")!, "width")).toBe("72px");
    expect(article.querySelector(".table-wrapper > table.tableblock")).not.toBeNull();
  });
});

describe("a rule that looks for an element of the app", () => {
  /** A drawing keeps its classes, which its own style needs. */
  const drawing = (name: string) => {
    const box = document.createElement("div");
    box.append(document.importNode(sanitizeDrawing(`<svg><g class="${name}"><g class="${name.split(" ").at(-1)}"></g></g></svg>`), true));
    return box;
  };
  const app = (name: string) => Object.assign(document.createElement("div"), { className: name });

  /** The page of each rule and what is looked at. `put` gets the box of the
   *  element of the app, and the box of a document. */
  const rules: [string, string, (put: (ofApp: Element, ofDocument: Element) => void) => { el: Element; property: string; reacts: string }][] = [
    ["the page in a frame", "html-preview-frame", (put) => {
      const content = document.body.appendChild(app("content"));
      put(content, content);
      return { el: content, property: "overflow", reacts: "hidden" };
    }],
    ["the bar of the preview", "content-toolbar", (put) => {
      const panel = document.body.appendChild(app("preview-panel"));
      const find = panel.appendChild(app("search-overlay-preview"));
      put(panel, panel);
      return { el: find, property: "top", reacts: "40px" };
    }],
    ["the pane in use", "pane-view-active", (put) => {
      const panes = document.body.appendChild(app("panes-container"));
      const pane = panes.appendChild(app("pane-view"));
      put(panes, pane);
      return { el: pane, property: "opacity", reacts: "0.6" };
    }],
  ];
  it.each(rules)("%s does not react to a document", (_name, name, page) => {
    const ofApp = page((parent) => parent.append(app(name)));
    expect(styleOf(ofApp.el, ofApp.property)).toBe(ofApp.reacts);
    document.body.replaceChildren();
    const ofDocument = page((_, parent) => {
      const article = parent.appendChild(document.createElement("article"));
      article.className = "doc-body";
      article.append(drawing(name));
      expect(article.querySelector(`.${name}`)).not.toBeNull();
    });
    expect(styleOf(ofDocument.el, ofDocument.property)).not.toBe(ofDocument.reacts);
  });

  // happy-dom reads only a part of a longer path, so this reads the sheet.
  it("says each step to that element, or leaves a document out, in every rule of the sheet", () => {
    const css = readFileSync("src/styles/index.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const looks = Array.from(css.matchAll(/([^\s,{}]*):has\(((?:[^()]|\((?:[^()]|\([^()]*\))*\))*)\)/g), ([, of, path]) => [of!, path!] as const);
    expect(looks.length).toBeGreaterThan(20);
    // A tab has no document in it.
    const anywhere = looks.filter(([of, path]) => of !== ".tab-bar-item" && !path.endsWith(":not(:where(.doc-body *))") && !(/^[>+] /.test(path) && path.slice(2).split(" ").every((step, i) => (step === ">") === (i % 2 === 1))));
    expect(anywhere).toEqual([]);
  });
});

describe("a title called Root", () => {
  it("looks as any other, and its link in the outline works", async () => {
    const root = document.body.appendChild(Object.assign(document.createElement("div"), { id: "root" }));
    expect([styleOf(root, "height"), styleOf(root, "overflow")]).toEqual(["100%", "hidden"]);
    const tocContainer = document.body.appendChild(document.createElement("div"));
    const article = await show('<div id="toc"><ul><li><a href="#root">Root</a></li><li><a href="#other">Other</a></li></ul></div><h2 id="root">Root</h2><h2 id="other">Other</h2>', { tocContainer });
    const [title, other] = article.querySelectorAll("h2");
    for (const name of ["height", "width", "overflow"]) expect([name, styleOf(title!, name)]).toEqual([name, styleOf(other!, name)]);
    const content = article.closest<HTMLElement>(".content")!;
    const scroll = vi.fn();
    content.scrollTo = scroll as never;
    title!.getBoundingClientRect = () => ({ top: 500 }) as DOMRect;
    tocContainer.querySelector<HTMLElement>('a[href="#root"]')!.click();
    expect(scroll).toHaveBeenCalledWith(expect.objectContaining({ top: 484 }));
    onPaper();
    expect([title, other].map((el) => styleOf(el!, "overflow"))).toEqual([styleOf(other!, "overflow"), styleOf(other!, "overflow")]);
  });
});

describe("the same document in two panes", () => {
  const text = '<input list="names" aria-describedby="help more"><datalist id="names"><option>a</option></datalist><p id="help">help</p><h2 id="more">More</h2><a href="#more">to more</a>';

  it("list and aria-* point inside their own pane", async () => {
    const articles = [await show(text), await show(text)];
    for (const article of articles) {
      const input = article.querySelector("input")!;
      // As the browser looks: the first one of the page.
      expect(document.getElementById(input.getAttribute("list")!)).toBe(article.querySelector("datalist"));
      expect(input.getAttribute("aria-describedby")!.split(" ").map((id) => document.getElementById(id))).toEqual([article.querySelector("p"), article.querySelector("h2")]);
    }
  });

  it("a link to what has a new id works, of this document and of another", async () => {
    const onUnresolvedFragment = vi.fn();
    const onFragmentHandled = vi.fn();
    const onFragmentDiscarded = vi.fn();
    const article = await show(text, { onUnresolvedFragment, onFragmentHandled, onFragmentDiscarded, pendingFragment: "more" });
    expect(onFragmentHandled).toHaveBeenCalledTimes(1);
    expect(onFragmentDiscarded).not.toHaveBeenCalled();
    const content = article.closest<HTMLElement>(".content")!;
    const scroll = vi.fn();
    content.scrollTo = scroll as never;
    article.querySelector("a")!.click();
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(onUnresolvedFragment).not.toHaveBeenCalled();
  });
});
