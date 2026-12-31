/** Lets what is wider than the text of the preview scroll, each thing in the smallest
 *  box that can. A mark (`data-wide`, and `--wide-room` when the box starts far from the
 *  edge) is on the page only: it is not in the document.
 *
 *  A read of the layout after a write lays the whole document out again. So all the
 *  boxes are read, and then all are written: the cost is of how deep they are, one in
 *  the other, and not of how many. */

/** A box that passes the edges of the text, with the ones in it that do. */
interface Wide {
  canScroll: boolean;
  el: HTMLElement;
  inRow: boolean;
  inside: Wide[];
  /** It is in the edges now. When it is not, the box around it has to scroll. */
  isDone: boolean;
}

/** `left` is only of a document that has text from right to left. */
interface Edges {
  left: number;
  right: number;
  rtl: HTMLElement[];
}

const OWN_EDGE = /auto|scroll|hidden|clip/;

const isRtl = (el: Element) => getComputedStyle(el).direction === "rtl";

/** A drawing that is written in the document cannot scroll by itself. Its wrapper
 *  has no box until the drawing is wider than the text. */
export function wrapDrawingsForScroll(container: HTMLElement): void {
  for (const svg of container.querySelectorAll("svg")) {
    if (svg.parentElement?.closest("svg, .katex, .mermaid, .kroki, .doc-svg-scroll")) continue;
    const wrapper = document.createElement("div");
    wrapper.className = "doc-svg-scroll";
    svg.replaceWith(wrapper);
    wrapper.append(svg);
  }
}

function boxFits(el: Element, edges: Edges): boolean {
  const { left, right } = el.getBoundingClientRect();
  return right <= edges.right && (edges.rtl.length === 0 || left >= edges.left || !isRtl(el));
}

/** Whether what is in `el` is in the edges too. */
function contentFits(el: Element, edges: Edges): boolean {
  const { left, right } = el.getBoundingClientRect();
  if (edges.rtl.length === 0) return Math.max(right, left + el.scrollWidth) <= edges.right;
  // What passes the left edge is not in the `scrollWidth` of a box from left to right.
  const passes = (one: Element) => one !== el && !contentFits(one, { ...edges, rtl: [one as HTMLElement] })
    && !(boxFits(one, edges) && OWN_EDGE.test(getComputedStyle(one).overflowX));
  if (edges.rtl.some((one) => el.contains(one) && passes(one))) return false;
  if (!isRtl(el)) return Math.max(right, left + el.scrollWidth) <= edges.right;
  return right <= edges.right && Math.min(left, right - el.scrollWidth) >= edges.left;
}

function findWide(box: Element, edges: Edges): Wide[] {
  const found: Wide[] = [];
  let inRow: boolean | undefined;
  for (const el of box.children as HTMLCollectionOf<HTMLElement>) {
    if (contentFits(el, edges)) continue;
    const { display, overflowX, position } = getComputedStyle(el);
    if (position === "absolute" || position === "fixed") continue;
    const fits = boxFits(el, edges);
    // The box of an admonition cuts its corners, and what is wide with them.
    if (fits && OWN_EDGE.test(overflowX) && !el.matches(".admonitionblock")) continue;
    inRow ??= /flex|grid/.test(getComputedStyle(box).display);
    // The others have no box of their own, or lose the sign of a list in it.
    const canScroll = /^(?:block|flow-root|flex|grid|inline-\w+)$/.test(display);
    found.push({ canScroll, el, inRow, inside: fits ? findWide(el, edges) : [], isDone: false });
  }
  return found;
}

/** From the innermost boxes out. */
function byDepth(found: Wide[], levels: Wide[][] = []): { height: number; levels: Wide[][] } {
  let height = 0;
  for (const one of found) {
    const inner = byDepth(one.inside, levels).height;
    (levels[inner] ??= []).push(one);
    height = Math.max(height, inner + 1);
  }
  return { height, levels };
}

function letScroll(boxes: Wide[], edges: Edges): void {
  const wide = boxes.filter((one) => {
    one.isDone = one.inside.length > 0 && one.inside.every((inner) => inner.isDone) && contentFits(one.el, edges);
    return !one.isDone && one.canScroll;
  });
  for (const { el } of wide) el.setAttribute("data-wide", "");
  const rooms = wide.map((one) => {
    one.isDone = boxFits(one.el, edges);
    if (one.isDone) return 0;
    // It starts far from the edge of the text: it has the room that is left. In a row,
    // that would crush the last ones, so the row scrolls.
    const { left, right } = one.el.getBoundingClientRect();
    return one.inRow ? 0 : Math.floor(edges.rtl.length > 0 && isRtl(one.el) ? right - edges.left : edges.right - left);
  });
  for (const [i, one] of wide.entries()) {
    if (one.isDone) continue;
    one.isDone = rooms[i]! > 0;
    if (one.isDone) one.el.style.setProperty("--wide-room", `${rooms[i]}px`);
    else one.el.removeAttribute("data-wide");
  }
}

/** The article cuts at its edge what is wider than it. A table, a code block, an image
 *  and a diagram have their own scroll; this gives one to anything else that does not
 *  fit, and to nothing when all of it does. */
function markWideContent(article: HTMLElement): void {
  const { left } = article.getBoundingClientRect();
  const rtl = Array.from(article.querySelectorAll<HTMLElement>('[dir], [style*="direction"]')).filter(isRtl);
  if (isRtl(article)) rtl.push(article);
  const edges: Edges = { left: left - 1, right: left + article.clientWidth + 1, rtl };
  const cuts = [article, ...article.querySelectorAll(".admonitionblock")];
  if (rtl.length === 0 && cuts.every((box) => box.scrollWidth <= box.clientWidth)) return;
  const drawings = Array.from(article.querySelectorAll<HTMLElement>(".doc-svg-scroll:not([data-wide])")).filter((wrapper) => {
    if (!wrapper.firstElementChild || boxFits(wrapper.firstElementChild, edges)) return false;
    let scroller = wrapper.parentElement!;
    while (scroller !== article && !OWN_EDGE.test(getComputedStyle(scroller).overflowX)) scroller = scroller.parentElement!;
    return scroller === article;
  });
  for (const wrapper of drawings) wrapper.setAttribute("data-wide", "");
  for (const level of byDepth(findWide(article, edges)).levels) letScroll(level, edges);
}

/** What the person reads: a thing at the top of the pane, and where it was. */
interface Place {
  el: Element;
  scrollTop: number;
  top: number;
}

const places = new WeakMap<Element, Place>();
const widths = new WeakMap<Element, number>();
/** Where the pane was before the document got a new text. */
const kept = new WeakMap<Element, number>();

const paneOf = (article: Element) => article.closest<HTMLElement>(".content");

function placeIn(article: HTMLElement, pane: HTMLElement): Place | undefined {
  if (pane.scrollTop === 0) return undefined;
  const { height, top } = pane.getBoundingClientRect();
  const { left, right } = article.getBoundingClientRect();
  // There can be nothing in the first pixels: the distance between two paragraphs.
  const found = [3, 12, 24, 40].flatMap((y) => document.elementsFromPoint?.((left + right) / 2, top + y) ?? [])
    .filter((el) => el !== article && article.contains(el));
  // Something taller than the pane can have in it what changes its size.
  const el = found.find((one) => one.getBoundingClientRect().height <= height) ?? found[0];
  return el && { el, scrollTop: pane.scrollTop, top: el.getBoundingClientRect().top };
}

/** To run when the pane scrolls: a new width moves the text before anybody can ask. */
export function rememberPlace(article: HTMLElement): void {
  const pane = paneOf(article);
  const place = pane && placeIn(article, pane);
  if (place) places.set(article, place);
  else places.delete(article);
}

/** To run when the document gets a new text, which has no marks yet: nothing in it says
 *  where the person was. The pane stays where it was, also when the text without the
 *  marks is shorter and the pane has to go up until they are back. */
export function keepScroll(article: HTMLElement, scrollTop: number): void {
  // A second text can come before the layout of the first one.
  kept.set(article, scrollTop && Math.max(scrollTop, kept.get(article) ?? 0));
  places.delete(article);
}

/** Runs after a layout. The text that the person reads stays where it is: the web page
 *  of Linux and of the Mac does not do it by itself. */
export function measureWideContent(article: HTMLElement): void {
  const width = article.clientWidth;
  // A pane that is not on the screen.
  if (width === 0) return;
  const pane = paneOf(article);
  const known = places.get(article);
  const wanted = kept.get(article);
  kept.delete(article);
  // At the end, and not in a place where somebody took it since.
  const isCut = pane && wanted !== undefined && wanted > pane.scrollTop
    && pane.scrollTop >= pane.scrollHeight - pane.clientHeight - 1;
  const isNewWidth = widths.get(article) !== width;
  // The one from before the new width, when nobody scrolled since.
  const place = pane && (isNewWidth && known && known.scrollTop === pane.scrollTop && article.contains(known.el)
    ? known
    : placeIn(article, pane));
  const marked = isNewWidth
    ? Array.from(article.querySelectorAll<HTMLElement>("[data-wide]"), (el) => [el, el.scrollLeft] as const)
    : [];
  for (const [el] of marked) {
    el.removeAttribute("data-wide");
    el.style.removeProperty("--wide-room");
  }
  markWideContent(article);
  for (const [el, left] of marked) if (left !== 0) el.scrollLeft = left;
  widths.set(article, width);
  if (!pane) return;
  if (isCut) pane.scrollTop = wanted;
  else if (place && wanted === undefined) {
    const moved = place.el.getBoundingClientRect().top - place.top;
    if (Math.abs(moved) >= 1) pane.scrollTop += moved;
  }
  rememberPlace(article);
}
