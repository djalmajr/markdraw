// MRK-245 — the overlay closes on Escape, but not on the Escape of the input
// method: the one that dismisses a candidate window mid word, and WebKit's last
// key after the composition (isComposing already false, keyCode 229). The
// overlay listens on the window with capture, which is what these events take.
import { flush } from "solid-js";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@solidjs/testing-library";
import { createAiInlineStore } from "../composables/create-ai-inline-store.ts";
import { AiInlineOverlay } from "./ai-inline-overlay.tsx";

afterEach(cleanup);

const noop = () => {};

function press(key: string, marks: { isComposing?: boolean; keyCode?: number } = {}) {
  const event = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
    isComposing: marks.isComposing ?? false,
  });
  if (marks.keyCode !== undefined) Object.defineProperty(event, "keyCode", { value: marks.keyCode });
  window.dispatchEvent(event);
  flush();
  return event;
}

describe("the Escape of the inline AI overlay", () => {
  it("is the word's while an input method composes, the overlay's afterwards", () => {
    const store = createAiInlineStore({ getProvider: () => null });
    render(() => <AiInlineOverlay store={store} />);
    store.openFor({ from: 0, to: 4, text: "text" }, null, noop);
    flush();
    expect(store.open()).toBe(true);

    // Escape of a candidate window still open: the overlay stays.
    expect(press("Escape", { isComposing: true }).defaultPrevented).toBe(false);
    expect(store.open()).toBe(true);
    // WebKit's last Escape, after the composition ended: still the word's.
    expect(press("Escape", { keyCode: 229 }).defaultPrevented).toBe(false);
    expect(store.open()).toBe(true);
    // The next Escape is the person's: the overlay closes.
    expect(press("Escape").defaultPrevented).toBe(true);
    expect(store.open()).toBe(false);
  });
});
