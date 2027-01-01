// MRK-428 — a tab of the right panel changes place with the mouse, in the real `App`:
// the panel has to be made inside the provider of its drags.
import { createComponent, flush } from "solid-js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { setChatSessionsIndex } from "@markdraw/core/ai-chat-sessions.ts";
import { getRightPanelTabsState } from "@markdraw/core/right-panel-tabs.ts";
import { setOpenRoots } from "@markdraw/core/tabs.ts";
import { switchLocale } from "@markdraw/i18n/solid";

const ROOT = "/work/one";
const WIDTH = 100;
let unmount: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  switchLocale("en");
  const invoke = async (command: string, args: Record<string, any>) => {
    switch (command) {
      case "plugin:menu|new": return [1, args.options?.id ?? "x"];
      case "plugin:app|version": return "0.0.0";
      case "read_dir":
      case "get_startup_args":
      case "ai_mcp_list_servers":
      case "mcp_discover":
      case "skills_discover": return [];
      case "window_capabilities": return { minimize: true, maximize: true };
      case "plugin:event|listen": return 1;
      case "plugin:window|is_visible": return true;
    }
  };
  vi.stubGlobal("__TAURI_INTERNALS__", {
    invoke, convertFileSrc: (path: string) => `asset://${path}`, transformCallback: (callback: unknown) => void callback,
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
  });
  vi.stubGlobal("__TAURI_EVENT_PLUGIN_INTERNALS__", { unregisterListener: vi.fn() });
  vi.stubGlobal("Worker", class { postMessage() {} terminate() {} addEventListener() {} removeEventListener() {} });
  Object.assign(document, { getAnimations: () => [] });
  // happy-dom has no layout: the tabs are side by side, in the order of the page.
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const at = tabs().indexOf(this.closest<HTMLElement>("[data-rp-tab]")!);
    if (at >= 0) return new DOMRect(at * WIDTH, 0, WIDTH, 30);
    // The dragged label follows the operation, as its CSS makes it do.
    const moved = this instanceof HTMLElement && this.style.getPropertyValue("--dnd-translate");
    return moved ? new DOMRect(parseFloat(moved), 0, WIDTH, 30) : new DOMRect(0, 0, 400, 600);
  });
  // Every tab is on the screen, and stays where it is: who asks with a margin
  // waits for a move. The one of happy-dom never tells anything.
  vi.stubGlobal("IntersectionObserver", class {
    constructor(private readonly tell: IntersectionObserverCallback, private readonly options?: IntersectionObserverInit) {}
    observe(target: Element) {
      if (target.matches("[data-rp-tab]") && !this.options?.rootMargin) this.tell([{ boundingClientRect: target.getBoundingClientRect(), isIntersecting: true, target } as unknown as IntersectionObserverEntry], this as never);
    }
    unobserve() {}
    disconnect() {}
  });
});

afterEach(async () => {
  try {
    await settle();
    unmount?.();
    cleanup();
    await settle();
    vi.clearAllTimers();
  } finally {
    unmount = undefined;
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});

async function settle(ms = 0) {
  for (let i = 0; i < 12; i++) {
    await vi.advanceTimersByTimeAsync(i === 0 ? ms : 20);
    flush();
  }
}

const tabs = () => Array.from(document.querySelectorAll<HTMLElement>("[data-rp-tab]"));
const order = () => tabs().map((tab) => tab.dataset.rpTab);

it("a tab dragged onto another takes its place, the order is kept, and the panel is not made again", async () => {
  const session = (id: string) => ({ id, title: id, createdAt: 1, lastActiveAt: Date.now(), isArchived: false, isOpen: true });
  setChatSessionsIndex({ sessions: ["one", "two", "three"].map(session), activeId: "one" });
  setOpenRoots([{ id: ROOT, path: ROOT }]);
  const { App } = await import("../../../../apps/desktop/src/app.tsx");
  unmount = render(() => createComponent(App, {})).unmount;
  await settle(400);
  fireEvent.keyDown(document.body, { key: "l", code: "KeyL", ctrlKey: true });
  await settle(400);
  expect(order()).toEqual(["chat:one", "chat:two", "chat:three"]);
  const field = document.querySelector<HTMLTextAreaElement>(".ai-composer-input")!;
  fireEvent.input(field, { target: { value: "not sent yet" } });
  await settle();

  const [first, , last] = tabs();
  const pointer = { pointerId: 1, pointerType: "mouse", isPrimary: true, button: 0, clientY: 15 };
  fireEvent.pointerDown(first!, { ...pointer, buttons: 1, clientX: 50 });
  await settle(300);
  fireEvent.pointerMove(document, { ...pointer, buttons: 1, clientX: 60 });
  await settle();
  expect(document.querySelector(".rp-tab-drag-overlay")?.textContent).toBe("one");
  fireEvent.pointerMove(document, { ...pointer, buttons: 1, clientX: 250 });
  await settle();
  fireEvent.pointerUp(document, { ...pointer, buttons: 0, clientX: 250 });
  await settle(400);

  expect(order()).toEqual(["chat:two", "chat:three", "chat:one"]);
  expect(getRightPanelTabsState()?.order).toEqual(order());
  expect([tabs().includes(first!), tabs().includes(last!)]).toEqual([true, true]);
  expect([field.isConnected, field.value]).toEqual([true, "not sent yet"]);
}, 60_000);
