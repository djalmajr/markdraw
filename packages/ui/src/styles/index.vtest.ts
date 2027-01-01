// MRK-115 cascade guard — the file tree's selected/focused marks must paint
// immediately, never via animation, and the focused row must keep a visible
// mark in the theme's primary colour.
//
// The 2026-12-18 bugbash probes (and a local WebKitGTK 2.54 repro,
// .tmp/mrk115/webkit-repro2b.py) showed the selected row computing
// rgba(0,0,0,0): the mark rode the 0.1s `transition: background` on
// `.tree-item`, and in the webview that transition — starting from
// transparent — stalls or restarts, so the highlight never reaches full
// alpha. This guard evaluates the cascade the browser would compute, not
// selector text (review F1, 2026-12-19): it loads the real index.css into
// the test document, renders the rows with their production state classes
// (file-tree-item.tsx:701) and asserts the winning values through
// getComputedStyle. A later equal-specificity rule, a grouped equivalent
// selector or a wrong colour are all caught, because the assertions read
// what wins — not what was written first.
//
// Obligations pinned here:
//   E1  the selected row's background does not animate (transition is none
//       or 0s) and paints the `--bg-selected` token, not transparent;
//   E2  the focused row keeps a visible outline (style not none, width > 0)
//       whose colour resolves from `--primary`;
//   E3  control: an unselected row keeps its hover background transition —
//       the fix must not kill the decorative hover animation;
//   E4  a row that is both selected and focused keeps both marks.
//
// CSS loading: index.css ships Tailwind v4 directives the happy-dom CSS
// engine cannot parse, so the guard strips exactly those (all `@import`s —
// bare module specifiers and relative files the test document cannot
// resolve — plus `@source`, `@custom-variant`, the `@theme` token block and
// bare `@layer` statements) and unwraps the `@layer base { … }` blocks:
// happy-dom drops layered blocks wholesale, which would lose the `:root`
// tokens the assertions read back. Unwrapped, the rules keep their order
// and the unlayered `.tree-item*` rules were unlayered anyway, so the
// cascade the rows compute is the app's. happy-dom resolves `var()` against
// custom properties visible on the document (probe: .soho reports
// mrk115-impl-20261219T130008.probe.rootvars.log), so the computed
// backgrounds/outlines carry the real token values.
// The decisive proof of the user-observable contract is the e2e
// (tests/e2e/tauri/bugbash/tree-open-file-row-marked.e2e.ts, run by the
// orchestrator); this guard fails on a source edit that re-introduces the
// cause or overrides the winning values.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

// Vitest runs with the package dir as cwd (both `bunx vitest` from
// packages/ui and `bun run --filter @markdraw/ui test`). `?raw` is not an
// option here: @tailwindcss/vite's transform filter matches
// /\.css(?:\?.*)?$/ — it would swallow ./index.css?raw and hand back the
// compiled stylesheet instead of the source text this guard edits against.
const cssSource = readFileSync(resolve(process.cwd(), "src/styles/index.css"), "utf8");

const ANIMATED_BACKGROUND = new Set(["background", "background-color", "all"]);

function seconds(time: string | undefined): number {
  if (!time || !/^\d*\.?\d+m?s$/.test(time)) return 0;
  return parseFloat(time) * (time.endsWith("ms") ? 0.001 : 1);
}

/** True when the computed transition animates the background (`background`,
 *  `background-color` or `all`) for a non-zero duration. Reads both the
 *  shorthand as happy-dom returns it ("none", "background 0.1s ease") and
 *  the longhands, because a later `transition-property` /
 *  `transition-duration` pair wins over an earlier `transition: none` while
 *  the shorthand still reads "none" (MRK-115 review round 2). Longhand
 *  durations repeat over the property list, as in CSS. */
function animatesBackground(cs: CSSStyleDeclaration): boolean {
  for (const layer of (cs.transition ?? "").split(",")) {
    const tokens = layer.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0 || tokens[0] === "none") continue;
    const time = tokens.find((t) => /^\d*\.?\d+m?s$/.test(t));
    if (tokens.some((t) => ANIMATED_BACKGROUND.has(t)) && seconds(time) > 0) return true;
  }
  const props = (cs.transitionProperty ?? "").split(",").map((t) => t.trim()).filter(Boolean);
  const durations = (cs.transitionDuration ?? "").split(",").map((t) => t.trim()).filter(Boolean);
  if (durations.length === 0) return false;
  return props.some(
    (prop, i) => ANIMATED_BACKGROUND.has(prop) && seconds(durations[i % durations.length]) > 0,
  );
}

/** Index of the "}" closing the "{" at `open`, or -1 when unbalanced. */
function closeBrace(css: string, open: number): number {
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === "{") depth++;
    else if (css[i] === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Remove the Tailwind v4 directives happy-dom cannot parse and unwrap the
 *  `@layer base` blocks (see the header comment for exactly which and why). */
function stripTailwindDirectives(source: string): string {
  let css = source;
  // Statement directives: every @import (module specifiers and relative
  // files are unresolvable from a string-injected stylesheet), the @source
  // scan roots, the @custom-variant registration and bare layer statements.
  css = css.replace(/^[ \t]*@import\b[^;]*;[ \t]*\r?\n?/gm, "");
  css = css.replace(/^[ \t]*@source\b[^;]*;[ \t]*\r?\n?/gm, "");
  css = css.replace(/^[ \t]*@custom-variant\b[^;]*;[ \t]*\r?\n?/gm, "");
  css = css.replace(/^[ \t]*@layer\s+[\w-]+\s*;[ \t]*\r?\n?/gm, "");
  // Block directives: @theme {...} is Tailwind's token mapping (dropped);
  // @layer base {...} holds the :root/.dark tokens and the resets —
  // unwrapped so happy-dom actually applies them.
  const block = /@(theme|layer)\s*(?:[\w-]+\s*)?\{/g;
  let out = "";
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = block.exec(css)) !== null) {
    const open = m.index + m[0].length - 1; // the "{"
    const close = closeBrace(css, open);
    if (close === -1) break; // unbalanced — leave the rest untouched
    const isTheme = m[1] === "theme";
    out += css.slice(last, m.index);
    if (!isTheme) out += css.slice(open + 1, close); // unwrap: keep contents
    last = close + 1;
    block.lastIndex = last;
  }
  out += css.slice(last);
  return out;
}

function computed(el: Element): CSSStyleDeclaration {
  return getComputedStyle(el);
}

/** A theme token as the live document defines it, e.g. "220 13% 90%". */
function themeVar(name: string): string {
  return computed(document.documentElement).getPropertyValue(name).trim();
}

const sameValue = (a: string, b: string): boolean =>
  a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();

describe("MRK-115 tree row marks paint immediately (cascade-evaluated)", () => {
  let unselected: HTMLElement;
  let selected: HTMLElement;
  let focused: HTMLElement;
  let both: HTMLElement;

  beforeAll(() => {
    const style = document.createElement("style");
    style.textContent = stripTailwindDirectives(cssSource);
    document.head.appendChild(style);
    // The state classes are the ones file-tree-item.tsx:701 puts on the row.
    const renderRow = (...state: string[]): HTMLElement => {
      const el = document.createElement("div");
      el.className = ["tree-item", ...state].join(" ");
      document.body.appendChild(el);
      return el;
    };
    unselected = renderRow();
    selected = renderRow("selected");
    focused = renderRow("focused");
    both = renderRow("selected", "focused");
    // The tokens the assertions resolve against must be in the document;
    // an empty read means the :root block did not load and every colour
    // assertion below would compare against nothing.
    expect(themeVar("--bg-selected"), ":root --bg-selected not visible in the test document").not.toBe("");
    expect(themeVar("--primary"), ":root --primary not visible in the test document").not.toBe("");
  });

  it("E1: the selected row's mark paints at once — background does not animate and is the --bg-selected token", () => {
    const bg = computed(selected).backgroundColor;
    expect(
      animatesBackground(computed(selected)),
      `selected row animates background (computed transition: "${computed(selected).transition}") — the mark would ride the hover transition (MRK-115)`,
    ).toBe(false);
    // The winning background must be the theme's selected token — not
    // transparent (the original bug's computed value), not empty (no rule)
    // and not another token: it is resolved through the cascade below.
    expect(sameValue(bg, `hsl(${themeVar("--bg-selected")})`)).toBe(true);
  });

  it("E2: the focused row keeps a visible mark — outline style set, width > 0, colour from --primary", () => {
    const cs = computed(focused);
    expect(["none", "initial", ""], `focused outline style is "${cs.outlineStyle}" — the mark is suppressed`).not.toContain(cs.outlineStyle);
    expect(parseFloat(cs.outlineWidth) > 0, `focused outline width is "${cs.outlineWidth}" — nothing visible`).toBe(true);
    // The colour must resolve from the theme's primary token, not a literal
    // or another token: happy-dom computes `hsl(var(--primary))` to the
    // token's value (probe log above), so the equality is the cascade's.
    expect(sameValue(cs.outlineColor, `hsl(${themeVar("--primary")})`)).toBe(true);
  });

  it("E3: control — an unselected row keeps its hover background transition", () => {
    // Over-fixing (dropping the base transition) would freeze hover feedback
    // too — the guard must not pass on that either.
    expect(
      animatesBackground(computed(unselected)),
      `unselected row no longer animates background (computed transition: "${computed(unselected).transition}") — hover feedback frozen`,
    ).toBe(true);
  });

  it("E4: a row that is selected and focused keeps both marks", () => {
    const cs = computed(both);
    expect(animatesBackground(cs), "selected+focused row animates background").toBe(false);
    expect(sameValue(cs.backgroundColor, `hsl(${themeVar("--bg-selected")})`)).toBe(true);
    expect(["none", "initial", ""], `selected+focused outline style is "${cs.outlineStyle}"`).not.toContain(cs.outlineStyle);
    expect(parseFloat(cs.outlineWidth) > 0).toBe(true);
    expect(sameValue(cs.outlineColor, `hsl(${themeVar("--primary")})`)).toBe(true);
  });
});

// MRK-124 — the same MRK-115 shape on the two menu triggers: `.rp-icon-btn`
// and `.ai-mp-trigger` animate their background, and an open menu shows
// through another background on `[data-open]`. The state must paint at once,
// and hover must keep its own transition. Cascade-evaluated as above: the
// document carries the real index.css and the assertions read what wins.
describe("MRK-124 open menu marks paint immediately (cascade-evaluated)", () => {
  let closedIconBtn: HTMLElement;
  let openIconBtn: HTMLElement;
  let closedTrigger: HTMLElement;
  let openTrigger: HTMLElement;

  beforeAll(() => {
    const style = document.createElement("style");
    style.textContent = stripTailwindDirectives(cssSource);
    document.head.appendChild(style);
    // `[data-open]` is what PopoverTrigger puts on the trigger (popover.vtest.tsx).
    const renderBtn = (cls: string, open: boolean): HTMLElement => {
      const el = document.createElement("button");
      el.className = cls;
      if (open) el.setAttribute("data-open", "");
      document.body.appendChild(el);
      return el;
    };
    closedIconBtn = renderBtn("rp-icon-btn", false);
    openIconBtn = renderBtn("rp-icon-btn", true);
    closedTrigger = renderBtn("ai-mp-trigger", false);
    openTrigger = renderBtn("ai-mp-trigger", true);
    expect(themeVar("--bg-selected"), ":root --bg-selected not visible in the test document").not.toBe("");
    expect(themeVar("--bg-hover-deep"), ":root --bg-hover-deep not visible in the test document").not.toBe("");
  });

  it("M1: the open icon button's mark paints at once — background does not animate and is the --bg-selected token", () => {
    expect(
      animatesBackground(computed(openIconBtn)),
      `open icon button animates background (computed transition: "${computed(openIconBtn).transition}") — the mark would ride the hover transition (MRK-124)`,
    ).toBe(false);
    expect(sameValue(computed(openIconBtn).backgroundColor, `hsl(${themeVar("--bg-selected")})`)).toBe(true);
  });

  it("M2: control — a closed icon button keeps its hover background transition", () => {
    expect(
      animatesBackground(computed(closedIconBtn)),
      `closed icon button no longer animates background (computed transition: "${computed(closedIconBtn).transition}") — hover feedback frozen`,
    ).toBe(true);
  });

  it("M3: the open model trigger's mark paints at once — background does not animate and is the --bg-hover-deep token", () => {
    expect(
      animatesBackground(computed(openTrigger)),
      `open model trigger animates background (computed transition: "${computed(openTrigger).transition}") — the mark would ride the hover transition (MRK-124)`,
    ).toBe(false);
    expect(sameValue(computed(openTrigger).backgroundColor, `hsl(${themeVar("--bg-hover-deep")})`)).toBe(true);
  });

  it("M4: control — a closed model trigger keeps its hover background transition", () => {
    expect(
      animatesBackground(computed(closedTrigger)),
      `closed model trigger no longer animates background (computed transition: "${computed(closedTrigger).transition}") — hover feedback frozen`,
    ).toBe(true);
  });
});
