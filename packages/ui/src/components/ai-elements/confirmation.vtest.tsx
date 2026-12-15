import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { flush } from "solid-js";

import { Confirmation } from "./confirmation.tsx";

afterEach(cleanup);

describe("Confirmation", () => {
  it("renders the pending approval with tool name, description and arguments", () => {
    const screen = render(() => (
      <div class="style-mira">
        <Confirmation
          toolName="runCommand"
          title="Run rm -rf dist?"
          description="The command runs in this project."
          args={{ command: "rm -rf dist" }}
          onApprove={vi.fn()}
          onDeny={vi.fn()}
        />
      </div>
    ));

    expect(screen.getByText("Run rm -rf dist?")).toBeTruthy();
    expect(screen.getByText("The command runs in this project.")).toBeTruthy();
    expect(screen.baseElement.textContent).toContain("rm -rf dist");
    expect(screen.getByRole("button", { name: "Approve" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();
  });

  it("calls onApprove when Approve is clicked and does not deny on unmount", () => {
    const onApprove = vi.fn();
    const onDeny = vi.fn();
    const screen = render(() => (
      <div class="style-mira">
        <Confirmation toolName="runCommand" onApprove={onApprove} onDeny={onDeny} />
      </div>
    ));

    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    flush();
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onDeny).not.toHaveBeenCalled();

    screen.unmount();
    flush();
    expect(onDeny).not.toHaveBeenCalled();
  });

  it("calls onDeny when Deny is clicked", () => {
    const onApprove = vi.fn();
    const onDeny = vi.fn();
    const screen = render(() => (
      <div class="style-mira">
        <Confirmation toolName="runCommand" onApprove={onApprove} onDeny={onDeny} />
      </div>
    ));

    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    flush();
    expect(onDeny).toHaveBeenCalledTimes(1);
    expect(onApprove).not.toHaveBeenCalled();
  });

  it("counts dismissing a pending approval without choosing as deny", () => {
    const onDeny = vi.fn();
    const screen = render(() => (
      <div class="style-mira">
        <Confirmation toolName="runCommand" onApprove={vi.fn()} onDeny={onDeny} />
      </div>
    ));

    screen.unmount();
    flush();
    expect(onDeny).toHaveBeenCalledTimes(1);
  });

  it("renders the denied state as a trace line and does not deny again on unmount", () => {
    const onDeny = vi.fn();
    const screen = render(() => (
      <div class="style-mira">
        <Confirmation toolName="runCommand" state="denied" onDeny={onDeny} />
      </div>
    ));

    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(screen.getByText("Denied runCommand")).toBeTruthy();
    const line = screen.baseElement.querySelector('[data-slot="trace-line"]');
    expect(line?.getAttribute("data-status")).toBe("error");

    screen.unmount();
    flush();
    expect(onDeny).not.toHaveBeenCalled();
  });

  it("renders the running state with a running trace line", () => {
    const screen = render(() => (
      <div class="style-mira">
        <Confirmation toolName="runCommand" state="running" />
      </div>
    ));

    expect(screen.getByText("Running runCommand")).toBeTruthy();
    const line = screen.baseElement.querySelector('[data-slot="trace-line"]');
    expect(line?.getAttribute("data-status")).toBe("running");
  });

  it("renders string arguments as-is", () => {
    const screen = render(() => (
      <div class="style-mira">
        <Confirmation toolName="runCommand" args="rm -rf dist" onApprove={vi.fn()} onDeny={vi.fn()} />
      </div>
    ));
    expect(screen.baseElement.textContent).toContain("rm -rf dist");
  });
});
