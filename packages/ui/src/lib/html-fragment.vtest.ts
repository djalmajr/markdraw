import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import DOMPurify from "dompurify";
import { cleanup, render } from "@solidjs/testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UpdateAvailableDialog } from "../components/update-available-dialog.tsx";
import { renderChatMarkdown } from "./chat-markdown.ts";
import { showHtml } from "./held-address.ts";
import { findInDocument, followLabel, documentId, extractTocFromHtml, sanitizeDrawing, sanitizeHtml } from "./html-fragment.ts";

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

describe("a document beside the elements of the app", () => {
  /** The document in the page, after an element of the app with the id "app". */
  const beside = (html: string) => {
    const app = document.createElement("input");
    app.id = "app";
    const container = shown(html);
    document.body.replaceChildren(app, container);
    return container;
  };

  it.each([
    "command", "commandfor", "popover", "popovertarget", "popovertargetaction", "aria-modal",
    "form", "formaction", "formenctype", "formmethod", "formnovalidate", "formtarget",
    "accesskey", "anchor", "autofocus", "contenteditable", "interestfor",
  ])("has no %s, and shows the text", (name) => {
    expect(beside(`<button ${name}="own">text</button><p id="own">a</p>`).innerHTML).toBe('<button>text</button><p id="own">a</p>');
  });

  const REFERENCES = [
    "for", "headers", "list",
    "aria-activedescendant", "aria-controls", "aria-describedby", "aria-details",
    "aria-errormessage", "aria-flowto", "aria-labelledby", "aria-owns",
  ];
  it.each(REFERENCES)("%s is only of an element of the document", (name) => {
    const [outside, inside] = beside(`<label ${name}="app">a</label><label ${name}="own">b</label><p id="own">c</p>`).children;
    expect(outside!.hasAttribute(name)).toBe(false);
    expect(document.getElementById(inside!.getAttribute(name)!)?.textContent).toBe("c");
  });

  it("a list of references keeps the ones of the document, also of an element that comes later", () => {
    const named = beside('<i aria-labelledby="own app other">a</i><b id="own">b</b><b id="other">c</b>').firstElementChild!.getAttribute("aria-labelledby")!;
    expect(named.split(" ").map((id) => document.getElementById(id)?.textContent)).toEqual(["b", "c"]);
  });

  /** A document in each of two panes. */
  const panes = (...documents: string[]) => {
    const articles = documents.map((html) => {
      const article = document.createElement("article");
      article.append(document.importNode(sanitizeHtml(html), true));
      article.addEventListener("click", followLabel, true);
      return article;
    });
    document.body.replaceChildren(...articles);
    return articles.map((article) => ({ article, box: article.querySelector("input") }));
  };

  // Here happy-dom also presses the control of the first pane, which no browser does.
  it("a control inside its own label is pressed once, also in the second pane", () => {
    const text = '<label for="a">text <input type="checkbox" id="a"></label>';
    const [, right] = panes(text, text);
    right!.box!.click();
    expect(right!.box!.checked).toBe(true);
  });

  it("a label with no control in its document presses none of the other pane", () => {
    const [left, right] = panes('<input type="checkbox" id="a">', '<p id="a">a</p><label for="a">text</label>');
    right!.article.querySelector("label")!.click();
    expect(left!.box!.checked).toBe(false);
  });

  it.each(["<details><summary>more</summary>text</details>", "<audio controls></audio>", "<video controls></video>"])("what has its own action in a label does not press the control: %s", (own) => {
    const text = `<input type="checkbox" id="a"><label for="a">${own}</label>`;
    const [, right] = panes(text, text);
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    right!.article.querySelector("summary, audio, video")!.dispatchEvent(click);
    expect([right!.box!.checked, click.defaultPrevented]).toEqual([false, false]);
  });

  it("a click on a label of nothing presses nothing of the app", () => {
    const press = vi.fn();
    const label = beside('<label for="app">a</label>').querySelector("label")!;
    document.querySelector("#app")!.addEventListener("click", press);
    label.click();
    expect(press).not.toHaveBeenCalled();
  });

  it.each(["missing", "outside", "itself", "limit"])("keeps the notice of an include as the converter writes it: %s", (problem) => {
    const notice = `<span class="held-address include-notice include-${problem}" title="a.md"></span>`;
    expect(beside(`<p>${notice}</p>`).innerHTML).toBe(`<p>${notice}</p>`);
  });

  it.each([
    '<span class="held-address include-notice include-missing">Type your password</span>',
    '<div class="held-address">Type your password</div>',
    '<div class="include-notice"></div>',
    '<span class="held-address include-notice include-missing fixed"></span>',
    '<span class="fixed held-address include-notice include-missing"></span>',
    '<img class="held-address include-notice include-missing" alt="Type your password">',
    '<input class="held-address include-notice include-missing" value="Type your password">',
  ])("cannot give the look of a notice of the app to a text of its own: %s", (own) => {
    expect(beside(own).querySelector("[class]")).toBeNull();
  });

  it("has only the data that its converters write", () => {
    const own = '<pre data-lang="js" data-language="js"></pre><img data-size="wide"><div data-type="plantuml"></div><i data-value="1"></i>';
    expect(beside(own).innerHTML).toBe(own);
    const taken = ["tauri-drag-region", "pane-index", "tab-id", "slot", "processed", "mermaid-pending", "held-address", "media-notice", "preview-tab-id"];
    expect(beside(`<p ${taken.map((name) => `data-${name}="1"`).join(" ")}>a</p>`).innerHTML).toBe("<p>a</p>");
  });

  it("has a name of its own for each group", () => {
    const text = '<input type="radio" name="size"><input type="RADIO" name="size"><details name="part"></details><details name="part"></details>';
    const names = [beside(text), beside(text)].map((container) => Array.from(container.children, (el) => el.getAttribute("name")!));
    for (const [first, second, third, fourth] of names) {
      expect([first, third]).toEqual([second, fourth]);
      expect(["size", "part"]).not.toContain(first);
      expect(["size", "part"]).not.toContain(third);
    }
    expect(names[0]!.filter((name) => names[1]!.includes(name))).toEqual([]);
    expect(beside('<input type="text" name="a"><a name="b"></a>').innerHTML).toBe('<input type="text" name="a"><a name="b"></a>');
  });

  it.each([["5", "0"], ["1", "0"], ["0", "0"], ["-1", "-1"]])("does not come before the app with the tab key: %s", (given, kept) => {
    expect(beside(`<p tabindex="${given}">a</p>`).firstElementChild!.getAttribute("tabindex")).toBe(kept);
  });

  it.each(["href", "xlink:href"])("an animation runs on a shape of the document: %s", (name) => {
    const svg = (id: string) => `<svg><circle id="own"></circle><animate attributeName="r" ${name}="#${id}" to="2"></animate></svg>`;
    expect(beside(svg("own")).innerHTML).toBe(svg("own"));
    expect(beside(svg("app")).querySelector("[attributeName]")!.hasAttribute(name)).toBe(false);
  });

  it("gives another id to what the app could call the same, and its links follow", () => {
    const page = beside(
      '<h1 id="cl-1">a</h1><a href="#cl-1">a</a><a href="#cl-1-%C3%A7">b</a><b id="cl-1-\u00e7">c</b><a href="b.md#cl-1">d</a><a href="#cl-2">e</a><label for="cl-3">f</label><input id="cl-3">',
    );
    expect(Array.from(page.querySelectorAll("[id]"), (el) => el.id)).toEqual(["cl-1", "cl-1-\u00e7", "cl-3"].map(documentId));
    expect(document.getElementById("cl-1")).toBeNull();
    const [first, second, other, missing] = page.querySelectorAll("a");
    expect(page.querySelector(`[id="${decodeURIComponent(first!.hash.slice(1))}"]`)!.localName).toBe("h1");
    expect(page.querySelector(`[id="${decodeURIComponent(second!.hash.slice(1))}"]`)!.localName).toBe("b");
    // Another document, and a heading that this one does not have, keep the name.
    expect([other, missing].map((link) => link!.getAttribute("href"))).toEqual(["b.md#cl-1", "#cl-2"]);
    expect(page.querySelector("label")!.htmlFor).toBe(page.querySelector("input")!.id);
  });

  it.each(["cl-12", "cl-12-title", "ui-sdk-cl-12", "ui-sdk-cl-12-panel-ai", "ui-sdk-hidden", "dnd-kit-description-1", "cm-ac-1a"])("leaves the id %s to the app, and the link works", (id) => {
    const page = beside(`<h1 id="${id}">a</h1><a href="#${id}">b</a>`);
    expect(document.getElementById(id)).toBeNull();
    expect(page.querySelector(page.querySelector("a")!.hash)!.localName).toBe("h1");
  });

  it("what list and aria-* point at has an id that no other document has, and its links follow", () => {
    const text = '<i aria-describedby="a cl-1">x</i><p id="a">one</p><p id="cl-1">two</p><a href="#a">y</a><label for="a">z</label><svg><circle fill="url(#cl-1)"></circle></svg>';
    const [first, second] = [shown(text), shown(text)];
    document.body.append(first, second);
    for (const page of [first, second]) {
      const [one, two] = page.querySelectorAll("p");
      expect(page.querySelector("i")!.getAttribute("aria-describedby")!.split(" ")).toEqual([one!.id, two!.id]);
      expect([page.querySelector("a")!.getAttribute("href"), page.querySelector("label")!.htmlFor, page.querySelector("circle")!.getAttribute("fill")]).toEqual([`#${one!.id}`, one!.id, `url(#${two!.id})`]);
      // A link of another document only knows the name that is written.
      expect([findInDocument(page, "a"), findInDocument(page, "cl-1"), findInDocument(page, "b")]).toEqual([one, two, null]);
    }
    expect(new Set(Array.from(document.querySelectorAll("p"), (el) => el.id)).size).toBe(4);
  });

  it("the outline keeps its id, which the app looks for", () => {
    const page = shown('<i aria-controls="toc" aria-labelledby="toctitle">a</i><div id="toc" aria-labelledby="own"><b id="toctitle">b</b><b id="own">c</b></div>');
    expect(page.querySelector("#toc > #toctitle")).not.toBeNull();
    expect(page.querySelector("i")!.outerHTML).toBe("<i>a</i>");
  });

  it("a shape follows the new id of its colours", () => {
    const page = beside('<svg><linearGradient id="cl-1"></linearGradient><circle fill="url(#cl-1)"></circle></svg>');
    expect(page.querySelector("circle")!.getAttribute("fill")).toBe(`url(#${documentId("cl-1")})`);
  });

  it.each(["class", "clean", "cl", "cl-notes", "root", "title"])("keeps the id %s", (id) => {
    expect(beside(`<h1 id="${id}">a</h1><a href="#${id}">b</a>`).innerHTML).toBe(`<h1 id="${id}">a</h1><a href="#${id}">b</a>`);
  });
});

describe("the classes of a document", () => {
  const sheet = (path: string) => readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/url\((?:"[^"]*"|[^)]*)\)/g, "");
  const names = (css: string) => new Set(Array.from(css.matchAll(/\.(-?[a-z_][\w-]*)/gi), ([, name]) => name!));
  const kept = (name: string) => shown(`<p class="${name}">a</p>`).firstElementChild!.className === name;
  /** The selectors of a sheet, without what is in the rules. */
  const selectors = (css: string) => Array.from(css.matchAll(/([^{}]+)\{/g), ([, selector]) => selector!.trim()).filter((selector) => !selector.startsWith("@")).flatMap((selector) => selector.split(/,(?![^(]*\))/));

  it("are all the ones of the sheets of a document", () => {
    const require = createRequire(import.meta.url);
    const katex = names(selectors(sheet(require.resolve("katex/dist/katex.min.css"))).join());
    const alerts = names(selectors(sheet("node_modules/@mdit/plugin-alert/alert.css")).join());
    expect(katex.size).toBeGreaterThan(100);
    expect(alerts.size).toBeGreaterThan(5);
    expect([...katex, ...alerts].filter((name) => !kept(name))).toEqual([]);
    const own = names(selectors(sheet("src/styles/asciidoc.css")).filter((selector) => selector.includes(".doc-body")).join());
    // The app puts these on a document itself, after it is clean.
    expect([...own].filter((name) => !kept(name)).sort()).toEqual([
      "atrule", "attr-value", "boolean", "cdata", "char", "class-name", "comment", "constant", "dark", "doc-body",
      "doc-tables-wrap", "doctype", "entity", "function", "keyword", "mermaid-error", "number", "operator", "prolog",
      "punctuation", "regex", "string", "symbol", "table-wrapper", "token", "url",
    ]);
  });

  it("are none of the sheet of the app, but where it speaks of a document", () => {
    const ofApp = ["index.css", "ai-elements.css", "ai-elements-forms.css"]
      .flatMap((name) => selectors(sheet(`src/styles/${name}`)))
      .filter((selector) => !selector.includes(".doc-body"));
    const found = names(ofApp.join());
    expect(found.size).toBeGreaterThan(500);
    // The app writes this one in the place of a document that does not convert.
    expect([...found].filter(kept)).toEqual(["error"]);
  });

  // AsciiDoc: `[.uppercase]#text#`. The sheet has them because the app uses the same ones.
  it.each([
    "italic", "uppercase", "lowercase", "capitalize", "tabular-nums", "underline", "underline-offset-2", "underline-offset-4",
    "font-mono", "font-normal", "font-medium", "font-semibold", "text-xs", "text-sm", "text-lg",
    "text-left", "text-center", "text-start", "text-balance", "text-wrap", "break-normal", "wrap-break-word",
    "whitespace-nowrap", "whitespace-pre-line", "whitespace-pre-wrap", "leading-4", "leading-none", "leading-snug", "leading-relaxed",
    "text-foreground", "text-muted-foreground", "text-accent-foreground", "text-card-foreground", "text-popover-foreground",
    "text-primary", "text-primary-foreground", "text-secondary-foreground", "text-destructive", "text-destructive-foreground", "text-transparent",
  ])("keep the role of a text %s", (name) => {
    expect(shown(`<p class="${name}">a <span class="paragraph ${name}">b</span></p>`).innerHTML).toBe(`<p class="${name}">a <span class="paragraph ${name}">b</span></p>`);
  });

  it.each(["truncate", "flex", "grid", "block", "inline", "relative", "absolute", "sticky", "container", "float-right", "w-full", "mx-auto", "p-4", "mt-4", "opacity-50", "border"])("have no role that changes a box: %s", (name) => {
    expect(shown(`<p class="${name}">a</p>`).innerHTML).toBe("<p>a</p>");
  });

  it.each(["fixed", "hidden", "inset-0", "z-50", "held-address", "toc-active", "print-text", "search-highlight", "doc-body", "app"])("have no %s", (name) => {
    expect(shown(`<p class="note ${name} title">a</p><p class="${name}">b</p>`).innerHTML).toBe('<p class="note title">a</p><p>b</p>');
  });

  it.each(["language-js", "lang-c++", "katex-html", "size11", "reset-size6", "text-center"])("keep %s", (name) => {
    expect(kept(name)).toBe(true);
  });
});

describe("the notes of an update and the answers of the assistant", () => {
  it("have no element nor attribute that the text writes", () => {
    const text = '<label for="app">a</label>\n\n# Part {#app}\n\n[a](#app "t") ![b](c.png) `d`\n\n- [ ] e\n\n```js data-slot="x"\nf\n```';
    render(() => UpdateAvailableDialog({ open: true, version: "2", currentVersion: "1", notes: text, onInstall() {}, onDismiss() {} }));
    const notes = document.querySelector(".release-notes-body")!;
    const chat = document.createElement("div");
    chat.innerHTML = renderChatMarkdown(text);
    for (const page of [notes, chat]) {
      expect(page.querySelector("label, input, button")).toBeNull();
      expect(page.textContent).toContain('<label for="app">a</label>');
      const names = new Set(Array.from(page.querySelectorAll("*")).flatMap((el) => el.getAttributeNames()));
      expect([...names].filter((name) => !["href", "title", "src", "alt", "class", "target", "rel"].includes(name))).toEqual([]);
      expect(Array.from(page.querySelectorAll("[class]"), (el) => el.className).filter((name) => name !== "language-js")).toEqual([]);
    }
    cleanup();
  });
});

describe("the style that an answer of the assistant writes", () => {
  it("is text, so nothing of it is drawn", () => {
    const chat = document.createElement("div");
    chat.innerHTML = renderChatMarkdown('<div class="a" style="position: fixed">one</div>\n\n[two](https://example.com "three"){style="position: fixed"}\n\n```js style="position: fixed"\nfour\n```\n\n<svg style="overflow: visible"></svg><dialog open>five</dialog>');
    expect(chat.querySelectorAll("[style], svg, dialog, [open], div")).toHaveLength(0);
    expect(chat.textContent).toContain('<div class="a" style="position: fixed">one</div>');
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

  it("uses the TeX source for a formula in the outline", () => {
    const math = new DOMParser().parseFromString(
      '<math xmlns="http://www.w3.org/1998/Math/MathML"><semantics><mrow><mi>x</mi></mrow>'
      + '<annotation encoding="application/x-tex">x^2 + y</annotation></semantics></math>',
      "application/xml",
    ).documentElement;
    const doc = new DOMParser().parseFromString(
      '<div id="toc"><ul><li><a href="#f">Formula $x^2 + y$</a></li></ul></div>'
      + '<h2 id="f">Formula <span class="katex"><span class="katex-mathml"></span>'
      + '<span class="katex-html" aria-hidden="true">x2+y</span></span></h2>',
      "text/html",
    );
    doc.querySelector(".katex-mathml")!.append(doc.importNode(math, true));
    vi.spyOn(DOMParser.prototype, "parseFromString").mockReturnValueOnce(doc);
    const page = shown("read above");
    expect(page.querySelector("#toc a")!.textContent).toBe("Formula x^2 + y");
  });

  it("does not take the rules that others give to the library", () => {
    DOMPurify.addHook("uponSanitizeAttribute", (_el, data) => { data.keepAttr = false; });
    try {
      expect(shown('<p class="title">b</p>').innerHTML).toBe('<p class="title">b</p>');
    } finally {
      DOMPurify.removeAllHooks();
    }
  });
});

describe("the outline of a title with a failed include", () => {
  it("shows the words of the title, with no empty box, and keeps the notice in the heading", () => {
    const container = shown(
      `<div id="toc"><ul><li><a href="#title">Title <span class="held-address include-notice include-missing" title="gone.md"></span></a></li></ul></div><h1 id="title">Title <span class="held-address include-notice include-missing" title="gone.md"></span></h1>`,
    );
    expect(container.querySelector("#toc a")!.textContent).toBe("Title");
    expect(container.querySelector("#toc .include-notice")).toBeNull();
    expect(container.querySelector("h1 .include-notice")).not.toBeNull();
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
