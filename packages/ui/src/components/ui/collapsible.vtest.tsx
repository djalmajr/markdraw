import { createSignal } from "solid-js";
import { flush } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";

import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "./collapsible.tsx";

afterEach(cleanup);

describe("Collapsible", () => {
  it("renders trigger and panel with the SDK slots and merges classes", () => {
    const { container, getByText } = render(() => (
      <Collapsible defaultOpen>
        <CollapsibleTrigger class="custom-trigger">Toggle</CollapsibleTrigger>
        <CollapsibleContent class="custom-panel">Panel body</CollapsibleContent>
      </Collapsible>
    ));
    flush();
    const root = container.querySelector('[data-slot="collapsible"]')!;
    expect(root).toBeTruthy();
    const trigger = getByText("Toggle");
    expect(trigger.getAttribute("data-slot")).toBe("collapsible-trigger");
    expect(trigger.classList.contains("custom-trigger")).toBe(true);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const panel = container.querySelector('[data-slot="collapsible-panel"]')!;
    expect(panel).toBeTruthy();
    expect(panel.classList.contains("custom-panel")).toBe(true);
    expect(getByText("Panel body")).toBeTruthy();
  });

  it("respects controlled open/onOpenChange", () => {
    const onOpenChange = vi.fn();
    const [open, setOpen] = createSignal(false);
    const { getByText, queryByText } = render(() => (
      <Collapsible
        open={open()}
        onOpenChange={(next) => {
          onOpenChange(next);
          setOpen(next);
        }}
      >
        <CollapsibleTrigger>Details</CollapsibleTrigger>
        <CollapsibleContent>Controlled body</CollapsibleContent>
      </Collapsible>
    ));
    const trigger = getByText("Details");
    expect(queryByText("Controlled body")).toBeFalsy();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(trigger);
    flush();
    expect(onOpenChange).toHaveBeenCalledWith(true);
    expect(queryByText("Controlled body")).toBeTruthy();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    fireEvent.click(trigger);
    flush();
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });

  it("does not open when controlled open stays false", () => {
    const onOpenChange = vi.fn();
    const { getByText, queryByText } = render(() => (
      <Collapsible open={false} onOpenChange={onOpenChange}>
        <CollapsibleTrigger>Locked</CollapsibleTrigger>
        <CollapsibleContent>Never shown</CollapsibleContent>
      </Collapsible>
    ));
    fireEvent.click(getByText("Locked"));
    flush();
    expect(onOpenChange.mock.calls[0]![0]).toBe(true);
    expect(queryByText("Never shown")).toBeFalsy();
  });
});
