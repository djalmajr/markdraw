import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(resolve(process.cwd(), "src/styles/index.css"), "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/"[^"\n]*"|'[^'\n]*'/g, '""');

/** The declarations of the one rule with exactly this selector. */
function rule(selector: string): string[] {
  const found = [...css.matchAll(/(?:^|[}\n])\s*([^{}]+?)\s*\{([^{}]*)\}/g)].filter(([, name]) => name === selector);
  expect(found, selector).toHaveLength(1);
  return found[0]![2]!.split(";").map((line) => line.trim()).filter(Boolean);
}

describe("the styles of the app", () => {
  // One brace too many and the page of the app does not load at all.
  it("open and close each block", () => {
    let depth = 0;
    css.split("\n").forEach((line, i) => {
      for (const sign of line) depth += sign === "{" ? 1 : sign === "}" ? -1 : 0;
      expect(depth, `line ${i + 1}: ${line}`).toBeGreaterThanOrEqual(0);
    });
    expect(depth).toBe(0);
  });

  it("the headings of the MCP servers are 10px under the group before, and 6px over their cards", () => {
    expect(rule(".settings-mcp-list")).toContain("gap: 5px");
    expect(rule(".settings-mcp-group-title")).toEqual(expect.arrayContaining(["margin: 5px 0 1px", "font-size: 11px"]));
    expect(rule(".settings-mcp-group-title:first-child")).toEqual(["margin-top: 0"]);
  });
});
