import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { createSignal, flush } from "solid-js";
import type { JSX } from "@solidjs/web";

import { Reasoning } from "./reasoning.tsx";

afterEach(cleanup);

function wrap(node: () => JSX.Element) {
  return () => <div class="style-mira">{node()}</div>;
}

describe("Reasoning", () => {
  it("streams open with the thinking text and a running line", () => {
    const { container, getByText } = render(
      wrap(() => (
        <Reasoning text="Image optimization reruns every deploy." streaming />
      )),
    );
    expect(getByText("Thinking")).toBeTruthy();
    expect(getByText("Image optimization reruns every deploy.")).toBeTruthy();
    const line = container.querySelector('[data-slot="trace-line"]')!;
    expect(line.getAttribute("data-status")).toBe("running");
    const trigger = container.querySelector(
      '[data-slot="trace-collapsible-trigger"]',
    )!;
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
  });

  it("closes when streaming ends, shows the duration and opens on click", () => {
    const onOpenChange = vi.fn();
    const { container, getByText } = render(
      wrap(() => (
        <Reasoning
          text="The cache key includes the commit hash."
          durationSeconds={12}
          onOpenChange={onOpenChange}
        />
      )),
    );
    expect(getByText("Thought")).toBeTruthy();
    expect(getByText("12s")).toBeTruthy();
    expect(
      container.querySelector('[data-slot="trace-collapsible-content"]'),
    ).toBeFalsy();

    fireEvent.click(getByText("Thought"));
    flush();
    expect(onOpenChange).toHaveBeenCalledWith(true);
    expect(
      getByText("The cache key includes the commit hash."),
    ).toBeTruthy();

    fireEvent.click(getByText("Thought"));
    flush();
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
    expect(
      container.querySelector('[data-slot="trace-collapsible-content"]'),
    ).toBeFalsy();
  });

  it("shows the duration while streaming when showDurationWhileStreaming is set", () => {
    const [duration, setDuration] = createSignal(2);
    const { container, getByText } = render(
      wrap(() => (
        <Reasoning
          text="Still thinking."
          streaming
          durationSeconds={duration()}
          showDurationWhileStreaming
        />
      )),
    );
    expect(getByText("Thinking")).toBeTruthy();
    expect(getByText("2s")).toBeTruthy();
    setDuration(3.5);
    flush();
    expect(getByText("3.5s")).toBeTruthy();
    expect(container.textContent).not.toContain("2s");
  });

  it("keeps the duration hidden while streaming by default", () => {
    const { queryByText } = render(
      wrap(() => (
        <Reasoning text="Still thinking." streaming durationSeconds={4} />
      )),
    );
    expect(queryByText("4s")).toBeNull();
  });

  it("renders only the status line when there is no text yet", () => {
    const { container, getByText } = render(
      wrap(() => <Reasoning text="" streaming />),
    );
    expect(getByText("Thinking")).toBeTruthy();
    expect(
      container.querySelector('[data-slot="trace-collapsible-trigger"]'),
    ).toBeFalsy();
  });

  it("uses custom labels when provided", () => {
    const { getByText } = render(
      wrap(() => (
        <Reasoning
          text="Thinking out loud."
          labels={{ thought: "Pensamiento", duration: (s) => `${s} segundos` }}
          durationSeconds={3}
        />
      )),
    );
    expect(getByText("Pensamiento")).toBeTruthy();
    expect(getByText("3 segundos")).toBeTruthy();
  });
});
