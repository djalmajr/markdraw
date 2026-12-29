import { describe, expect, it } from "bun:test";
import { markTold, refusalName, untoldRefusals } from "./watch-refused.ts";

describe("untoldRefusals", () => {
  it("tells each refused folder once, across list changes", () => {
    const told = new Set<string>();
    expect(untoldRefusals(["/ws/a", "/ws/b"], told)).toEqual(["/ws/a", "/ws/b"]);
    markTold(["/ws/a", "/ws/b"], told);
    // The same list again, and a list that only adds one folder.
    expect(untoldRefusals(["/ws/a", "/ws/b"], told)).toEqual([]);
    expect(untoldRefusals(["/ws/a", "/ws/c"], told)).toEqual(["/ws/c"]);
  });

  it("a folder that is gone never reaches the message", () => {
    // The backend reports only folders that still exist, so an empty
    // refusal list has nothing to tell.
    const told = new Set<string>();
    expect(untoldRefusals([], told)).toEqual([]);
    markTold([], told);
    expect(told.size).toBe(0);
  });

  it("duplicates in one refusal list are told once", () => {
    const told = new Set<string>();
    const fresh = untoldRefusals(["/ws/a", "/ws/a"], told);
    expect(fresh).toEqual(["/ws/a"]);
    markTold(fresh, told);
    expect(untoldRefusals(["/ws/a"], told)).toEqual([]);
  });
});

describe("refusalName", () => {
  it("names the folder itself, not the whole path", () => {
    expect(refusalName("/ws/docs")).toBe("docs");
    expect(refusalName("/ws/docs/")).toBe("docs");
    expect(refusalName("docs")).toBe("docs");
  });
});
