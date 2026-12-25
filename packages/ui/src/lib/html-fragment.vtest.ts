import "./happy-dom-nodes.ts";
import DOMPurify from "dompurify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { showHtml } from "./held-address.ts";
import { extractTocFromHtml, sanitizeDrawing, sanitizeHtml } from "./html-fragment.ts";

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

function shown(html: string): HTMLElement {
  const container = document.createElement("div");
  showHtml(container, sanitizeHtml(html));
  return container;
}

describe("converter output on the screen", () => {
  // happy-dom does not read markup twice as a browser does, so this holds the
  // rule: the output is read once, and the nodes of that reading are shown.
  it("is read only once", () => {
    const parse = vi.spyOn(DOMParser.prototype, "parseFromString");
    const write = vi.spyOn(Element.prototype, "innerHTML", "set");
    expect(shown("<p>one <b>two</b></p>text").outerHTML).toBe("<div><p>one <b>two</b></p>text</div>");
    expect(parse).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
  });

  it("takes the place of what was there", () => {
    const container = document.createElement("div");
    container.append("old");
    showHtml(container, sanitizeHtml("<p>new</p>"));
    expect(container.innerHTML).toBe("<p>new</p>");
  });

  it("is given as nodes that are not on the screen", () => {
    const nodes = sanitizeHtml('<p onclick="x()">a</p>b');
    expect(nodes.isConnected).toBe(false);
    expect(Array.from(nodes.childNodes, (node) => node.nodeName)).toEqual(["P", "#text"]);
    expect(nodes.firstElementChild!.hasAttribute("onclick")).toBe(false);
  });

  it.each(["noscript", "xmp", "noembed", "noframes", "plaintext", "iframe", "object", "embed", "style", "script", "link", "meta", "base"])("has no <%s>, and keeps what is around it", (tag) => {
    const container = shown(`<p>before</p><div><${tag}></${tag}></div>`);
    expect(container.querySelector(tag)).toBeNull();
    expect(container.innerHTML).toBe("<p>before</p><div></div>");
  });

  it("has no handler, also in a template, and goes on after it", () => {
    const container = shown('<template><b onclick="x()">k</b></template><i onclick="x()">z</i>');
    expect(container.querySelector("template")!.innerHTML).toBe("<b>k</b>");
    expect(container.querySelector("i")!.outerHTML).toBe("<i>z</i>");
  });

  it("shows what is in a custom element, and not the element", () => {
    expect(shown("<p>a <x-note>b</x-note> c</p>").innerHTML).toBe("<p>a b c</p>");
  });

  it("shows what is in a form, and not the form", () => {
    expect(shown('<form action="/a"><p>a</p><button>b</button></form>').innerHTML).toBe("<p>a</p><button>b</button>");
  });

  it.each(["title", "body", "name", "links", "part-one"])("keeps the id %s, for the links of the document", (id) => {
    expect(shown(`<h1 id="${id}">a</h1>`).innerHTML).toBe(`<h1 id="${id}">a</h1>`);
  });

  it("has no name on an image, and keeps the one of a map", () => {
    const container = shown('<img name="a" src="a.png" usemap="#m"><map name="m"></map>');
    expect(container.querySelector("img")!.hasAttribute("name")).toBe(false);
    expect(container.querySelector("img")!.getAttribute("src")).toBe("a.png");
    expect(container.querySelector("map")!.getAttribute("name")).toBe("m");
  });

  it.each(["other.md", "#part", "https://example.com/a", "mailto:a@example.com", "file:///a.md", "other:thing"])("keeps the address %s", (href) => {
    expect(shown(`<a href="${href}">a</a>`).firstElementChild!.getAttribute("href")).toBe(href);
  });

  it.each(["javascript:a()", "vbscript:a", "data:text/html,a"])("has no address %s", (href) => {
    expect(shown(`<a href="${href}">a</a>`).innerHTML).toBe("<a>a</a>");
  });

  it("keeps the text of an image, also with an arrow", () => {
    const image = shown('<img src="a.png" alt="a --> b" title="c --> d">').querySelector("img")!;
    expect([image.alt, image.title]).toEqual(["a --> b", "c --> d"]);
  });
});

describe("an SVG in converter output", () => {
  it.each(["href", "xlink:href"])("has no animation of the address %s", (name) => {
    const container = shown(`<svg><a><animate attributeName="${name}" to="b"></animate><set attributeName="${name}" to="b"></set></a></svg>`);
    expect(container.querySelectorAll("[attributeName]")).toHaveLength(0);
  });

  it("keeps an animation of something else", () => {
    const svg = '<svg><circle><animate attributeName="r" from="1" to="2"></animate><set attributeName="fill" to="red"></set></circle></svg>';
    expect(shown(svg).innerHTML).toBe(svg);
  });

  it("repeats a shape of its own, and none of another place", () => {
    const uses = shown('<svg><use href="#a"></use><use xlink:href="#b"></use><use href="c.svg#c"></use><use xlink:href="c.svg#c"></use></svg>').querySelectorAll("use");
    expect(Array.from(uses, (use) => use.attributes.length)).toEqual([1, 1, 0, 0]);
  });
});

describe("other parts of converter output", () => {
  /** happy-dom reads no MathML, and no HTML in an SVG, from a text. */
  const shownAsRead = (xml: string) => {
    const root = new DOMParser().parseFromString(xml, "application/xml").documentElement;
    const page = new DOMParser().parseFromString("", "text/html");
    page.body.append(page.importNode(root, true));
    vi.spyOn(DOMParser.prototype, "parseFromString").mockReturnValueOnce(page);
    return shown("read above");
  };

  it("keeps the labels in HTML of an SVG", () => {
    const label = shownAsRead(
      '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div xmlns="http://www.w3.org/1999/xhtml">a</div></foreignObject><text>b</text></svg>',
    );
    expect(Array.from(label.querySelectorAll("foreignObject > div, text"), (el) => el.textContent)).toEqual(["a", "b"]);
  });

  it("keeps the source that KaTeX puts beside a formula", () => {
    const formula = shownAsRead(
      '<math xmlns="http://www.w3.org/1998/Math/MathML"><semantics><mi>x</mi><annotation encoding="application/x-tex">y</annotation></semantics></math>',
    );
    expect(formula.querySelector("semantics > mi")!.textContent).toBe("x");
    expect(formula.querySelector("semantics > annotation")!.textContent).toBe("y");
  });

  it("does not take the rules that others give to the library", () => {
    DOMPurify.addHook("uponSanitizeAttribute", (_el, data) => { data.keepAttr = false; });
    try {
      expect(shown('<p class="a">b</p>').innerHTML).toBe('<p class="a">b</p>');
    } finally {
      DOMPurify.removeAllHooks();
    }
  });
});

describe("a drawing", () => {
  it("keeps its style, which a document does not have", () => {
    const own = "<style>a { color: red; }</style>";
    const page = document.createElement("div");
    page.append(document.importNode(sanitizeDrawing(own), true));
    expect(page.innerHTML).toBe(own);
    expect(shown(own).innerHTML).toBe("");
  });

  it("is cleaned as a document is", () => {
    const page = document.createElement("div");
    page.append(document.importNode(sanitizeDrawing('<form><b onclick="x()">a</b></form><x-note>b</x-note>'), true));
    expect(page.innerHTML).toBe("<b>a</b>b");
  });
});

describe("the outline without a preview", () => {
  const toc = (inner: string) => {
    const found = extractTocFromHtml(`<p>before</p><div id="toc">${inner}</div>`)!;
    document.body.append(found);
    return found;
  };
  const isLeftToTheBrowser = (el: Element, event: Event) => {
    el.dispatchEvent(event);
    return !event.defaultPrevented;
  };
  const click = (type = "click", button = 0) => new MouseEvent(type, { bubbles: true, cancelable: true, button });

  it("is read only once", () => {
    const parse = vi.spyOn(DOMParser.prototype, "parseFromString");
    const write = vi.spyOn(Element.prototype, "innerHTML", "set");
    expect(toc('<a href="#a">A</a>').innerHTML).toBe('<a href="#a">A</a>');
    expect(parse).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
  });

  it("goes to a heading, and to no other page", () => {
    const [heading, other] = toc('<a href="#a" target="_blank">A</a><a href="/other">B</a>').children;
    // Always in this window.
    expect(heading!.hasAttribute("target")).toBe(false);
    expect(isLeftToTheBrowser(heading!, click())).toBe(true);
    expect(isLeftToTheBrowser(heading!, click("auxclick", 1))).toBe(false);
    expect(isLeftToTheBrowser(other!, click())).toBe(false);
  });
});

describe("a browser that the library does not support", () => {
  it("shows nothing, and never the text as it came", async () => {
    vi.resetModules();
    const create = document.implementation.createDocument;
    Object.defineProperty(document.implementation, "createDocument", { configurable: true, value: undefined });
    try {
      const fresh = await import("./html-fragment.ts");
      for (const clean of [fresh.sanitizeHtml, fresh.sanitizeDrawing]) {
        const nodes = clean("<p>one</p>");
        expect(nodes).toBeInstanceOf(DocumentFragment);
        expect(nodes.childNodes).toHaveLength(0);
      }
    } finally {
      Object.defineProperty(document.implementation, "createDocument", { configurable: true, value: create });
    }
  });
});
