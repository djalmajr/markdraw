import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { createSignal, flush } from "solid-js";
import type { JSX } from "@solidjs/web";

import { Tool } from "./tool.tsx";
import type { ToolState } from "./tool.tsx";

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

  it("uses the caller's verb instead of the generic labels verb", () => {
    const { container, getByText } = renderTool(() => (
      <Tool state="output-available" verb="Read" title="notes.md" output="body" />
    ));
    expect(getByText("Read notes.md")).toBeTruthy();
    expect(container.textContent).not.toContain("Ran notes.md");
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

  it("renders approval-responded approved as a plain running line", () => {
    const { container, getByText } = renderTool(() => (
      <Tool state="approval-responded" title="pnpm test" approved />
    ));
    expect(getByText("Running pnpm test")).toBeTruthy();
    expect(
      container.querySelector('[data-slot="trace-line"]')!.getAttribute("data-status"),
    ).toBe("running");
    expect(container.querySelector('[data-slot="item"]')).toBeFalsy();
    expect(container.querySelector('[data-slot="trace-collapsible-trigger"]')).toBeFalsy();
  });

  it("renders approval-responded denied as a plain Denied line", () => {
    const { container, getByText } = renderTool(() => (
      <Tool state="approval-responded" title="rm -rf dist" approved={false} />
    ));
    expect(getByText("Denied rm -rf dist")).toBeTruthy();
    expect(
      container.querySelector('[data-slot="trace-line"]')!.getAttribute("data-status"),
    ).toBeNull();
    expect(container.querySelector('[data-slot="item"]')).toBeFalsy();
    expect(container.querySelector('[data-slot="trace-collapsible-trigger"]')).toBeFalsy();
  });

  it("renders input-available as running while streaming and failed once it stops", () => {
    const [streaming, setStreaming] = createSignal(true);
    const { container, getByText } = renderTool(() => (
      <Tool state="input-available" title="pnpm test" streaming={streaming()} />
    ));
    expect(getByText("Running pnpm test")).toBeTruthy();
    expect(
      container.querySelector('[data-slot="trace-line"]')!.getAttribute("data-status"),
    ).toBe("running");
    expect(container.querySelector('[data-slot="trace-collapsible-trigger"]')).toBeFalsy();

    setStreaming(false);
    flush();
    expect(getByText("Failed to run pnpm test")).toBeTruthy();
    expect(
      container.querySelector('[data-slot="trace-line"]')!.getAttribute("data-status"),
    ).toBe("error");
  });

  it("follows a state signal from input-streaming to output-available", () => {
    const [state, setState] = createSignal<ToolState>("input-streaming");
    const { container, getByText, queryByText } = renderTool(() => (
      <Tool state={state()} title="git status --short" output=" M app.ts" streaming={state() === "input-streaming"} />
    ));
    expect(getByText("Running git status --short")).toBeTruthy();
    expect(container.querySelector('[data-slot="trace-collapsible-trigger"]')).toBeFalsy();

    setState("output-available");
    flush();
    expect(getByText("Ran git status --short")).toBeTruthy();
    const trigger = container.querySelector(
      '[data-slot="trace-collapsible-trigger"]',
    )!;
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(queryByText("M app.ts")).toBeFalsy();
    fireEvent.click(trigger);
    flush();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(getByText("M app.ts")).toBeTruthy();
  });

  it("follows an approved signal from running to denied", () => {
    const [approved, setApproved] = createSignal(true);
    const { container, getByText } = renderTool(() => (
      <Tool state="approval-responded" title="pnpm test" approved={approved()} />
    ));
    expect(getByText("Running pnpm test")).toBeTruthy();

    setApproved(false);
    flush();
    expect(getByText("Denied pnpm test")).toBeTruthy();
    expect(
      container.querySelector('[data-slot="trace-line"]')!.getAttribute("data-status"),
    ).toBeNull();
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
