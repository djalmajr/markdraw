// MRK-115 static guard — the file tree's selected/focused marks must paint
// immediately, never via animation.
//
// The 2026-12-18 bugbash probes (and a local WebKitGTK 2.54 repro,
// .tmp/mrk115/webkit-repro2b.py) showed the selected row computing
// rgba(0,0,0,0): the mark rode the 0.1s `transition: background` on
// `.tree-item`, and in the webview that transition — starting from
// transparent — stalls or restarts, so the highlight never reaches full
// alpha. These assertions pin the obligations that prevent that class of
// regression:
//   1. the rule painting the selected background cancels the inherited
//      background transition, so the mark paints at once;
//   2. the keyboard-focused row keeps a visible mark (no outline
//      suppression without a replacement);
//   3. control: the base row keeps its hover transition — the fix must not
//      kill the decorative hover animation.
// The decisive proof of the user-observable contract is the e2e
// (tests/e2e/tauri/bugbash/tree-open-file-row-marked.e2e.ts, run by the
// orchestrator); this guard fails on a source edit that re-introduces the
// cause.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Vitest runs with the package dir as cwd (both `bunx vitest` from
// packages/ui and `bun run --filter @markdraw/ui test`). `?raw` is not an
// option here: @tailwindcss/vite's transform filter matches
// /\.css(?:\?.*)?$/ — it would swallow ./index.css?raw and hand back the
// compiled stylesheet instead of the source text this guard edits against.
const css = readFileSync(resolve(process.cwd(), "src/styles/index.css"), "utf8");

/** The declaration block of a top-level rule, matched exactly (newline +
 *  selector + " {" + brace matching), or null when the rule is gone. */
function ruleBlock(selector: string): string | null {
  const needle = `\n${selector} {`;
  const start = css.indexOf(needle);
  if (start === -1) return null;
  const open = start + needle.length - 1; // the "{"
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === "{") depth++;
    else if (css[i] === "}") {
      depth--;
      if (depth === 0) return css.slice(open + 1, i);
    }
  }
  return null;
}

describe("MRK-115 tree row marks paint immediately", () => {
  it("E1: .tree-item.selected paints its mark immediately — the background transition is cancelled on the state", () => {
    const block = ruleBlock(".tree-item.selected");
    expect(block, ".tree-item.selected rule missing from index.css").not.toBeNull();
    const body = block!.replace(/\s+/g, " ");
    // the mark itself must stay
    expect(body).toContain("background: hsl(var(--bg-selected))");
    // ...and it must not animate: a transitioned background starting from
    // transparent can stall in the webview, leaving no mark (MRK-115).
    expect(body).toContain("transition: none");
  });

  it("E2: .tree-item.focused keeps a visible mark — the outline is not suppressed", () => {
    const block = ruleBlock(".tree-item.focused");
    expect(block, ".tree-item.focused rule missing from index.css").not.toBeNull();
    const outline = /outline:\s*([^;]+);/.exec(block!)![1].trim();
    expect(outline).not.toBe("none");
    expect(outline).not.toBe("");
  });

  it("control: .tree-item keeps its hover background transition", () => {
    const block = ruleBlock(".tree-item");
    expect(block, ".tree-item rule missing from index.css").not.toBeNull();
    // over-fixing (dropping the base transition) would freeze hover
    // feedback too — the guard must not pass on that either.
    expect(/transition:\s*background/.test(block!)).toBe(true);
  });
});