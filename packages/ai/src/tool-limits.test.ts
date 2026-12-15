import { describe, expect, it } from "bun:test";
import {
  DEFAULT_TOOL_CALL_LIMIT,
  activeToolsAfterLimits,
  countToolCalls,
  exhaustedTools,
  toolCallLimitFor,
} from "./tool-limits.ts";

type Step = { toolCalls: Array<{ toolName: string; toolCallId?: string }> };

function step(...names: string[]): Step {
  return { toolCalls: names.map((toolName, i) => ({ toolName, toolCallId: `c_${toolName}_${i}` })) };
}

describe("toolCallLimitFor", () => {
  it("defaults to DEFAULT_TOOL_CALL_LIMIT (8) for unnamed tools", () => {
    expect(DEFAULT_TOOL_CALL_LIMIT).toBe(8);
    expect(toolCallLimitFor("app__read")).toBe(8);
    expect(toolCallLimitFor("app__read", { other: 2 })).toBe(8);
  });

  it("uses the configured budget, including 0", () => {
    expect(toolCallLimitFor("app__read", { app__read: 2 })).toBe(2);
    expect(toolCallLimitFor("app__read", { app__read: 0 })).toBe(0);
  });
});

describe("countToolCalls", () => {
  it("counts by tool name across steps, not by call id", () => {
    const steps: Step[] = [
      // Two distinct call ids, same (namespaced MCP) tool name.
      {
        toolCalls: [
          { toolName: "server__tool", toolCallId: "a" },
          { toolName: "server__tool", toolCallId: "b" },
        ],
      },
      step("app__read"),
    ];
    expect(countToolCalls(steps)).toEqual(
      new Map([
        ["server__tool", 2],
        ["app__read", 1],
      ]),
    );
  });

  it("counts nothing for no finished steps", () => {
    expect(countToolCalls([]).size).toBe(0);
  });
});

describe("exhaustedTools / activeToolsAfterLimits", () => {
  it("exhausts a tool exactly at its configured limit", () => {
    const steps = [step("app__read")];
    expect(exhaustedTools(["app__read"], steps, { app__read: 1 })).toEqual(new Set(["app__read"]));
    expect(exhaustedTools(["app__read"], steps, { app__read: 2 })).toEqual(new Set());
  });

  it("applies the default limit of 8 when unset", () => {
    const eight = [step(...Array(8).fill("app__read"))];
    const seven = [step(...Array(7).fill("app__read"))];
    expect(exhaustedTools(["app__read"], seven)).toEqual(new Set());
    expect(exhaustedTools(["app__read"], eight)).toEqual(new Set(["app__read"]));
  });

  it("exhausts a limit-0 tool from the first step, before any call", () => {
    expect(exhaustedTools(["app__read"], [], { app__read: 0 })).toEqual(new Set(["app__read"]));
    expect(activeToolsAfterLimits(["app__read", "app__write"], [], { app__read: 0 })).toEqual([
      "app__write",
    ]);
  });

  it("keeps the caller's tool order for the survivors", () => {
    const steps = [step("b", "b")];
    expect(activeToolsAfterLimits(["a", "b", "c"], steps, { b: 2 })).toEqual(["a", "c"]);
  });

  it("returns [] for an empty tool list", () => {
    expect(activeToolsAfterLimits([], [step("app__read")])).toEqual([]);
    expect(exhaustedTools([], [step("app__read")])).toEqual(new Set());
  });

  it("counts a renamed MCP tool under its full namespaced name", () => {
    const steps = [step("myserver__search"), step("myserver__search")];
    expect(activeToolsAfterLimits(["myserver__search", "app__read"], steps, {
      "myserver__search": 2,
    })).toEqual(["app__read"]);
  });
});
