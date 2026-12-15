import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { flush } from "solid-js";

import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerViewport,
} from "./message-scroller.tsx";

afterEach(cleanup);

describe("MessageScroller", () => {
  it("renders viewport, content and item slots and merges classes", () => {
    const { container, getByText } = render(() => (
      <MessageScroller class="custom-scroller">
        <MessageScrollerViewport class="custom-viewport">
          <MessageScrollerContent class="custom-content">
            <MessageScrollerItem class="custom-item">Hello</MessageScrollerItem>
          </MessageScrollerContent>
        </MessageScrollerViewport>
        <MessageScrollerButton class="custom-button" />
      </MessageScroller>
    ));
    flush();
    const root = container.querySelector('[data-slot="scroll-area"]')!;
    expect(root).toBeTruthy();
    expect(root.className).toContain("cn-message-scroller");
    expect(root.className).toContain("custom-scroller");
    const viewport = container.querySelector(
      '[data-slot="scroll-area-viewport"]'
    )!;
    expect(viewport.className).toContain("cn-message-scroller-viewport");
    expect(viewport.className).toContain("custom-viewport");
    expect(
      container.querySelector('[data-slot="scroll-area-content"]')!.className
    ).toContain("cn-message-scroller-content");
    const item = container.querySelector('[data-slot="message-scroller-item"]')!;
    expect(item.className).toContain("cn-message-scroller-item");
    expect(item.className).toContain("custom-item");
    expect(getByText("Hello")).toBeTruthy();
  });

  it("renders the scroll-to-end button with the default and custom labels", () => {
    const first = render(() => (
      <MessageScroller>
        <MessageScrollerViewport>
          <MessageScrollerContent>
            <MessageScrollerItem>Hi</MessageScrollerItem>
          </MessageScrollerContent>
        </MessageScrollerViewport>
        <MessageScrollerButton class="custom-button" />
      </MessageScroller>
    ));
    flush();
    const button = first.container.querySelector(
      '.cn-message-scroller-button'
    ) as HTMLElement;
    expect(button).toBeTruthy();
    expect(button.getAttribute("aria-label")).toBe("Scroll to end");
    expect(button.className).toContain("cn-message-scroller-button");
    expect(button.className).toContain("custom-button");
    expect(button.className).toContain("size-5");
    first.unmount();

    const second = render(() => (
      <MessageScroller>
        <MessageScrollerViewport>
          <MessageScrollerContent>
            <MessageScrollerItem>Hi</MessageScrollerItem>
          </MessageScrollerContent>
        </MessageScrollerViewport>
        <MessageScrollerButton ariaLabel="Ir para o fim" />
      </MessageScroller>
    ));
    flush();
    expect(
      second.container
        .querySelector('.cn-message-scroller-button')!
        .getAttribute("aria-label")
    ).toBe("Ir para o fim");
  });

  it("keeps the scroll-to-end button inert while at the end", () => {
    const { container } = render(() => (
      <MessageScroller>
        <MessageScrollerViewport>
          <MessageScrollerContent>
            <MessageScrollerItem>Tall content</MessageScrollerItem>
          </MessageScrollerContent>
        </MessageScrollerViewport>
        <MessageScrollerButton />
      </MessageScroller>
    ));
    flush();
    // happy-dom has no layout: every scroll metric is 0, so the SDK
    // measures "at end" and keeps the button inert without data-visible.
    // The away-from-end visibility is therefore [env] in this harness
    // (probed with stubbed scrollHeight/clientHeight/scrollTop and
    // getBoundingClientRect, before and after mount: the SDK's
    // ResizeObserver-driven measurement never saw overflow).
    const button = container.querySelector(
      '.cn-message-scroller-button'
    ) as HTMLElement;
    expect(button).toBeTruthy();
    expect(button.hasAttribute("data-visible")).toBe(false);
    expect(button.hasAttribute("inert")).toBe(true);
    expect(
      container
        .querySelector('[data-slot="scroll-area"]')!
        .hasAttribute("data-at-end")
    ).toBe(true);
  });
});
