import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { flush } from "solid-js";

import { Terminal } from "./terminal.tsx";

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
