// MRK-372: a press in the page of a drawing makes its pane the active one. The real
// frame runs here; only the page inside it is a double.
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render } from "@solidjs/testing-library";
import { ExcalidrawFrame } from "../../../../apps/desktop/src/components/excalidraw-frame.tsx";

afterEach(cleanup);

it("hears each press once, also after the page came back, and none of a page that is gone", async () => {
  const pressed = vi.fn();
  const { container, unmount } = render(() => (
    <div onMouseDown={pressed}><ExcalidrawFrame filePath="scratch" ephemeral /></div>
  ));
  const frame = await vi.waitFor(() => {
    const found = container.querySelector("z-frame");
    expect(found).not.toBeNull();
    return found!;
  });
  // The frame takes any name that it does not know for a method of its page, and
  // happy-dom, unlike a browser, asks each element for `onready`.
  Object.defineProperty(frame, "onready", { value: null });
  let page = document.implementation.createHTMLDocument();
  frame.querySelector("iframe")?.remove();
  const inner = document.createElement("iframe");
  Object.defineProperty(inner, "contentDocument", { get: () => page });
  frame.append(inner);
  const ready = async () => {
    frame.dispatchEvent(new CustomEvent("ready"));
    await Promise.resolve();
  };
  const press = (doc: Document) => {
    pressed.mockClear();
    // As Excalidraw does: the event goes no further, and no `mousedown` follows.
    const stop = (event: Event) => { event.stopImmediatePropagation(); event.preventDefault(); };
    doc.body.addEventListener("pointerdown", stop, { once: true });
    doc.body.dispatchEvent(new Event("pointerdown", { bubbles: true, cancelable: true }));
    return pressed.mock.calls.length;
  };

  await ready();
  expect(press(page)).toBe(1);
  await ready();
  expect(press(page)).toBe(1);

  const old = page;
  page = document.implementation.createHTMLDocument();
  await ready();
  expect([press(old), press(page)]).toEqual([0, 1]);

  unmount();
  expect(press(page)).toBe(0);
});
