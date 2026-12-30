import { describe, expect, it } from "bun:test";
import { isTopWindow } from "./top-window.ts";

// A real frame is in `tests/e2e/session-end/app-in-a-frame.ts`.
describe("isTopWindow", () => {
  it("is the window that is its own top", () => {
    const win = { top: null as unknown };
    win.top = win;
    expect(isTopWindow(win)).toBe(true);
  });

  it("is not a frame", () => {
    expect(isTopWindow({ top: {} })).toBe(false);
  });

  it("is not a window whose top cannot be read", () => {
    expect(isTopWindow({ get top() { throw new Error("denied"); } })).toBe(false);
  });
});
