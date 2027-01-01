// MRK-245 — the Enter and Escape of an input method belong to the word being
// written. The obligations, in both directions: what the browser marks as mid
// composition, and the last key WebKit sends after it (isComposing already
// false, keyCode 229), must not reach the app; a plain key of the person must.
import { describe, expect, it } from "vitest";
import { isInputMethodKey } from "./input-method.ts";

function key(keyName: string, marks: { isComposing?: boolean; keyCode?: number } = {}): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key: keyName });
  if (marks.isComposing !== undefined) Object.defineProperty(event, "isComposing", { value: marks.isComposing });
  if (marks.keyCode !== undefined) Object.defineProperty(event, "keyCode", { value: marks.keyCode });
  return event;
}

describe("the keys an input method still holds", () => {
  it("takes the Enter of a word being composed", () => {
    expect(isInputMethodKey(key("Enter", { isComposing: true }))).toBe(true);
  });

  it("takes the Enter WebKit sends after the composition, at keyCode 229", () => {
    // WebKit ends the composition first: isComposing is already false there.
    expect(isInputMethodKey(key("Process", { isComposing: false, keyCode: 229 }))).toBe(true);
  });

  it("takes the Escape of a candidate window still open", () => {
    expect(isInputMethodKey(key("Escape", { isComposing: true }))).toBe(true);
  });

  it("leaves the next Enter to the app", () => {
    expect(isInputMethodKey(key("Enter"))).toBe(false);
  });

  it("leaves the Escape of a finished word to the app", () => {
    expect(isInputMethodKey(key("Escape", { keyCode: 27 }))).toBe(false);
  });
});
