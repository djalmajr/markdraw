// A document is shown inside the page of the app, and can take any class. So the
// app never takes for its own an element that came with a document.

/** What holds a document: its article, its outline, and a diagram seen alone. */
const HOLDERS = ".doc-body, .diagram-viewer-transform";

/** The article itself is of the app, and what is in it is not. The outline came
 *  with the document, itself too. */
function isOfDocument(el: Element): boolean {
  return !!el.parentElement?.closest?.(HOLDERS) || !!el.closest?.("#toc");
}

/** `root.querySelector`, for an element of the app. */
export function findInApp<T extends Element = HTMLElement>(root: ParentNode, selector: string): T | null {
  for (const el of root.querySelectorAll<T>(selector)) if (!isOfDocument(el)) return el;
  return null;
}

/** `el.closest`, for an element of the app. */
export function closestInApp<T extends Element = HTMLElement>(el: Element | null | undefined, selector: string): T | null {
  let found = el?.closest<T>(selector) ?? null;
  while (found && isOfDocument(found)) found = found.parentElement?.closest<T>(selector) ?? null;
  return found;
}
