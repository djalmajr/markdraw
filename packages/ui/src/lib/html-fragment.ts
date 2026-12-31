// Converter-output helpers shared by the Preview, the Outline and the app
// state. Plain TypeScript (no JSX) so non-UI test runners can import it.

import DOMPurify, { type Config } from "dompurify";
import { holdToc } from "./held-address.ts";
import { dropLocalFiles } from "./local-file-address.ts";

// The library decides what is safe. This is only what the app needs on top.
const CONFIG = {
  // The page gets these nodes, never a text of them that is read again.
  RETURN_DOM_FRAGMENT: true,
  // KaTeX writes `semantics` and `annotation`. The rest is of SVG: labels in
  // HTML, repeated shapes and animations. The library itself takes out an
  // animation of an address, and the hook below an address of `use`.
  ADD_TAGS: ["semantics", "annotation", "foreignobject", "use", "animate", "set"],
  HTML_INTEGRATION_POINTS: { "annotation-xml": true, foreignobject: true },
  //
  // The app and the system find their own elements by `data-*`, so a document has
  // only the ones that its converters write and those of the style of Mermaid.
  ALLOW_DATA_ATTR: false,
  ADD_ATTR: [
    "from", "to",
    "data-lang", "data-language", "data-size", "data-type", "data-value",
    "data-color-id", "data-edge", "data-et", "data-id", "data-look",
  ],
  // These open, close or call another element, or put one over the whole app.
  // Without what opens it, a `popover` would only hide its text.
  FORBID_ATTR: ["aria-modal", "command", "commandfor", "popover", "popovertarget", "popovertargetaction"],
  // This rule is for a text that is read again, and there is none. It would take
  // out the text of an image that has an arrow in it, as "a --> b".
  SAFE_FOR_XML: false,
  // A form of a document would send something, or hide what the app reads of it.
  // The style of a document would be the style of the whole app.
  FORBID_TAGS: ["form", "style"],
  // A click on an address goes through the app, which knows what it opens: also
  // `file:`. Scripts and pages in an address stay out.
  ALLOW_UNKNOWN_PROTOCOLS: true,
} satisfies Config;

// A diagram of Mermaid has its own style, which Mermaid keeps inside it.
const DRAWING_CONFIG = { ...CONFIG, FORBID_TAGS: ["form"] } satisfies Config;

let purifier: ReturnType<typeof DOMPurify> | undefined;

/** An instance of our own: Mermaid puts its hooks in the shared one. */
function getPurifier(): ReturnType<typeof DOMPurify> {
  if (purifier) return purifier;
  purifier = DOMPurify(window);
  purifier.addHook("uponSanitizeAttribute", (el, data) => {
    // The links of a document need every id, also "title" or "body". Without
    // forms, only an image with a name takes the place of a property.
    if (data.attrName === "id") data.forceKeepAttr = true;
    if (data.attrName === "name" && el.localName === "img") data.keepAttr = false;
    // Only a shape of the same document.
    if (/href$/.test(data.attrName) && el.localName === "use" && !data.attrValue.startsWith("#")) data.keepAttr = false;
  });
  return purifier;
}

/** The ids that the app makes: `createUniqueId` of Solid, ui-sdk, dnd-kit and
 *  CodeMirror. */
const APP_ID = /^(?:cl-\d|ui-sdk-|dnd-kit-|cm-ac-)/;

/** The id on the page of what a document calls `name`: another one only when the
 *  app could have the same. The links of the document go with it. */
export function documentId(name: string): string {
  return APP_ID.test(name) ? `document-${name}` : name;
}

/** The id of `name` in `article`. What `list` and `aria-*` point at has one more
 *  part in its id, which a link from another document does not know. */
export function findInDocument(article: ParentNode, name: string): HTMLElement | null {
  const id = CSS.escape(documentId(name));
  const own = article.querySelector<HTMLElement>(`[id="${id}"]`);
  if (own) return own;
  const start = `${documentId(name)}-document-`;
  return Array.from(article.querySelectorAll<HTMLElement>(`[id^="${CSS.escape(start)}"]`))
    .find((el) => /^\d+$/.test(el.id.slice(start.length))) ?? null;
}

/** The classes that a document can use: the ones of its own sheets (asciidoc.css,
 *  and those of the alerts and of KaTeX), and what an AsciiDoc role such as
 *  `[.text-center]` gives. `error` is the notice that the app writes in the place of
 *  a document that does not convert. The names of a text (its letters, size, color
 *  and lines) are of Tailwind, and work as roles while the app uses them too. None
 *  of them changes the place of a box. Any other name could only be of the app,
 *  because a document has no sheet of its own. */
const DOCUMENT_CLASSES = new Set(`
  paragraph title content attribution anchor dlist
  line-through underline underline-offset-2 underline-offset-4 italic uppercase lowercase capitalize tabular-nums
  font-mono font-normal font-medium font-semibold text-xs text-sm text-lg
  text-left text-center text-start text-balance text-wrap whitespace-nowrap whitespace-pre-line whitespace-pre-wrap
  break-normal wrap-break-word leading-4 leading-none leading-snug leading-relaxed
  text-foreground text-muted-foreground text-accent-foreground text-card-foreground text-popover-foreground
  text-primary text-primary-foreground text-secondary-foreground text-destructive text-destructive-foreground text-transparent
  listingblock literalblock exampleblock sidebarblock quoteblock imageblock tableblock
  admonitionblock note info tip warning caution important
  icon fa icon-note icon-tip icon-warning icon-caution icon-important
  markdown-alert markdown-alert-title markdown-alert-note markdown-alert-tip
  markdown-alert-warning markdown-alert-caution markdown-alert-important
  contains-task-list task-list-item footnotes footnotes-sep footnotes-list footnote-item footnote-ref footnote-backref
  mermaid kroki math-block error
  accent-body accent-full amsrm angl anglpad arraycolsep boldsymbol boxpad brace-center brace-left brace-right
  cancel-lap cancel-pad cd-arrow-pad cd-label-left cd-label-right cd-vert-arrow clap
  col-align-c col-align-l col-align-r delimcenter delim-size1 delim-size4 delimsizing eqn-num
  fbox fcolorbox fleqn fontsize-ensurer frac-line halfarrow-left halfarrow-right hide-tail large-op leqno llap
  mainrm mathbb mathbf mathboldfrak mathboldsf mathcal mathfrak mathit mathitsf mathnormal mathrm mathscr
  mathsf mathsfit mathtt mfrac mml-eqn-num mover mspace msupsub mtable mtr-glue mult munder nulldelimiter
  op-limits op-symbol overline-line pstrut reflectbox rlap small-op sqrt svg-align
  textbb textbf textboldfrak textboldsf textfrak textit textitsf textrm textscr textsf texttt
  underline-line vertical-separator vlist vlist-r vlist-s vlist-t vlist-t2 x-arrow x-arrow-pad
`.trim().split(/\s+/));
/** The names with a number or a language in them, and all that KaTeX calls its own. */
const DOCUMENT_CLASS = /^(?:lang(?:uage)?-.+|katex(?:-[a-z]+)*|(?:reset-)?size(?:[1-9]|1[01]))$/;
/** The notice of an include that shows no text, as the converter writes it
 *  (packages/core/src/include-notice.ts). It is empty, and the Preview writes the
 *  words: a document cannot give the look of a notice to a text of its own. */
const INCLUDE_NOTICE = /^held-address include-notice include-(?:missing|outside|itself|limit)$/;

/** Takes out of a document the classes that are not of a document. */
function keepOwnClasses(elements: Element[]): void {
  for (const el of elements) {
    const value = el.getAttribute("class");
    if (value === null || (el.localName === "span" && INCLUDE_NOTICE.test(value) && !el.firstChild)) continue;
    const own = value.split(/\s+/).filter((name) => DOCUMENT_CLASSES.has(name) || DOCUMENT_CLASS.test(name)).join(" ");
    if (!own) el.removeAttribute("class");
    else if (own !== value) el.setAttribute("class", own);
  }
}

/** The attributes with ids of other elements that the browser looks for in the
 *  whole page: with the same document in two panes, it finds the first one. A
 *  label has `followLabel`, and the headers of a cell are of its own table. */
const PAGE_REFERENCES = [
  "list",
  "aria-activedescendant", "aria-controls", "aria-describedby", "aria-details",
  "aria-errormessage", "aria-flowto", "aria-labelledby", "aria-owns",
];
/** The attributes with ids of other elements. */
const REFERENCES = ["for", "headers", ...PAGE_REFERENCES];

/** The outline, which the app takes out of the document by these names. */
const OUTLINE = /^toc(?:title)?$/;

let documents = 0;

/** Makes the elements of a document act only on each other. It needs all of them,
 *  so it runs when the library is done. */
function keepInside(nodes: DocumentFragment, isDrawing: boolean): void {
  const elements = Array.from(nodes.querySelectorAll("*"));
  const group = ++documents;
  // Each drawing already comes with ids of its own, which its style can name.
  const pointed = new Set<string>();
  for (const el of isDrawing ? [] : elements) {
    for (const name of PAGE_REFERENCES) {
      for (const id of el.getAttribute(name)?.split(/\s+/) ?? []) if (!OUTLINE.test(id)) pointed.add(id);
    }
  }
  /** What stays of the document, by the id that is written in it. */
  const ids = new Map<string, string>();
  const newId = (written: string, name = written) => `${documentId(written)}${pointed.has(name) ? `-document-${group}` : ""}`;
  let renamed = false;
  for (const el of elements) {
    if (!el.id) continue;
    const id = newId(el.id);
    ids.set(el.id, id);
    if (id === el.id) continue;
    renamed = true;
    el.id = id;
  }
  for (const el of elements) {
    for (const name of REFERENCES) {
      const value = el.getAttribute(name);
      if (value === null) continue;
      const isOfPage = PAGE_REFERENCES.includes(name);
      const inside = value.split(/\s+/).filter((id) => !(isOfPage && OUTLINE.test(id))).flatMap((id) => ids.get(id) ?? []).join(" ");
      if (inside) el.setAttribute(name, inside);
      else el.removeAttribute(name);
    }
    // An animation of an SVG runs on the element of its address.
    if (/^(?:animate|animatecolor|animatemotion|animatetransform|set)$/i.test(el.localName)) {
      for (const name of ["href", "xlink:href"]) {
        const target = el.getAttribute(name);
        if (target !== null && !ids.has(target.replace(/^#/, ""))) el.removeAttribute(name);
      }
    }
    // A group of these is of the whole page: one closes or clears the others.
    const name = el.getAttribute("name");
    if (name && (el.localName === "details" || (el instanceof HTMLInputElement && el.type === "radio"))) {
      el.setAttribute("name", `${name}-document-${group}`);
    }
    // More than zero comes before everything of the app.
    if (Number.parseInt(el.getAttribute("tabindex") ?? "", 10) > 0) el.setAttribute("tabindex", "0");
    if (!renamed) continue;
    for (const { name, value } of Array.from(el.attributes)) {
      if (/href$/.test(name) ? !value.startsWith("#") : !value.includes("url(")) continue;
      el.setAttribute(name, value.replace(/#([^\s"')]+)/g, (all, id: string) => {
        const name = decoded(id);
        return ids.has(name) ? `#${newId(id, name)}` : all;
      }));
    }
  }
}

/** The name in the address of a link. One with a "%" of its own is as it is written. */
export function decoded(id: string): string {
  try {
    return decodeURIComponent(id);
  } catch {
    return id;
  }
}

/** A title of a document, for the outline. `level` 1 is the top. */
export interface OutlineTitle {
  /** None when the outline cannot go to it. */
  id: string | null;
  level: number;
  text: string;
}

/** The words that a title shows. A formula gives its source, an image its
 *  alternative text, and a footnote or a notice of the app nothing. */
function wordsOf(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.nodeValue ?? "";
  if (!(node instanceof Element)) return "";
  if (node.matches("script, style, template, .footnote-ref, .include-notice")) return "";
  if (node.matches("img")) return node.getAttribute("alt") ?? "";
  if (node.matches("br")) return " ";
  if (node.matches(".katex")) return node.querySelector("annotation")?.textContent ?? node.textContent ?? "";
  return Array.from(node.childNodes, wordsOf).join("");
}

const titleText = (heading: Element) => wordsOf(heading).replace(/\s+/g, " ").trim();
const levelOf = (heading: Element) => Number(heading.localName.slice(1));

/** Each title in the nearest one before it that is of a higher level. */
function outlineList(titles: OutlineTitle[], unreachable = ""): HTMLUListElement {
  const root = document.createElement("ul");
  const open: { item: HTMLLIElement; level: number }[] = [];
  for (const { id, level, text } of titles) {
    while (open.length > 0 && open.at(-1)!.level >= level) open.pop();
    const item = document.createElement("li");
    const entry = document.createElement(id === null ? "span" : "a");
    entry.textContent = text;
    if (id === null) {
      entry.setAttribute("role", "link");
      entry.setAttribute("aria-disabled", "true");
      entry.setAttribute("aria-label", `${text} — ${unreachable}`);
      entry.title = unreachable;
    } else {
      entry.setAttribute("href", `#${id}`);
    }
    item.append(entry);
    const parent = open.at(-1)?.item;
    if (!parent) root.append(item);
    else (parent.querySelector(":scope > ul") ?? parent.appendChild(document.createElement("ul"))).append(item);
    open.push({ item, level });
  }
  return root;
}

function newOutline(list: HTMLUListElement): HTMLElement {
  const toc = document.createElement("div");
  toc.id = "toc";
  toc.className = "toc";
  toc.append(list);
  return toc;
}

/** The outline has the titles that the document shows, with the words that it shows.
 *  The one of the converter has the source of a Markdown title, and not the main
 *  title of an AsciiDoc document. */
function cleanToc(nodes: DocumentFragment): void {
  const toc = nodes.querySelector("#toc");
  const headings = Array.from(nodes.querySelectorAll("h1, h2, h3, h4, h5, h6")).filter((heading) => !toc?.contains(heading));
  // Asciidoctor gives no id to the main title, and no outline to a document with only it.
  const main = headings.find((heading) => heading.localName === "h1" && heading.parentNode === nodes && !heading.id);
  // A title with only an image has none in Markdown.
  const taken = new Set(Array.from(nodes.querySelectorAll("[id]"), (el) => el.id));
  let next = 1;
  for (const heading of headings) {
    if (heading.id || !titleText(heading)) continue;
    let id = heading === main ? "_document_top" : `_title-${next++}`;
    while (taken.has(id)) id = `_title-${next++}`;
    heading.id = id;
  }
  const titles = headings
    .map((heading) => ({ id: heading.id, level: heading === main ? 0 : levelOf(heading), text: titleText(heading) }))
    .filter(({ text }) => text);
  const list = toc?.querySelector(":scope > ul");
  if (titles.length > 0 && list) {
    list.replaceWith(outlineList(titles));
    return;
  }
  if (!toc && main?.id) nodes.prepend(newOutline(outlineList(titles)));
  // An outline with no titles beside it: the words are the ones that it has.
  for (const toc of Array.from(nodes.querySelectorAll("#toc"))) {
    for (const link of Array.from(toc.querySelectorAll("a"))) {
      const hadNotice = link.querySelector(".include-notice") !== null;
      for (const notice of Array.from(link.querySelectorAll(".include-notice"))) notice.remove();
      if (!hadNotice) continue;
      const texts = [link, ...Array.from(link.querySelectorAll("*"))].flatMap((el) => Array.from(el.childNodes)).filter(
        (node): node is Text => node.nodeType === 3,
      );
      for (const text of texts) text.nodeValue = text.nodeValue!.replace(/\s+/g, " ");
      if (texts[0]) texts[0]!.nodeValue = texts[0]!.nodeValue!.replace(/^\s+/, "");
      if (texts.length > 0) texts[texts.length - 1]!.nodeValue = texts[texts.length - 1]!.nodeValue!.replace(/\s+$/, "");
    }
  }
}

function clean(text: string, config: typeof CONFIG, isDrawing = false): DocumentFragment {
  const purifier = getPurifier();
  // In a browser that it does not support, the library gives the text as it came.
  const nodes = purifier.isSupported ? purifier.sanitize(text, config) : null;
  if (nodes) {
    // In a drawing, only a formula of a label has the style of the page.
    keepOwnClasses(Array.from(nodes.querySelectorAll(isDrawing ? ".katex [class]" : "[class]")));
    if (!isDrawing) {
      cleanToc(nodes);
    }
    keepInside(nodes, isDrawing);
    dropLocalFiles(nodes);
  }
  return nodes ?? document.createDocumentFragment();
}

/** The clean nodes of converter output, in a document that is not on the
 *  screen: nothing in them loads yet. There is no text form of them on purpose. */
export function sanitizeHtml(input: string): DocumentFragment {
  return clean(input, CONFIG);
}

/** The same for the drawing of a diagram, which keeps its style, and the classes
 *  that its style names. */
export function sanitizeDrawing(svg: string): DocumentFragment {
  return clean(svg, DRAWING_CONFIG, true);
}

/** The link of a document that a click or a middle click is on. Browsers also
 *  follow an area of an image map, a link in an SVG, and any element of MathML
 *  with an address. The path is of the event: no content can change it. */
export function clickedLink(event: MouseEvent): Element | null {
  if (event.button === 2) return null;
  for (const el of event.composedPath()) {
    if (!(el instanceof Element)) continue;
    if (/^(?:a|area)$/i.test(el.localName)) return el;
    if (el.namespaceURI === "http://www.w3.org/1998/Math/MathML" && linkAddress(el) !== null) return el;
  }
  return null;
}

export function linkAddress(link: Element): string | null {
  return link.getAttribute("href") ?? link.getAttribute("xlink:href");
}

/** The schemes a click opens in the program of the system, in a document and
 *  in an answer of the assistant alike. Nothing else may start a program. */
const EXTERNAL_SCHEME = /^(?:https?|mailto|tel):/i;
export function isExternalLink(href: string): boolean {
  return EXTERNAL_SCHEME.test(href);
}

const CONTROLS = "button, input, meter, output, progress, select, textarea";

/** Gives a click on a label to the control of its own document. The browser takes
 *  the first one of the page with that id, which can be in another pane. For the
 *  capture phase of an article. */
export function followLabel(event: MouseEvent): void {
  const article = event.currentTarget as Element;
  const target = event.target as Element;
  const label = target.closest<HTMLLabelElement>("label[for]");
  if (!label || !article.contains(label)) return;
  // What is inside a label and has its own action does not press the label.
  const inner = target.closest(`a[href], img, summary, audio[controls], video[controls], ${CONTROLS}`);
  if (inner && label.contains(inner)) return;
  const named = article.querySelector<HTMLElement>(`[id="${CSS.escape(label.htmlFor)}"]`);
  const control = named?.matches(CONTROLS) ? named : null;
  if (label.control === control) return;
  // Also with none of its own: the browser would press the one of the other pane.
  event.preventDefault();
  control?.focus({ preventScroll: true });
  control?.click();
}

/** Whether the browser itself goes to a heading with this click. */
function isPlainJump(event: MouseEvent): boolean {
  const link = clickedLink(event);
  return event.button === 0 && !!link?.matches("a[href^='#']") && !link.hasAttribute("xlink:href");
}

/** Follows the links of an outline with `follow`. Also the ones to a heading: the
 *  browser takes the first element of the page with that id, which can be of the
 *  app or of the other pane. */
export function watchOutline(toc: HTMLElement, follow: (event: MouseEvent) => void): void {
  const onClick = (event: MouseEvent) => {
    if (clickedLink(event)) follow(event);
  };
  toc.addEventListener("click", onClick);
  toc.addEventListener("auxclick", onClick);
}

/** The outline of an `.html` page, from the text of the file: the app does not read
 *  the page that is on the screen, which is of another origin. No script runs and
 *  nothing loads in this parser. */
export function htmlPageOutline(source: string, unreachable: string, jump: (id: string) => void): HTMLElement | null {
  const page = new DOMParser().parseFromString(source, "text/html");
  const titles = Array.from(page.querySelectorAll("h1, h2, h3, h4"))
    .filter((heading) => !heading.closest("noscript, [hidden]"))
    .map((heading) => ({ id: heading.id || null, level: levelOf(heading), text: titleText(heading) }))
    .filter(({ text }) => text);
  if (titles.length === 0) return null;
  const toc = newOutline(outlineList(titles, unreachable));
  watchOutline(toc, (event) => {
    event.preventDefault();
    jump(clickedLink(event)!.getAttribute("href")!.slice(1));
  });
  return toc;
}

/** Extract the converter's own #toc block without mounting a Preview.
 *  These are the same clean nodes the Preview shows, so Edit-only mode
 *  shares its heading extraction instead of maintaining another parser. */
export function extractTocFromHtml(input: string): HTMLElement | null {
  const toc = sanitizeHtml(input).querySelector<HTMLElement>("#toc");
  if (!toc) return null;
  holdToc(toc);
  watchOutline(toc, (event) => {
    if (!isPlainJump(event)) event.preventDefault();
  });
  return toc;
}
