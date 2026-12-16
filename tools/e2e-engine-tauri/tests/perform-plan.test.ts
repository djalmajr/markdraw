import { describe, expect, test } from "bun:test";
import { EngineError } from "e2e/engine";
import {
  parsePressKey,
  performScript,
  planTyping,
  throwIfActionError,
} from "../src/perform.ts";

describe("planTyping (per-character event plan for fill/type)", () => {
  test("each character dispatches keydown, keypress, beforeinput, value-set, input, keyup in order", () => {
    const plan = planTyping("ab", { replace: true });
    expect(plan[0]).toEqual({ type: "focus" });
    expect(plan[1]).toEqual({ type: "clear" });
    const forChar = (ch: string): string[] =>
      plan
        .filter(
          (s) =>
            (s.type === "keydown" ||
              s.type === "keypress" ||
              s.type === "keyup") &&
            s.key === ch,
        )
        .map((s) => s.type);
    // Exact interleaving for the whole plan (the mutation that drops the
    // `input` step breaks this sequence and the real filter test below).
    expect(plan.map((s) => s.type)).toEqual([
      "focus",
      "clear",
      "clear-input",
      "keydown",
      "keypress",
      "beforeinput",
      "set-value-at-cursor",
      "input",
      "keyup",
      "keydown",
      "keypress",
      "beforeinput",
      "set-value-at-cursor",
      "input",
      "keyup",
    ]);
    expect(forChar("a")).toEqual(["keydown", "keypress", "keyup"]);
    expect(
      plan.filter((s) => s.type === "input").map((s) => (s as { data: string }).data),
    ).toEqual(["a", "b"]);
  });

  test("appending type (replace=false) does not clear first", () => {
    const plan = planTyping("x", { replace: false });
    expect(plan[0]).toEqual({ type: "focus" });
    expect(plan.some((s) => s.type === "clear")).toBe(false);
    expect(plan.some((s) => s.type === "clear-input")).toBe(false);
  });

  test("the in-page perform source actually dispatches an input event (mutation guard)", () => {
    // "Make fill set the value without dispatching input" must be visible:
    // the shipped in-page source contains both the native-set path and a
    // dispatched 'input' InputEvent (built via evOf for cross-realm
    // targets) inside typeChar.
    const fillScript = performScript({ refId: "n1", action: { kind: "fill", value: "a", sensitive: false } });
    expect(fillScript).toContain("evOf(el, 'InputEvent')");
    expect(fillScript).toContain("('input', { bubbles: true, cancelable: true, data: ch");
    expect(performScript({ refId: "n1", action: { kind: "tap" } })).toContain(
      "insertText",
    );
  });
});

describe("parsePressKey", () => {
  test("parses named keys, characters and modifiers via the shared grammar", () => {
    expect(parsePressKey("Enter")).toEqual({
      modifiers: [],
      key: { kind: "named", name: "Enter" },
    });
    expect(parsePressKey("Control+a")).toEqual({
      modifiers: ["Control"],
      key: { kind: "char", char: "a" },
    });
    expect(parsePressKey("$")).toEqual({
      modifiers: [],
      key: { kind: "char", char: "$" },
    });
  });

  test("refuses keys outside the grammar as UNSUPPORTED_CAPABILITY", () => {
    try {
      parsePressKey("Ctrl+a");
      throw new Error("unreachable");
    } catch (err) {
      expect(err).toBeInstanceOf(EngineError);
      expect((err as EngineError).code).toBe("UNSUPPORTED_CAPABILITY");
    }
  });
});

describe("throwIfActionError", () => {
  test("maps NODE_STALE sentinels to a retryable EngineError", () => {
    try {
      throwIfActionError(
        { __e2eError: "NODE_STALE", message: "node n9 is gone" },
        { id: "n9", revision: "1" },
      );
      throw new Error("unreachable");
    } catch (err) {
      expect(err).toBeInstanceOf(EngineError);
      const e = err as EngineError;
      expect(e.code).toBe("NODE_STALE");
      expect(e.retryable).toBe(true);
    }
  });

  test("round-2 F4: a null or non-object perform result throws ENGINE_FAILURE", () => {
    for (const bad of [null, undefined, "ok", 42, true]) {
      try {
        throwIfActionError(bad, { id: "n1", revision: "" });
        throw new Error("unreachable");
      } catch (err) {
        expect(err).toBeInstanceOf(EngineError);
        expect((err as EngineError).code).toBe("ENGINE_FAILURE");
      }
    }
  });

  test("maps NOT_ACTIONABLE without retry, and passes ok results", () => {
    expect(() =>
      throwIfActionError({ ok: true }, { id: "n1", revision: "" }),
    ).not.toThrow();
    try {
      throwIfActionError(
        { __e2eError: "NOT_ACTIONABLE", message: "not editable" },
        { id: "n1", revision: "" },
      );
      throw new Error("unreachable");
    } catch (err) {
      const e = err as EngineError;
      expect(e.code).toBe("NOT_ACTIONABLE");
      expect(e.retryable).toBe(false);
    }
  });
});
