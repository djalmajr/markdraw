import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { flush } from "solid-js";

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
