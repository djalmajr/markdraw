import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { flush } from "solid-js";
import type { JSX } from "@solidjs/web";

import { Tool } from "./tool.tsx";

afterEach(cleanup);

function renderTool(ui: () => JSX.Element) {
  return render(() => <div class="style-mira">{ui()}</div>);
}

describe("Tool", () => {
  it("renders output-available as a collapsible Ran line that opens the output", () => {
    const { container, getByText, queryByText } = renderTool(() => (
      <Tool state="output-available" title="git status --short" output=" M app.ts" />
    ));
    expect(getByText("Ran git status --short")).toBeTruthy();
    expect(queryByText("M app.ts")).toBeFalsy();
    const trigger = container.querySelector('[data-slot="trace-collapsible-trigger"]')!;
    fireEvent.click(trigger);
    flush();
    expect(getByText("M app.ts")).toBeTruthy();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
  });

  it("renders output-error with the error status and the error text", () => {
    const { container, getByText } = renderTool(() => (
      <Tool
        state="output-error"
        title="pnpm dev"
        errorText="Command timed out after 120 seconds."
        defaultOpen
      />
    ));
    expect(getByText("Failed to run pnpm dev")).toBeTruthy();
    expect(getByText("Command timed out after 120 seconds.")).toBeTruthy();
    expect(
      container.querySelector('[data-slot="trace-line"]')!.getAttribute("data-status"),
    ).toBe("error");
  });

  it("renders input-streaming as a plain running line while streaming", () => {
    const { container, getByText } = renderTool(() => (
      <Tool state="input-streaming" title="pnpm test" streaming />
    ));
    expect(getByText("Running pnpm test")).toBeTruthy();
    expect(
      container.querySelector('[data-slot="trace-line"]')!.getAttribute("data-status"),
    ).toBe("running");
    expect(container.querySelector('[data-slot="trace-collapsible-trigger"]')).toBeFalsy();
  });

  it("renders output-denied as a plain Denied line with labels from props", () => {
    const { container, getByText } = renderTool(() => (
      <Tool state="output-denied" title="rm -rf dist" labels={{ denied: "Recusado" }} />
    ));
    expect(getByText("Recusado rm -rf dist")).toBeTruthy();
    expect(container.querySelector('[data-slot="item"]')).toBeFalsy();
  });

  it("renders approval-requested as an Item whose buttons call the callbacks", () => {
    const onApprove = vi.fn();
    const onDeny = vi.fn();
    const { container, getByText } = renderTool(() => (
      <Tool
        state="approval-requested"
        title="rm -rf dist"
        onApprove={onApprove}
        onDeny={onDeny}
      />
    ));
    expect(container.querySelector('[data-slot="item"]')).toBeTruthy();
    expect(getByText("Run rm -rf dist?")).toBeTruthy();
    expect(container.querySelector('[data-slot="trace"]')).toBeFalsy();
    fireEvent.click(getByText("Approve"));
    fireEvent.click(getByText("Deny"));
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onDeny).toHaveBeenCalledTimes(1);
  });
}
);
