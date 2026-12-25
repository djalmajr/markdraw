// Converter-output helpers shared by the Preview, the Outline and the app
// state. Plain TypeScript (no JSX) so non-UI test runners can import it.

import DOMPurify, { type Config } from "dompurify";

// The library decides what is safe. This is only what the app needs on top.
const CONFIG = {
  // The page gets these nodes, never a text of them that is read again.
  RETURN_DOM_FRAGMENT: true,
  // KaTeX writes `semantics` and `annotation`. The rest is of SVG: labels in
  // HTML, repeated shapes and animations. The library itself takes out an
  // animation of an address, and the hook below an address of `use`.
  ADD_TAGS: ["semantics", "annotation", "foreignobject", "use", "animate", "set"],
  HTML_INTEGRATION_POINTS: { "annotation-xml": true, foreignobject: true },
  ADD_ATTR: ["from", "to"],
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

function clean(text: string, config: typeof CONFIG): DocumentFragment {
  const purifier = getPurifier();
  // In a browser that it does not support, the library gives the text as it came.
  const nodes = purifier.isSupported ? purifier.sanitize(text, config) : null;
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

/** Shows converter output in `container`: the same nodes that were cleaned. */
export function showSanitizedHtml(container: Element, input: string): void {
  container.replaceChildren(document.importNode(sanitizeHtml(input), true));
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
  if (toc) watchOutline(toc, (event) => event.preventDefault());
  return toc;
}
