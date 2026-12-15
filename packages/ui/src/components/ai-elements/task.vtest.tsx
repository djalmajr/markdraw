import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { createSignal, flush } from "solid-js";

import { Task } from "./task.tsx";

afterEach(cleanup);

describe("Task", () => {
  it("shows the steps open while a step runs and the chat streams", () => {
    const { container, getByText } = render(() => (
      <div class="style-mira">
        <Task
          title="Finding the project files"
          streaming
          steps={[
            { title: "Searched for generateMetadata", status: "done" },
            { title: "Reading app/layout.tsx", status: "running" },
          ]}
        />
      </div>
    ));
    expect(getByText("Finding the project files")).toBeTruthy();
    expect(getByText("Searched for generateMetadata")).toBeTruthy();
    expect(getByText("Reading app/layout.tsx")).toBeTruthy();
    const lines = container.querySelectorAll('[data-slot="trace-line"]');
    expect(lines[0]!.getAttribute("data-status")).toBe("running");
    expect(lines[2]!.getAttribute("data-status")).toBe("running");
  });

  it("keeps a finished task closed until the trigger is clicked", () => {
    const { container, getByText, queryByText } = render(() => (
      <div class="style-mira">
        <Task
          title="Found the project files"
          steps={[
            { title: "Searched for generateMetadata", status: "done" },
            { title: "Read app/layout.tsx", status: "done" },
          ]}
        />
      </div>
    ));
    expect(getByText("Found the project files")).toBeTruthy();
    expect(queryByText("Read app/layout.tsx")).toBeFalsy();
    const trigger = container.querySelector('[data-slot="trace-collapsible-trigger"]')!;
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(trigger);
    flush();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(getByText("Read app/layout.tsx")).toBeTruthy();
  });

  it("reads a still-running step as an error once streaming stops", () => {
    const { container, getByText } = render(() => (
      <div class="style-mira">
        <Task
          title="Updating the page"
          steps={[{ title: "Editing app/layout.tsx", status: "running" }]}
        />
      </div>
    ));
    expect(getByText("Updating the page")).toBeTruthy();
    expect(
      container.querySelector('[data-slot="trace-line"]')!.getAttribute("data-status"),
    ).toBe("error");
  });

  it("closes when a running task finishes and opens when a done task runs again", () => {
    const [steps, setSteps] = createSignal([
      { title: "Reading app/layout.tsx", status: "running" as const },
    ]);
    const { container, getByText, queryByText } = render(() => (
      <div class="style-mira">
        <Task title="Working" steps={steps()} streaming />
      </div>
    ));
    const trigger = container.querySelector(
      '[data-slot="trace-collapsible-trigger"]',
    )!;
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(getByText("Reading app/layout.tsx")).toBeTruthy();

    setSteps([{ title: "Read app/layout.tsx", status: "done" }]);
    flush();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(queryByText("Read app/layout.tsx")).toBeFalsy();

    setSteps([{ title: "Editing app/layout.tsx", status: "running" }]);
    flush();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(getByText("Editing app/layout.tsx")).toBeTruthy();
  });

  it("keeps the user's manual close when the task runs again", () => {
    const [steps, setSteps] = createSignal([
      { title: "Read app/layout.tsx", status: "done" as const },
    ]);
    const { container, getByText } = render(() => (
      <div class="style-mira">
        <Task title="Working" steps={steps()} streaming />
      </div>
    ));
    const trigger = container.querySelector(
      '[data-slot="trace-collapsible-trigger"]',
    )!;
    fireEvent.click(trigger);
    flush();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(trigger);
    flush();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    setSteps([{ title: "Editing app/layout.tsx", status: "running" }]);
    flush();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(getByText("Working")).toBeTruthy();
  });

  it("keeps the user's manual open when the task finishes", () => {
    const [steps, setSteps] = createSignal([
      { title: "Reading app/layout.tsx", status: "running" as const },
    ]);
    const { container, getByText } = render(() => (
      <div class="style-mira">
        <Task title="Working" steps={steps()} streaming />
      </div>
    ));
    const trigger = container.querySelector(
      '[data-slot="trace-collapsible-trigger"]',
    )!;
    fireEvent.click(trigger);
    flush();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(trigger);
    flush();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    setSteps([{ title: "Read app/layout.tsx", status: "done" }]);
    flush();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(getByText("Read app/layout.tsx")).toBeTruthy();
  });

  it("lets a controlled open pin override the running derivation", () => {
    const [open] = createSignal(false);
    const { container, queryByText } = render(() => (
      <div class="style-mira">
        <Task
          title="Working"
          open={open()}
          streaming
          steps={[{ title: "Reading app/layout.tsx", status: "running" }]}
        />
      </div>
    ));
    const trigger = container.querySelector(
      '[data-slot="trace-collapsible-trigger"]',
    )!;
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(trigger);
    flush();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(queryByText("Reading app/layout.tsx")).toBeFalsy();
  });

  it("shows a pending icon, not the done check, for pending-only steps", () => {
    const { container, getByText } = render(() => (
      <div class="style-mira">
        <Task
          title="Queued"
          steps={[{ title: "Reading app/layout.tsx", status: "pending" }]}
        />
      </div>
    ));
    expect(getByText("Queued")).toBeTruthy();
    const header = container.querySelector('[data-slot="trace-line"]')!;
    expect(header.getAttribute("data-status")).toBe("pending");
    const icon = header.querySelector('[data-slot="trace-icon"] svg')!;
    expect(icon).toBeTruthy();
    // Lucide `check` is a single "M20 6 9 17l-5-5" path; the pending
    // dashed circle must not render that done checkmark.
    expect(icon.innerHTML).not.toContain("M20 6");
  });

  it("renders a task without steps as a plain line", () => {
    const { container, getByText } = render(() => (
      <div class="style-mira">
        <Task title="Nothing yet" steps={[]} />
      </div>
    ));
    expect(getByText("Nothing yet")).toBeTruthy();
    expect(container.querySelector('[data-slot="trace-collapsible-trigger"]')).toBeFalsy();
  });
});
