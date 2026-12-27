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

/** The attributes with ids of other elements. */
const REFERENCES = [
  "for", "headers", "list",
  "aria-activedescendant", "aria-controls", "aria-describedby", "aria-details",
  "aria-errormessage", "aria-flowto", "aria-labelledby", "aria-owns",
];

let documents = 0;

/** Makes the elements of a document act only on each other. It needs all of them,
 *  so it runs when the library is done. */
function keepInside(nodes: DocumentFragment): void {
  const elements = Array.from(nodes.querySelectorAll("*"));
  const ids = new Set<string>();
  const renamed = new Set<string>();
  for (const el of elements) {
    if (!el.id) continue;
    const id = documentId(el.id);
    if (id !== el.id) {
      renamed.add(el.id);
      el.id = id;
    }
    ids.add(id);
  }
  const group = ++documents;
  for (const el of elements) {
    for (const name of REFERENCES) {
      const value = el.getAttribute(name);
      if (value === null) continue;
      const inside = value.split(/\s+/).map(documentId).filter((id) => ids.has(id)).join(" ");
      if (inside) el.setAttribute(name, inside);
      else el.removeAttribute(name);
    }
    // An animation of an SVG runs on the element of its address.
    if (/^(?:animate|animatecolor|animatemotion|animatetransform|set)$/i.test(el.localName)) {
      for (const name of ["href", "xlink:href"]) {
        const target = el.getAttribute(name);
        if (target !== null && !ids.has(documentId(target.replace(/^#/, "")))) el.removeAttribute(name);
      }
    }
    // A group of these is of the whole page: one closes or clears the others.
    const name = el.getAttribute("name");
    if (name && (el.localName === "details" || (el instanceof HTMLInputElement && el.type === "radio"))) {
      el.setAttribute("name", `${name}-document-${group}`);
    }
    // More than zero comes before everything of the app.
    if (Number.parseInt(el.getAttribute("tabindex") ?? "", 10) > 0) el.setAttribute("tabindex", "0");
    if (renamed.size === 0) continue;
    for (const { name, value } of Array.from(el.attributes)) {
      if (/href$/.test(name) ? !value.startsWith("#") : !value.includes("url(")) continue;
      el.setAttribute(name, value.replace(/#([^\s"')]+)/g, (all, id: string) => renamed.has(decoded(id)) ? `#document-${id}` : all));
    }
  }
}

function decoded(id: string): string {
  try {
    return decodeURIComponent(id);
  } catch {
    return id;
  }
}

function clean(text: string, config: typeof CONFIG): DocumentFragment {
  const purifier = getPurifier();
  // In a browser that it does not support, the library gives the text as it came.
  const nodes = purifier.isSupported ? purifier.sanitize(text, config) : null;
  if (nodes) {
    keepInside(nodes);
    dropLocalFiles(nodes);
  }
  return nodes ?? document.createDocumentFragment();
}

/** The clean nodes of converter output, in a document that is not on the
 *  screen: nothing in them loads yet. There is no text form of them on purpose. */
export function sanitizeHtml(input: string): DocumentFragment {
  return clean(input, CONFIG);
}

/** The same for the drawing of a diagram, which keeps its style. */
export function sanitizeDrawing(svg: string): DocumentFragment {
  return clean(svg, DRAWING_CONFIG);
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

/** Follows the links of an outline with `follow`. The browser itself only
 *  follows a plain click on a link to a heading. */
export function watchOutline(toc: HTMLElement, follow: (event: MouseEvent) => void): void {
  const onClick = (event: MouseEvent) => {
    const link = clickedLink(event);
    if (!link) return;
    const toHeading = link.matches("a[href^='#']") && !link.hasAttribute("xlink:href");
    if (event.button !== 0 || !toHeading) follow(event);
  };
  toc.addEventListener("click", onClick);
  toc.addEventListener("auxclick", onClick);
}

/** Extract the converter's own #toc block without mounting a Preview.
 *  These are the same clean nodes the Preview shows, so Edit-only mode
 *  shares its heading extraction instead of maintaining another parser. */
export function extractTocFromHtml(input: string): HTMLElement | null {
  const toc = sanitizeHtml(input).querySelector<HTMLElement>("#toc");
  if (!toc) return null;
  holdToc(toc);
  watchOutline(toc, (event) => event.preventDefault());
  return toc;
}
