import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { createSignal, createStore, flush } from "solid-js";

import { Terminal } from "./terminal.tsx";
import type { TerminalCommand } from "./terminal.tsx";

afterEach(cleanup);

describe("Terminal", () => {
  it("renders an exited command as a Ran line with its output open", () => {
    const { getByText } = render(() => (
      <div class="style-mira">
        <Terminal
          commands={[
            { command: "pnpm build", output: "built in 2s", exitCode: 0, defaultOpen: true },
          ]}
        />
      </div>
    ));
    expect(getByText("Ran pnpm build")).toBeTruthy();
    expect(getByText("built in 2s")).toBeTruthy();
  });

  it("renders a non-zero exit as an error line naming the exit code", () => {
    const { container, getByText } = render(() => (
      <div class="style-mira">
        <Terminal
          commands={[
            {
              command: "pnpm lint",
              exitCode: 1,
              errorText: "2 problems (2 errors, 0 warnings)",
              defaultOpen: true,
            },
          ]}
        />
      </div>
    ));
    expect(getByText("pnpm lint exited with code 1")).toBeTruthy();
    expect(getByText("2 problems (2 errors, 0 warnings)")).toBeTruthy();
    expect(
      container.querySelector('[data-slot="trace-line"]')!.getAttribute("data-status"),
    ).toBe("error");
  });

  it("opens a running command once output arrives and closes on trigger click", () => {
    const { container, getByText } = render(() => (
      <div class="style-mira">
        <Terminal
          commands={[{ command: "pnpm test", output: "1 passed", running: true }]}
        />
      </div>
    ));
    expect(getByText("Running pnpm test")).toBeTruthy();
    expect(getByText("1 passed")).toBeTruthy();
    const trigger = container.querySelector('[data-slot="trace-collapsible-trigger"]')!;
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(trigger);
    flush();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });

  it("lets errorText win over exitCode 0 in the title", () => {
    const { container, getByText, queryByText } = render(() => (
      <div class="style-mira">
        <Terminal
          commands={[
            {
              command: "pnpm dev",
              exitCode: 0,
              errorText: "Command timed out after 120 seconds.",
              defaultOpen: true,
            },
          ]}
        />
      </div>
    ));
    expect(getByText("Failed to run pnpm dev")).toBeTruthy();
    expect(queryByText("Ran pnpm dev")).toBeFalsy();
    expect(getByText("Command timed out after 120 seconds.")).toBeTruthy();
    expect(
      container.querySelector('[data-slot="trace-line"]')!.getAttribute("data-status"),
    ).toBe("error");
  });

  it("follows a commands signal from running output to a finished command", () => {
    const [commands, setCommands] = createSignal<TerminalCommand[]>([
      { command: "pnpm test", running: true },
    ]);
    const { container, getByText, queryByText } = render(() => (
      <div class="style-mira">
        <Terminal commands={commands()} />
      </div>
    ));
    expect(getByText("Running pnpm test")).toBeTruthy();
    expect(container.querySelector('[data-slot="trace-collapsible-trigger"]')).toBeFalsy();

    setCommands([{ command: "pnpm test", output: "1 passed", running: true }]);
    flush();
    expect(getByText("Running pnpm test")).toBeTruthy();
    expect(getByText("1 passed")).toBeTruthy();
    const trigger = container.querySelector(
      '[data-slot="trace-collapsible-trigger"]',
    )!;
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    setCommands([{ command: "pnpm test", output: "1 passed", exitCode: 0 }]);
    flush();
    expect(getByText("Ran pnpm test")).toBeTruthy();
    const finishedTrigger = container.querySelector(
      '[data-slot="trace-collapsible-trigger"]',
    )!;
    expect(finishedTrigger.getAttribute("aria-expanded")).toBe("false");
    expect(queryByText("1 passed")).toBeFalsy();
  });

  it("follows an in-place entry update from running output to finished", () => {
    const [commands, setCommands] = createStore<TerminalCommand[]>([
      { command: "pnpm test", output: "1 passed", running: true },
    ]);
    const { container, getByText, queryByText } = render(() => (
      <div class="style-mira">
        <Terminal commands={commands} />
      </div>
    ));
    const trigger = container.querySelector(
      '[data-slot="trace-collapsible-trigger"]',
    )!;
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(getByText("1 passed")).toBeTruthy();

    setCommands((draft) => {
      draft[0]!.running = false;
      draft[0]!.exitCode = 0;
    });
    flush();
    expect(getByText("Ran pnpm test")).toBeTruthy();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(queryByText("1 passed")).toBeFalsy();
  });

  it("renders a running command without output as a plain line", () => {
    const { container, getByText } = render(() => (
      <div class="style-mira">
        <Terminal commands={[{ command: "pnpm test", running: true }]} />
      </div>
    ));
    expect(getByText("Running pnpm test")).toBeTruthy();
    expect(container.querySelector('[data-slot="trace-collapsible-trigger"]')).toBeFalsy();
  });
});
