import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { flush } from "solid-js";

import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "./hover-card.tsx";

afterEach(cleanup);

describe("HoverCard", () => {
  it("renders trigger slots and merges the content class when open", () => {
    const { baseElement, getByText } = render(() => (
      <HoverCard open delay={0}>
        <HoverCardTrigger class="custom-trigger">Profile</HoverCardTrigger>
        <HoverCardContent class="custom-content">
          Card body
        </HoverCardContent>
      </HoverCard>
    ));
    flush();
    const trigger = getByText("Profile");
    expect(trigger.getAttribute("data-slot")).toBe("hover-card-trigger");
    expect(trigger.classList.contains("custom-trigger")).toBe(true);
    const content = baseElement.querySelector<HTMLElement>(
      '[data-slot="hover-card-content"]'
    )!;
    expect(content).toBeTruthy();
    expect(content.classList.contains("cn-hover-card-content")).toBe(true);
    expect(content.classList.contains("custom-content")).toBe(true);
    expect(content.textContent).toContain("Card body");
  });

  it("shows the content when the trigger receives keyboard focus", () => {
    const { baseElement, getByText } = render(() => (
      <HoverCard delay={0}>
        <HoverCardTrigger href="#docs">Docs</HoverCardTrigger>
        <HoverCardContent>Focus content</HoverCardContent>
      </HoverCard>
    ));
    const trigger = getByText("Docs");
    expect(
      baseElement.querySelector('[data-slot="hover-card-content"]')
    ).toBeFalsy();

    fireEvent.keyDown(document, { key: "Tab" });
    (trigger as HTMLElement).focus();
    fireEvent.focus(trigger);
    fireEvent.focusIn(trigger);
    flush();
    const content = baseElement.querySelector(
      '[data-slot="hover-card-content"]'
    );
    expect(content).toBeTruthy();
    expect(content!.textContent).toContain("Focus content");
  });

  it("shows the content on hover when the trigger is hovered", () => {
    const { baseElement, getByText } = render(() => (
      <HoverCard delay={0}>
        <HoverCardTrigger>Preview</HoverCardTrigger>
        <HoverCardContent>Hover content</HoverCardContent>
      </HoverCard>
    ));
    const trigger = getByText("Preview");
    fireEvent.pointerEnter(trigger);
    fireEvent.mouseEnter(trigger);
    flush();
    const content = baseElement.querySelector(
      '[data-slot="hover-card-content"]'
    );
    expect(content).toBeTruthy();
  });
});
