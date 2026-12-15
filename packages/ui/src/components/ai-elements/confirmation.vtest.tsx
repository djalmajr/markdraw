import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { createSignal, flush } from "solid-js";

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

  it("renders the completed state as Ran with no trace status", () => {
    const screen = render(() => (
      <div class="style-mira">
        <Confirmation toolName="runCommand" state="completed" />
      </div>
    ));
    expect(screen.getByText("Ran runCommand")).toBeTruthy();
    const line = screen.baseElement.querySelector('[data-slot="trace-line"]');
    expect(line?.getAttribute("data-status")).toBeNull();
    expect(screen.queryByText("Running runCommand")).toBeNull();
  });

  it("renders the error state verbatim (mutant: wrong error verb)", () => {
    const screen = render(() => (
      <div class="style-mira">
        <Confirmation toolName="runCommand" state="error" />
      </div>
    ));
    expect(screen.getByText("Error runCommand")).toBeTruthy();
    const line = screen.baseElement.querySelector('[data-slot="trace-line"]');
    expect(line?.getAttribute("data-status")).toBe("error");
  });

  it("follows pending to running to completed as state changes (async lifecycle)", () => {
    const [state, setState] = createSignal<"pending" | "running" | "completed">("pending");
    const screen = render(() => (
      <div class="style-mira">
        <Confirmation
          toolName="runCommand"
          state={state()}
          onApprove={vi.fn()}
          onDeny={vi.fn()}
        />
      </div>
    ));
    expect(screen.getByRole("button", { name: "Approve" })).toBeTruthy();
    setState("running");
    flush();
    expect(screen.getByText("Running runCommand")).toBeTruthy();
    let line = screen.baseElement.querySelector('[data-slot="trace-line"]');
    expect(line?.getAttribute("data-status")).toBe("running");
    setState("completed");
    flush();
    expect(screen.getByText("Ran runCommand")).toBeTruthy();
    line = screen.baseElement.querySelector('[data-slot="trace-line"]');
    expect(line?.getAttribute("data-status")).toBeNull();
  });

  it("follows pending to denied as state changes", () => {
    const [state, setState] = createSignal<"pending" | "denied">("pending");
    const screen = render(() => (
      <div class="style-mira">
        <Confirmation toolName="runCommand" state={state()} onDeny={vi.fn()} />
      </div>
    ));
    setState("denied");
    flush();
    expect(screen.getByText("Denied runCommand")).toBeTruthy();
    const line = screen.baseElement.querySelector('[data-slot="trace-line"]');
    expect(line?.getAttribute("data-status")).toBe("error");
  });

  it("renders circular and BigInt arguments readably, never [object Object]", () => {
    const circular: Record<string, unknown> = { command: "rm -rf dist" };
    circular.self = circular;
    const screen = render(() => (
      <div class="style-mira">
        <Confirmation
          toolName="runCommand"
          args={{ ...circular, count: 10n }}
          onApprove={vi.fn()}
          onDeny={vi.fn()}
        />
      </div>
    ));
    expect(screen.baseElement.textContent).toContain("[Circular]");
    expect(screen.baseElement.textContent).toContain("10n");
    expect(screen.baseElement.textContent).not.toContain("[object Object]");
  });

  it("labels the arguments block as a named group", () => {
    const screen = render(() => (
      <div class="style-mira">
        <Confirmation
          toolName="runCommand"
          args={{ command: "rm -rf dist" }}
          onApprove={vi.fn()}
          onDeny={vi.fn()}
        />
      </div>
    ));
    const group = screen.baseElement.querySelector('[role="group"][aria-label="Arguments"]');
    expect(group).toBeTruthy();
    expect(group?.textContent).toContain("rm -rf dist");
  });

  it("honours a custom completed label and reacts to toolName changes", () => {
    const [toolName, setToolName] = createSignal("firstTool");
    const screen = render(() => (
      <div class="style-mira">
        <Confirmation toolName={toolName()} state="completed" labels={{ completed: "Executed" }} />
      </div>
    ));
    expect(screen.getByText("Executed firstTool")).toBeTruthy();
    setToolName("secondTool");
    flush();
    expect(screen.getByText("Executed secondTool")).toBeTruthy();
  });

  it("marks only the approve button with data-agent-confirm when approveConfirm is given", () => {
    const screen = render(() => (
      <div class="style-mira">
        <Confirmation
          toolName="runCommand"
          approveConfirm="Runs rm -rf dist in this project"
          onApprove={vi.fn()}
          onDeny={vi.fn()}
        />
      </div>
    ));

    expect(
      screen.getByRole("button", { name: "Approve" }).getAttribute("data-agent-confirm"),
    ).toBe("Runs rm -rf dist in this project");
    expect(screen.getByRole("button", { name: "Deny" }).getAttribute("data-agent-confirm")).toBeNull();
  });

  it("adds no data-agent-confirm without approveConfirm", () => {
    const screen = render(() => (
      <div class="style-mira">
        <Confirmation toolName="runCommand" onApprove={vi.fn()} onDeny={vi.fn()} />
      </div>
    ));

    expect(screen.getByRole("button", { name: "Approve" }).getAttribute("data-agent-confirm")).toBeNull();
    expect(screen.getByRole("button", { name: "Deny" }).getAttribute("data-agent-confirm")).toBeNull();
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
