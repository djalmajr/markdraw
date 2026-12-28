// MRK-338: what happy-dom keeps of the searches in a page goes away with the test.
import { PropertySymbol } from "happy-dom";
import { describe, expect, it } from "vitest";

const kept = () => (document as unknown as Record<symbol, unknown[]>)[PropertySymbol.affectsCache]!.length;

describe("the searches of one test", () => {
  it("are kept by the document while the test runs, also when its elements are gone", () => {
    for (let i = 0; i < 50; i += 1) {
      const row = document.body.appendChild(document.createElement("p"));
      expect(row.matches("p")).toBe(true);
      row.remove();
    }
    expect(kept()).toBeGreaterThanOrEqual(50);
  });

  it("are not there in the next test, and the page has nothing new", () => {
    expect(kept()).toBe(0);
    expect(Array.from(document.childNodes, (node) => node.nodeName)).toEqual(["HTML"]);
  });
});
