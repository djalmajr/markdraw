import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { createSignal, flush } from "solid-js";
import type { JSX } from "@solidjs/web";

import { Subagent } from "./subagent.tsx";
import type { SubagentStatus } from "./subagent.tsx";

afterEach(cleanup);

function wrap(node: () => JSX.Element) {
  return () => <div class="style-mira">{node()}</div>;
}

describe("Subagent", () => {
  it("shows a done run with chips, task, steps, report and duration", () => {
    const { container, getByText } = render(
      wrap(() => (
        <Subagent
          name="the research agent"
          status="done"
          durationSeconds={48}
          model="anthropic/claude-sonnet-4.5"
          tools={["runCommand"]}
          task="Find out why image optimization reruns on every deploy."
          steps={[
            {
              label: "Ran grep -rn cacheKey scripts",
              output: "scripts/optimize-images.ts:14:  const cacheKey = process.env.COMMIT_SHA",
            },
            { label: "Ran ls public/images | wc -l" },
          ]}
          report="The cache is keyed on the commit SHA."
        />
      )),
    );
    expect(getByText("Ran the research agent")).toBeTruthy();
    expect(getByText("48s")).toBeTruthy();
    expect(getByText("anthropic/claude-sonnet-4.5")).toBeTruthy();
    expect(getByText("runCommand")).toBeTruthy();
    expect(
      getByText("Find out why image optimization reruns on every deploy."),
    ).toBeTruthy();
    expect(getByText("Ran grep -rn cacheKey scripts")).toBeTruthy();
    expect(getByText("The cache is keyed on the commit SHA.")).toBeTruthy();
    // Step output stays hidden until its own collapsible opens.
    expect(container.textContent).not.toContain("COMMIT_SHA");
    fireEvent.click(getByText("Ran grep -rn cacheKey scripts"));
    flush();
    expect(container.textContent).toContain("COMMIT_SHA");
  });

  it("renders the running state open with a running line", () => {
    const { container, getByText } = render(
      wrap(() => (
        <Subagent
          name="the research agent"
          status="running"
          steps={[
            { label: "Ran grep -rn cacheKey scripts" },
            { label: "Running sed -n 13,15p scripts/optimize-images.ts", status: "running" },
          ]}
        />
      )),
    );
    expect(getByText("Running the research agent")).toBeTruthy();
    const lines = Array.from(
      container.querySelectorAll('[data-slot="trace-line"]'),
    );
    expect(lines[0]!.getAttribute("data-status")).toBe("running");
    expect(lines[2]!.getAttribute("data-status")).toBe("running");
    expect(container.querySelector(".animate-spin")).toBeTruthy();
    expect(
      getByText("Running sed -n 13,15p scripts/optimize-images.ts"),
    ).toBeTruthy();
  });

  it("renders the failed state and a bare line without details", () => {
    const failed = render(
      wrap(() => (
        <Subagent
          name="the research agent"
          status="error"
          steps={[{ label: "Failed to run ls", status: "error" }]}
        />
      )),
    );
    expect(failed.getByText("Failed to run the research agent")).toBeTruthy();
    const failedLine = failed.container.querySelector(
      '[data-slot="trace-line"]',
    )!;
    expect(failedLine.getAttribute("data-status")).toBe("error");
    cleanup();

    const onOpenChange = vi.fn();
    const bare = render(
      wrap(() => (
        <Subagent name="the research agent" status="done" onOpenChange={onOpenChange} />
      )),
    );
    expect(bare.getByText("Ran the research agent")).toBeTruthy();
    expect(
      bare.container.querySelector('[data-slot="trace-collapsible-trigger"]'),
    ).toBeFalsy();
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("closes on trigger click and reports the toggle", () => {
    const onOpenChange = vi.fn();
    const { getByText, queryByText } = render(
      wrap(() => (
        <Subagent
          name="the research agent"
          status="done"
          report="The cache is keyed on the commit SHA."
          onOpenChange={onOpenChange}
        />
      )),
    );
    expect(getByText("The cache is keyed on the commit SHA.")).toBeTruthy();
    fireEvent.click(getByText("Ran the research agent"));
    flush();
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(queryByText("The cache is keyed on the commit SHA.")).toBeFalsy();
  });

  it("updates the header and step icons when the status changes after render", () => {
    const [status, setStatus] = createSignal<SubagentStatus>("running");
    const { container, getByText } = render(
      wrap(() => (
        <Subagent
          name="the research agent"
          status={status()}
          steps={[{ label: "Searching the web", status: status() }]}
        />
      )),
    );
    const lines = () =>
      Array.from(container.querySelectorAll('[data-slot="trace-line"]'));
    expect(getByText("Running the research agent")).toBeTruthy();
    expect(lines()[0]!.querySelector(".animate-spin")).toBeTruthy();
    expect(lines()[1]!.querySelector(".animate-spin")).toBeTruthy();

    setStatus("done");
    flush();
    expect(getByText("Ran the research agent")).toBeTruthy();
    expect(lines()[0]!.querySelector(".animate-spin")).toBeFalsy();
    expect(lines()[1]!.querySelector(".animate-spin")).toBeFalsy();
    expect(lines()[0]!.querySelector("svg")).toBeTruthy();
    expect(lines()[1]!.querySelector("svg")).toBeTruthy();
  });

  it("labels the pending state as waiting and honors a custom pending label", () => {
    const pending = render(
      wrap(() => (
        <Subagent name="the research agent" status="pending" />
      )),
    );
    expect(
      pending.getByText("Waiting to run the research agent"),
    ).toBeTruthy();
    expect(
      pending.container.querySelector(".animate-spin"),
    ).toBeFalsy();
    expect(
      pending.container
        .querySelector('[data-slot="trace-line"]')!
        .getAttribute("data-status"),
    ).toBe("pending");
    cleanup();

    const custom = render(
      wrap(() => (
        <Subagent
          name="the research agent"
          status="pending"
          labels={{ pending: (name) => `Queued ${name}` }}
        />
      )),
    );
    expect(custom.getByText("Queued the research agent")).toBeTruthy();
  });
});
