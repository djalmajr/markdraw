/** Measures what CSS alone cannot know, right before the paper is drawn.
 *
 *  The document gets one query container (`.pane-view`, which has a definite
 *  width on paper). A formula is sized only if its widest part that cannot break
 *  (`.katex-html > .katex-base`) is wider than the room it has; what surrounds
 *  it — the padding of an admonition, a list bullet, a table cell — is measured
 *  on the screen (`--paper-around`, and `--paper-cell` for the padding of a cell)
 *  and subtracted in the `calc` of `@media print`.
 *  Tables keep `table-layout: auto`: the engine gives each column what it needs,
 *  and the measure only gives the cells what their column asks for: its longest
 *  word, or its widest formula. When that does not fit together the columns share
 *  the sheet from the smallest one up (`sharesOf`): a long path or a big formula
 *  does not break the short words beside it. A formula in a cell has the room of
 *  that share, so it never passes its column.
 *
 *  The sizes are the ones of the paper, whatever the size of the text on the screen.
 *
 *  Only finite numbers go to properties; a table with more than 100 columns or
 *  20,000 cells is left to the engine. Everything written here is a custom
 *  property or a `viewBox` matching the drawing's own size, so the screen does
 *  not change and all marks disappear when the document is drawn again. All the
 *  reads come before all the writes. */

const MAX = 100_000;
export const MAX_COLUMNS = 100;
export const MAX_CELLS = 20_000;
/** How many places of the grid the cells may take in all, with their spans. */
const MAX_PLACES = 200_000;
/** The widths that the columns are shared for, in px, each a little under a real
 *  one: three documents beside each other, two, an A5 sheet, an A4 or Letter one. The sheet
 *  is chosen later, so the parts of all of them are written, and the style of the
 *  paper takes the ones of the widest that fits (`@container` in `index.css`). What
 *  is left over goes to the columns that have more to show. */
export const SHEETS = { third: 200, narrow: 300, middle: 440, wide: 640 } as const;
/** The size of the text on paper: 12pt, in `@media print` of `asciidoc.css`. The
 *  one on the screen is chosen by the person. */
export const PAPER_FONT = 16;
const MEASURING = "paper-measuring";

/** Only a finite, positive number goes to a property. */
function finite(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.min(value, MAX) : 0;
}

function round(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

/** The box that gives a text its room on the screen, without adding containment. */
const BLOCK = "p, li, dd, dt, blockquote, div, section, figcaption, h1, h2, h3, h4, h5, h6, td, th";

interface Formula {
  el: HTMLElement;
  em: number;
  around: number;
  /** What the number of the formula takes at each side, in em. */
  tag: number;
}

interface Cell { el: HTMLTableCellElement; column: number; span: number }

interface MeasuredTable {
  table: HTMLTableElement;
  /** What each column asks for on paper, in px, with the padding. */
  asks: number[];
  /** Column of each cell in the real grid (with `rowspan`). */
  cells: Cell[];
  formulas: { el: HTMLElement; em: number; tag: number; width: number; cell: HTMLTableCellElement }[];
  around: number;
  /** From the size of the text on the screen to the one on paper. */
  scale: number;
}

/** The cells in the grid of the table, or undefined when it is too big to measure. */
function gridOf(table: HTMLTableElement): { cells: Cell[]; count: number } | undefined {
  const rows = Array.from(table.rows);
  const taken: boolean[][] = [];
  const cells: Cell[] = [];
  let places = 0;
  let count = 0;
  for (const [r, row] of rows.entries()) {
    let column = 0;
    for (const el of Array.from(row.cells)) {
      while (taken[r]?.[column]) column++;
      const span = Math.max(1, el.colSpan || 1);
      const height = Math.min(Math.max(1, el.rowSpan || 1), rows.length - r);
      places += span * height;
      if (column + span > MAX_COLUMNS || cells.length >= MAX_CELLS || places > MAX_PLACES) return undefined;
      for (let y = r; y < r + height; y++) (taken[y] ??= new Array<boolean>(MAX_COLUMNS).fill(false)).fill(true, column, column + span);
      cells.push({ el, column, span });
      column += span;
      count = Math.max(count, column);
    }
  }
  return { cells, count };
}

/** The part of the sheet that each column gets, 1 in all. With no room for all,
 *  the small ones get what they ask for, and the others the same width each. */
export function sharesOf(asks: readonly number[], room: number): number[] {
  const order = asks.map((_, i) => i).sort((a, b) => asks[a]! - asks[b]!);
  const given = [...asks];
  let left = room;
  order.forEach((column, done) => {
    given[column] = Math.min(asks[column]!, left / (order.length - done));
    left -= given[column]!;
  });
  const sum = given.reduce((total, width) => total + width, 0);
  return given.map((width) => (sum > 0 ? width / sum : 0));
}

/** The left and the right end of what `el` holds, inside its padding. */
function contentEnds(el: Element): readonly [left: number, right: number] {
  const { left, right } = el.getBoundingClientRect();
  const { paddingLeft, paddingRight, borderLeftWidth, borderRightWidth } = getComputedStyle(el);
  const px = (value: string) => parseFloat(value) || 0;
  return [left + px(paddingLeft) + px(borderLeftWidth), right - px(paddingRight) - px(borderRightWidth)];
}

/** What the text around `el` takes from the width of the document: a list, a
 *  quote, the icon of an admonition. The margins of the document itself do not
 *  count: they are of the screen, and in a wide window they are big. */
function aroundOf(el: Element, article: Element): number {
  const [outerLeft, outerRight] = contentEnds(article);
  const [left, right] = contentEnds(el);
  return round(Math.max(0, left - outerLeft) + Math.max(0, outerRight - right));
}

/** A line may end after the hyphen of a name, so the narrowest width of a cell has
 *  only a part of it. Its lines are added up here. With no spaces between words, as in
 *  Chinese, a whole sentence would be one name. */
const HYPHENED = /[-\u2010]/;
const NO_SPACES = /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/;

/** The width of the longest name with a hyphen in the cell, with what is around it
 *  there, as the padding of a code; 0 with none. A name can have a part in bold: the
 *  texts of one line of text are read together. */
function widestHyphened(cell: HTMLTableCellElement): number {
  if (!HYPHENED.test(cell.textContent ?? "")) return 0;
  const texts: { text: Text; start: number }[] = [];
  let all = "";
  let block: Element | undefined;
  const nodes = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  while (nodes.nextNode()) {
    const node = nodes.currentNode;
    if (node instanceof Text) {
      const its = blockOf(node, cell);
      if (its !== block) all += " ";
      block = its;
      texts.push({ text: node, start: all.length });
      all += node.data;
    } else if ((node as Element).localName === "br") all += " ";
  }
  let widest = 0;
  let first = 0;
  const range = document.createRange();
  for (const { 0: name, index } of all.matchAll(/\S+/g)) {
    if (!HYPHENED.test(name) || NO_SPACES.test(name)) continue;
    const end = index + name.length;
    while (texts[first]!.start + texts[first]!.text.length <= index) first++;
    let width = 0;
    let beside = 0;
    for (let i = first; i < texts.length && texts[i]!.start < end; i++) {
      const { text, start } = texts[i]!;
      range.setStart(text, Math.max(0, index - start));
      range.setEnd(text, Math.min(text.length, end - start));
      const lines = Array.from(range.getClientRects()).reduce((sum, line) => sum + finite(line.width), 0);
      // A formula is hidden here, and has a copy of its source.
      if (lines === 0) continue;
      width += lines;
      beside = Math.max(beside, besideText(text, cell));
    }
    widest = Math.max(widest, width + beside);
  }
  return widest;
}

/** The box whose lines have this text. */
function blockOf(text: Text, cell: Element): Element {
  let el = text.parentElement!;
  while (el !== cell && /^(inline|contents|$)/.test(getComputedStyle(el).display ?? "")) el = el.parentElement!;
  return el;
}

function besideText(text: Text, cell: Element): number {
  let sum = 0;
  for (let el = text.parentElement; el && el !== cell; el = el.parentElement) {
    const style = getComputedStyle(el);
    for (const side of [style.paddingLeft, style.paddingRight, style.borderLeftWidth, style.borderRightWidth]) sum += parseFloat(side) || 0;
  }
  return sum;
}

export function measurePaperWidths(roots: Iterable<HTMLElement>): void {
  const formulas: Formula[] = [];
  const drawings: { el: SVGSVGElement; width: number; height: number }[] = [];
  const tables: MeasuredTable[] = [];

  const articles: HTMLElement[] = [];
  for (const root of roots) {
    if (root.matches(".doc-body")) articles.push(root);
    else articles.push(...root.querySelectorAll<HTMLElement>(".doc-body"));
  }

  // ── All the reads of formulas, drawings and table grids.
  for (const article of articles) {
    const measured = new Map<HTMLTableElement, MeasuredTable>();
    const scale = PAPER_FONT / (finite(parseFloat(getComputedStyle(article).fontSize)) || PAPER_FONT);
    // A list has its indent in the size of the text, and a box its padding in px.
    const around = (el: Element) => round(aroundOf(el, article) * Math.max(1, scale));
    for (const table of article.querySelectorAll<HTMLTableElement>(".table-wrapper > table")) {
      const grid = gridOf(table);
      if (!grid?.count) continue;
      const item: MeasuredTable = {
        table, asks: new Array<number>(grid.count).fill(0), cells: grid.cells, formulas: [], around: around(table.parentElement!), scale,
      };
      measured.set(table, item);
      tables.push(item);
    }

    // `.katex-mathml` is a hidden copy for screen readers. Each `.katex-base`
    // is one part that cannot break; the span from first to last is not.
    for (const el of article.querySelectorAll<HTMLElement>(".katex")) {
      const html = el.querySelector<HTMLElement>(":scope > .katex-html");
      if (!html) continue;
      const font = finite(parseFloat(getComputedStyle(el).fontSize));
      let widest = 0;
      let number = 0;
      for (const part of html.children) {
        const width = finite(part.getBoundingClientRect().width);
        if (part.classList.contains("katex-tag")) number = width;
        else widest = Math.max(widest, width);
      }
      if (!font || !widest) continue;
      // The number is over the room of the formula, at its end, and the formula is in
      // the middle: the same is kept free at both sides, with a space between them.
      const tag = number ? round(number / font + 0.5) : 0;
      const em = round(widest / font + 2 * tag);
      // An admonition uses a table for its icon and content: that is not a table
      // of data, and what is around its content belongs in `--paper-around`.
      const cell = el.closest<HTMLTableCellElement>("td, th");
      const table = cell && measured.get(cell.closest("table")!);
      if (cell && table) table.formulas.push({ el, em, tag, width: widest + 2 * tag * font, cell });
      else {
        const box = el.closest<HTMLElement>(".katex-display") ?? el.parentElement?.closest<HTMLElement>(BLOCK) ?? article;
        formulas.push({ el, em, tag, around: around(box) });
      }
    }

    for (const el of article.querySelectorAll<SVGSVGElement>(".kroki svg:not([viewBox])")) {
      const width = finite(parseFloat(el.getAttribute("width") ?? ""));
      const height = finite(parseFloat(el.getAttribute("height") ?? ""));
      if (width && height) drawings.push({ el, width, height });
    }
  }

  // ── Give the measurable cells a min-content layout in one write, so reading
  //  their widths gives the longest unbreakable word plus the cell's padding.
  //  With "Wrap tables" on, a word may break anywhere: not here, or each would be
  //  as long as one letter.
  //  Formulas and images are hidden for this read: they can get smaller.
  //  A table that gets narrow for a moment loses the place where it was scrolled.
  const scrolled = new Map<Element, readonly [left: number, top: number]>();
  for (const { table } of tables) {
    for (let el = table.parentElement; el && !scrolled.has(el); el = el.parentElement) scrolled.set(el, [el.scrollLeft, el.scrollTop]);
  }
  const style = document.createElement("style");
  style.setAttribute("data-paper-measuring", "");
  style.textContent = `.${MEASURING}, .${MEASURING} :is(thead, tbody, tfoot, tr, th, td) { display: block !important; }
    .${MEASURING} :is(th, td) { width: min-content !important; min-width: 0 !important; max-width: none !important; white-space: normal !important; }
    .${MEASURING} :is(th, td), .${MEASURING} :is(th, td) * { overflow-wrap: normal !important; word-break: normal !important; }
    .${MEASURING} :is(.katex, img, svg) { display: none !important; }`;
  if (tables.length > 0) document.head.append(style);
  for (const { table } of tables) table.classList.add(MEASURING);

  // ── All the reads of the cells.
  const paddings = new Map<HTMLTableCellElement, number>();
  for (const { asks, cells, formulas: inside, scale } of tables) {
    const widths = new Map<HTMLTableCellElement, number>();
    for (const { el } of cells) {
      const width = finite(el.getBoundingClientRect().width);
      const [left, right] = contentEnds(el);
      const text = Math.max(right - left, widestHyphened(el));
      // One more: a letter goes to the next line for a part of a px.
      paddings.set(el, width - Math.max(0, right - left) + 1);
      widths.set(el, text);
    }
    for (const { cell, width } of inside) widths.set(cell, Math.max(widths.get(cell) ?? 0, width));
    // The cells of one column first: one over many columns asks only for what they lack.
    for (const { el, column, span } of [...cells].sort((one, other) => one.span - other.span)) {
      const lacks = widths.get(el)! * scale + paddings.get(el)! - asks.slice(column, column + span).reduce((sum, width) => sum + width, 0);
      if (lacks > 0) for (let c = column; c < column + span; c++) asks[c]! += lacks / span;
    }
  }

  // ── Restore the screen, then write all the paper marks.
  for (const { table } of tables) table.classList.remove(MEASURING);
  style.remove();
  for (const [el, [left, top]] of scrolled) {
    if (el.scrollLeft !== left) el.scrollLeft = left;
    if (el.scrollTop !== top) el.scrollTop = top;
  }

  const mark = (el: HTMLElement, em: number, tag: number, around: number) => {
    el.style.setProperty("--paper-em", String(em));
    el.style.setProperty("--paper-around", `${round(around)}px`);
    if (tag) el.style.setProperty("--paper-tag", `${tag}em`);
  };
  for (const { el, em, tag, around } of formulas) mark(el, em, tag, around);

  for (const { table, asks, cells, formulas: inside, around } of tables) {
    if (!asks.some((ask) => ask > 0)) continue;
    table.setAttribute("data-paper-measured", "");
    const shares = Object.entries(SHEETS).map(([name, width]) => [name, sharesOf(asks, Math.max(1, width - around))] as const);
    for (const { el, column, span } of cells) {
      const of = (widths: number[]) => round(widths.slice(column, column + span).reduce((sum, width) => sum + width, 0));
      el.style.setProperty("--paper-word", `${of(asks)}px`);
      for (const [name, parts] of shares) el.style.setProperty(`--paper-share-${name}`, String(of(parts)));
      el.style.setProperty("--paper-table-around", `${around}px`);
    }
    for (const { el, em, tag, cell } of inside) {
      mark(el, em, tag, around);
      el.style.setProperty("--paper-cell", `${round(paddings.get(cell)!)}px`);
    }
  }

  for (const { el, width, height } of drawings) {
    el.setAttribute("viewBox", `0 0 ${round(width)} ${round(height)}`);
  }
}
