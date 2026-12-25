// Converter-output helpers shared by the Preview, the Outline and the app
// state. Plain TypeScript (no JSX) so non-UI test runners can import it.

import { holdToc } from "./held-address.ts";

const BLOCKED_TAGS = new Set([
  "applet",
  "base",
  "embed",
  "frame",
  "frameset",
  "iframe",
  "link",
  "meta",
  "object",
  "script",
  "style",
]);

const URL_ATTRIBUTES = new Set(["action", "formaction", "href", "src", "xlink:href"]);

function isUnsafeUrl(rawValue: string): boolean {
  const normalized = rawValue.replace(/[\u0000-\u001F\u007F\s]+/g, "").toLowerCase();
  return normalized.startsWith("javascript:")
    || normalized.startsWith("vbscript:")
    || normalized.startsWith("data:text/html");
}

/** Sanitize converter output before it is inserted into a live document. */
export function sanitizeHtmlFragment(input: string): string {
  const doc = new DOMParser().parseFromString(input, "text/html");

  for (const el of Array.from(doc.querySelectorAll("*"))) {
    const tagName = el.tagName.toLowerCase();
    if (BLOCKED_TAGS.has(tagName)) {
      el.remove();
      continue;
    }

    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name.startsWith("on") || name === "srcdoc") {
        el.removeAttribute(attr.name);
        continue;
      }

      if (URL_ATTRIBUTES.has(name) && isUnsafeUrl(attr.value)) {
        el.removeAttribute(attr.name);
      }
    }
  }

  return doc.body.innerHTML;
}

/** Extract the converter's own #toc block without mounting a Preview.
 *  This is the same sanitized HTML the Preview inserts, so Edit-only mode
 *  shares its heading extraction instead of maintaining another parser. */
export function extractTocFromHtml(input: string): HTMLElement | null {
  const doc = new DOMParser().parseFromString(sanitizeHtmlFragment(input), "text/html");
  const toc = doc.querySelector<HTMLElement>("#toc");
  if (toc) holdToc(toc);
  return toc;
}
