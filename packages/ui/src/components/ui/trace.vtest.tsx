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
    expect(root.classList.contains("cn-trace")).toBe(true);
    expect(root.classList.contains("custom-trace")).toBe(true);
    const line = container.querySelector('[data-slot="trace-line"]')!;
    expect(line.getAttribute("data-status")).toBe("running");
    expect(line.classList.contains("cn-trace-line")).toBe(true);
    expect(line.classList.contains("custom-line")).toBe(true);
    expect(container.querySelector('[data-slot="trace-icon"]')).toBeTruthy();
    expect(getByText("Running step").classList.contains("cn-trace-title")).toBe(true);
    expect(getByText("1.2s").classList.contains("cn-trace-description")).toBe(true);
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
    expect(content.classList.contains("cn-trace-collapsible-content")).toBe(true);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(getByText("Hidden detail")).toBeTruthy();
    const inner = container.querySelector(
      '[data-slot="trace-collapsible-content-inner"]'
    )!;
    expect(inner.classList.contains("custom-content")).toBe(true);

    fireEvent.click(trigger);
    flush();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });
});
