// The app runs the browser build of Solid, where a signal write waits for
// the flush. The server build writes at once, so a test that reads a signal
// right after writing it passes there and hides a stale read in the app.
// This test checks the behaviour, not the resolved path: under the server
// build the read below already sees the new value and this test fails.
import { describe, expect, it } from "bun:test";
import { createRoot, createSignal, flush } from "solid-js";

describe("the Solid build under bun test", () => {
  it("does not show a write before the flush", () => {
    createRoot((dispose) => {
      const [value, setValue] = createSignal(0);
      setValue(1);
      expect(value()).toBe(0);
      flush();
      expect(value()).toBe(1);
      dispose();
    });
  });
});
