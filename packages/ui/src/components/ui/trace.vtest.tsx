import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { flush } from "solid-js";

import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "./trace.tsx";

afterEach(cleanup);

describe("Trace", () => {
  it("renders the trace slots and merges the user's class", () => {
    const { container, getByText } = render(() => (
      <Trace class="custom-trace">
        <TraceLine status="running" class="custom-line">
          <TraceIcon>
            <svg aria-hidden="true" />
          </TraceIcon>
          <TraceTitle>Running step</TraceTitle>
          <TraceDescription>1.2s</TraceDescription>
        </TraceLine>
      </Trace>
    ));
    const root = container.querySelector('[data-slot="trace"]')!;
    expect(root).toBeTruthy();
    expect(root.className).toContain("cn-trace");
    expect(root.className).toContain("custom-trace");
    const line = container.querySelector('[data-slot="trace-line"]')!;
    expect(line.getAttribute("data-status")).toBe("running");
    expect(line.className).toContain("cn-trace-line");
    expect(line.className).toContain("custom-line");
    expect(container.querySelector('[data-slot="trace-icon"]')).toBeTruthy();
    expect(getByText("Running step").className).toContain("cn-trace-title");
    expect(getByText("1.2s").className).toContain("cn-trace-description");
  });

  it("opens and closes the content when the trigger is clicked", () => {
    const { container, getByText } = render(() => (
      <TraceCollapsible>
        <TraceCollapsibleTrigger>
          <TraceLine>
            <TraceTitle>Tool call</TraceTitle>
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent class="custom-content">
          Hidden detail
        </TraceCollapsibleContent>
      </TraceCollapsible>
    ));
    const trigger = container.querySelector(
      '[data-slot="trace-collapsible-trigger"]'
    )!;
    expect(trigger).toBeTruthy();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(
      container.querySelector('[data-slot="trace-collapsible-content"]')
    ).toBeFalsy();
    expect(getByText("Tool call")).toBeTruthy();

    fireEvent.click(trigger);
    flush();
    const content = container.querySelector(
      '[data-slot="trace-collapsible-content"]'
    )!;
    expect(content).toBeTruthy();
    expect(content.className).toContain("cn-trace-collapsible-content");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(getByText("Hidden detail")).toBeTruthy();
    const inner = container.querySelector(
      '[data-slot="trace-collapsible-content-inner"]'
    )!;
    expect(inner.className).toContain("custom-content");

    fireEvent.click(trigger);
    flush();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });
});
