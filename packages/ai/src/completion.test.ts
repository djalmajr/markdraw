import { describe, expect, it } from "bun:test";
import {
  NUDGE_INSTRUCTION,
  classifyCompletion,
  isPendingLookupText,
} from "./completion.ts";

describe("classifyCompletion", () => {
  it("classifies empty and whitespace-only text as empty", () => {
    expect(classifyCompletion("", true)).toBe("empty");
    expect(classifyCompletion("   \n", true)).toBe("empty");
    expect(classifyCompletion("", false)).toBe("empty");
  });

  it("classifies English promise phrases after tools as pending", () => {
    expect(classifyCompletion("I'll check the calendar now.", true)).toBe("pending");
    expect(classifyCompletion("Let me look into that for you.", true)).toBe("pending");
    expect(classifyCompletion("I'm checking your files.", true)).toBe("pending");
    expect(classifyCompletion("Just a moment…", true)).toBe("pending");
  });

  it("classifies Portuguese promise phrases after tools as pending", () => {
    expect(classifyCompletion("Vou consultar a agenda.", true)).toBe("pending");
    expect(classifyCompletion("Deixa eu verificar.", true)).toBe("pending");
    expect(classifyCompletion("Um momento, estou verificando.", true)).toBe("pending");
    expect(classifyCompletion("Vou só checar isso.", true)).toBe("pending");
  });

  it("classifies a real answer after tools as final", () => {
    expect(classifyCompletion("Your appointment is at 3pm.", true)).toBe("final");
    // Only the LAST sentence counts: a promise up front followed by the
    // data is a real answer.
    expect(classifyCompletion("Let me check. The meeting is at 3pm.", true)).toBe("final");
  });

  it("does not treat a long answer ending in a promise phrase as pending (280-char ceiling)", () => {
    const long = `${"x".repeat(300)} I'll check that next.`;
    expect(classifyCompletion(long, true)).toBe("final");
  });

  it("never classifies a no-tools run as pending", () => {
    expect(classifyCompletion("I'll check that for you.", false)).toBe("final");
    expect(classifyCompletion("Vou consultar a agenda.", false)).toBe("final");
  });
});

describe("isPendingLookupText", () => {
  it("requires the promise to be in the last sentence", () => {
    expect(isPendingLookupText("Let me check the files. Done — here are the results.")).toBe(false);
    expect(isPendingLookupText("Here are the results. Let me check one more.")).toBe(true);
  });

  it("is false for empty text", () => {
    expect(isPendingLookupText("")).toBe(false);
    expect(isPendingLookupText("   ")).toBe(false);
  });
});

describe("NUDGE_INSTRUCTION", () => {
  it("tells the model it looked but did not answer, and to answer from what it found", () => {
    expect(NUDGE_INSTRUCTION).toContain("did not answer");
    expect(NUDGE_INSTRUCTION).toContain("from what you found");
    expect(NUDGE_INSTRUCTION).toContain("what is missing");
  });
});
