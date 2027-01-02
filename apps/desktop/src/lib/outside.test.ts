import { afterEach, beforeEach, expect, it } from "bun:test";
import { openUrl, printPage, revealItemInDir, showMessage } from "./outside.ts";

// The real `invoke` goes to this object of the window.
const page = globalThis as { window?: unknown };
const before = page.window;
let sent: [string, Record<string, unknown>][] = [];
beforeEach(() => {
  sent = [];
  page.window = { __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, unknown>) => void sent.push([command, args]) } };
});
afterEach(() => { page.window = before; });

it("each request has a number of its own, also with the same content", async () => {
  for (let i = 0; i < 2; i++) {
    await openUrl("https://x.test/a");
    await revealItemInDir("/w/a.md");
    await showMessage("Done", { title: "Markdraw", kind: "info" });
    await printPage();
  }
  const ids = sent.map(([, args]) => args.callId);
  expect(new Set(ids).size).toBe(8);
  expect(ids.every((id) => typeof id === "string" && id !== "")).toBe(true);
  expect(sent.slice(0, 4).map(([command, { callId: _, ...args }]) => [command, args])).toEqual([
    ["plugin:opener|open_url", { url: "https://x.test/a" }],
    ["plugin:opener|reveal_item_in_dir", { paths: ["/w/a.md"] }],
    ["plugin:dialog|message", { message: "Done", title: "Markdraw", kind: "info" }],
    ["print_webview", {}],
  ]);
});
