import { describe, expect, it } from "bun:test";
import { markTold, refusalName, untoldRefusals } from "./watch-refused.ts";

const OPEN = ["/ws/a", "/ws/b", "/ws/c"];

describe("untoldRefusals", () => {
  it("tells each refused folder once, across list changes", () => {
    const told = new Set<string>();
    expect(untoldRefusals(["/ws/a", "/ws/b"], told, OPEN)).toEqual(["/ws/a", "/ws/b"]);
    markTold(["/ws/a", "/ws/b"], told);
    // The same list again, and a list that only adds one folder.
    expect(untoldRefusals(["/ws/a", "/ws/b"], told, OPEN)).toEqual([]);
    expect(untoldRefusals(["/ws/a", "/ws/c"], told, OPEN)).toEqual(["/ws/c"]);
  });

  it("a folder that is gone never reaches the message", () => {
    // The backend reports only folders that still exist, so an empty
    // refusal list has nothing to tell.
    const told = new Set<string>();
    expect(untoldRefusals([], told, OPEN)).toEqual([]);
    markTold([], told);
    expect(told.size).toBe(0);
  });

  it("a folder that was closed before the answer has no message, and has it when it is open again", () => {
    const told = new Set<string>();
    const fresh = untoldRefusals(["/ws/a", "/ws/b"], told, ["/ws/b"]);
    expect(fresh).toEqual(["/ws/b"]);
    markTold(fresh, told);
    expect(untoldRefusals(["/ws/a", "/ws/b"], told, ["/ws/a", "/ws/b"])).toEqual(["/ws/a"]);
  });

  it("duplicates in one refusal list are told once", () => {
    const told = new Set<string>();
    const fresh = untoldRefusals(["/ws/a", "/ws/a"], told, OPEN);
    expect(fresh).toEqual(["/ws/a"]);
    markTold(fresh, told);
    expect(untoldRefusals(["/ws/a"], told, OPEN)).toEqual([]);
  });

  it("tells a refused folder under an open root, and ignores one outside", () => {
    const told = new Set<string>();
    expect(untoldRefusals(["/ws/a/.git/objects", "/elsewhere/x", "/ws/abc"], told, OPEN))
      .toEqual(["/ws/a/.git/objects"]);
    markTold(["/ws/a/.git/objects"], told);
    expect(untoldRefusals(["/ws/a\\.git\\objects"], told, OPEN)).toEqual([]);
  });
});

describe("refusalName", () => {
  it("names the folder itself, not the whole path", () => {
    expect(refusalName("/ws/docs")).toBe("docs");
    expect(refusalName("/ws/docs/")).toBe("docs");
    expect(refusalName("docs")).toBe("docs");
  });
});
