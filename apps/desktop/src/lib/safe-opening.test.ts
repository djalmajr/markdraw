import { describe, expect, it } from "bun:test";
import { takeSafeOpening } from "./safe-opening.ts";

describe("takeSafeOpening", () => {
  it("reads the mark of the address and drops it", () => {
    const saved = { location: globalThis.location, history: globalThis.history };
    const replaced: string[] = [];
    Object.defineProperty(globalThis, "location", {
      value: { search: "?a=1&__markdraw_safe=1", pathname: "/", hash: "" },
      configurable: true,
    });
    Object.defineProperty(globalThis, "history", {
      value: { replaceState: (_state: unknown, _title: string, url: string) => replaced.push(url) },
      configurable: true,
    });
    try {
      expect(takeSafeOpening()).toBe(true);
      expect(replaced).toEqual(["/?a=1"]);
      // A usual load of the same address is not safe again.
      Object.defineProperty(globalThis, "location", {
        value: { search: "?a=1", pathname: "/", hash: "" },
        configurable: true,
      });
      expect(takeSafeOpening()).toBe(false);
    } finally {
      Object.defineProperty(globalThis, "location", { value: saved.location, configurable: true });
      Object.defineProperty(globalThis, "history", { value: saved.history, configurable: true });
    }
  });
});
