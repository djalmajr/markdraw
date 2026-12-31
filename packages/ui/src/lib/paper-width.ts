/** Measures what CSS alone cannot know, right before the paper is drawn.
 *
 *  The document gets one query container (`.pane-view`, which has a definite
 *  width on paper). A formula is sized only if its widest part that cannot break
 *  (`.katex-html > .katex-base`) is wider than the room it has; what surrounds
 *  it — the padding of an admonition, a list bullet, a table cell — is measured
 *  on the screen as a length of its own (`--paper-around`) or a share of the
 *  document (`--paper-share`) and subtracted in the `calc` of `@media print`.
 *  Tables keep `table-layout: auto`: the engine gives each column what it needs,
 *  and the measure only gives the cells what their column asks for: its longest
 *  word, or its widest formula. When that does not fit together the columns share
 *  the sheet from the smallest one up (`sharesOf`): a long path or a big formula
 *  does not break the short words beside it. A formula in a cell has the room of
 *  that share, so it never passes its column.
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
/** The width of the text of an A4 sheet, in em of that text, a little under the
 *  real one. The sheet is chosen later: on a wider one, what is left over goes
 *  to the columns that have more to show. */
const SHEET_EM = 40;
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
}

interface Cell { el: HTMLTableCellElement; column: number; span: number }

interface MeasuredTable {
  table: HTMLTableElement;
  /** What each column asks for, in em of the cell text, with the padding. */
  asks: number[];
  /** Column of each cell in the real grid (with `rowspan`). */
  cells: Cell[];
  formulas: { el: HTMLElement; em: number; width: number; cell: HTMLTableCellElement }[];
  around: number;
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

/** Horizontal insets between the document's container and the content box of
 *  `el` (list bullets, quotes, admonition icons and padding). Measured on the
 *  screen as a length of its own to subtract from `100cqi` on paper. */
function aroundOf(el: Element, container: Element): number {
  const outer = container.getBoundingClientRect();
  const rect = el.getBoundingClientRect();
  const style = getComputedStyle(el);
  const left = rect.left + (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.borderLeftWidth) || 0);
  const right = rect.right - (parseFloat(style.paddingRight) || 0) - (parseFloat(style.borderRightWidth) || 0);
  return round(Math.max(0, left - outer.left) + Math.max(0, outer.right - right));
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
  // Documents side by side share the sheet.
  const sheet = SHEET_EM / Math.max(1, articles.length);

  // ── All the reads of formulas, drawings and table grids.
  for (const article of articles) {
    const container = article.closest<HTMLElement>(".pane-view") ?? article;
    const measured = new Map<HTMLTableElement, MeasuredTable>();
    for (const table of article.querySelectorAll<HTMLTableElement>(".table-wrapper > table")) {
      const grid = gridOf(table);
      if (!grid?.count) continue;
      const item: MeasuredTable = {
        table, asks: new Array<number>(grid.count).fill(0), cells: grid.cells, formulas: [], around: aroundOf(table.parentElement!, container),
      };
      measured.set(table, item);
      tables.push(item);
    }

    // `.katex-mathml` is a hidden copy for screen readers. Each `.katex-base`
    // is one part that cannot break; the span from first to last is not.
    for (const el of article.querySelectorAll<HTMLElement>(".katex")) {
      const html = el.querySelector<HTMLElement>(":scope > .katex-html");
      if (!html) continue;
      let widest = 0;
      for (const part of html.children) {
        if (part.classList.contains("katex-tag")) continue;
        widest = Math.max(widest, finite(part.getBoundingClientRect().width));
      }
      const font = finite(parseFloat(getComputedStyle(el).fontSize));
      const em = font && widest ? round(widest / font) : 0;
      if (!em) continue;
      // An admonition uses a table for its icon and content: that is not a table
      // of data, and what is around its content belongs in `--paper-around`.
      const cell = el.closest<HTMLTableCellElement>("td, th");
      const table = cell && measured.get(cell.closest("table")!);
      if (cell && table) table.formulas.push({ el, em, width: widest, cell });
      else {
        const box = el.closest<HTMLElement>(".katex-display") ?? el.parentElement?.closest<HTMLElement>(BLOCK) ?? article;
        formulas.push({ el, em, around: aroundOf(box, container) });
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
  //  Formulas and images are hidden for this read: they can get smaller.
  //  A table that gets narrow for a moment loses the place where it was scrolled.
  const scrolled = new Map<Element, readonly [left: number, top: number]>();
  for (const { table } of tables) {
    for (let el = table.parentElement; el && !scrolled.has(el); el = el.parentElement) scrolled.set(el, [el.scrollLeft, el.scrollTop]);
  }
  const style = document.createElement("style");
  style.setAttribute("data-paper-measuring", "");
  style.textContent = `.${MEASURING}, .${MEASURING} :is(thead, tbody, tfoot, tr, th, td) { display: block !important; }
    .${MEASURING} :is(th, td) { width: min-content !important; }
    .${MEASURING} :is(.katex, img, svg) { display: none !important; }`;
  if (tables.length > 0) document.head.append(style);
  for (const { table } of tables) table.classList.add(MEASURING);

  // ── All the reads of the cells.
  const paddings = new Map<HTMLTableCellElement, number>();
  for (const { asks, cells, formulas: inside } of tables) {
    const widths = new Map<HTMLTableCellElement, number>();
    for (const { el } of cells) widths.set(el, finite(el.getBoundingClientRect().width));
    for (const { cell, width } of inside) {
      const { paddingLeft, paddingRight, borderLeftWidth, borderRightWidth } = getComputedStyle(cell);
      const padding = [paddingLeft, paddingRight, borderLeftWidth, borderRightWidth].reduce((sum, side) => sum + (parseFloat(side) || 0), 0);
      paddings.set(cell, padding);
      widths.set(cell, Math.max(widths.get(cell) ?? 0, width + padding));
    }
    // The cells of one column first: one over many columns asks only for what they lack.
    for (const { el, column, span } of [...cells].sort((one, other) => one.span - other.span)) {
      const font = finite(parseFloat(getComputedStyle(el).fontSize));
      const lacks = (font ? widths.get(el)! / font : 0) - asks.slice(column, column + span).reduce((sum, width) => sum + width, 0);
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

  const mark = (el: HTMLElement, em: number, around: number, share = 1) => {
    el.style.setProperty("--paper-em", String(em));
    el.style.setProperty("--paper-around", `${round(around)}px`);
    el.style.setProperty("--paper-share", String(share));
  };
  for (const { el, em, around } of formulas) mark(el, em, around);

  for (const { table, asks, cells, formulas: inside, around } of tables) {
    const shares = sharesOf(asks, sheet);
    if (!shares.some((share) => share > 0)) continue;
    table.setAttribute("data-paper-measured", "");
    const given = new Map<HTMLTableCellElement, number>();
    for (const { el, column, span } of cells) {
      const of = (widths: number[]) => round(widths.slice(column, column + span).reduce((sum, width) => sum + width, 0));
      const share = of(shares);
      given.set(el, share);
      el.style.setProperty("--paper-word", `${of(asks)}em`);
      el.style.setProperty("--paper-share", String(share));
      el.style.setProperty("--paper-table-around", `${around}px`);
    }
    for (const { el, em, cell } of inside) {
      const share = given.get(cell)!;
      mark(el, em, share * around + paddings.get(cell)! + 1, share);
    }
  }

  for (const { el, width, height } of drawings) {
    el.setAttribute("viewBox", `0 0 ${round(width)} ${round(height)}`);
  }
}
