import { flush } from "solid-js";
import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library";
import { afterEach, expect, it, vi } from "vitest";
import { createAgent } from "@ui-sdk/solid/agent";
import { AiToolApproval, type AiToolApprovalToolRequest } from "./ai-tool-approval.tsx";
import { createMcpApprovalQueue } from "./mcp-approval-dialog.tsx";

afterEach(cleanup);

const tick = async () => {
  await Promise.resolve();
  flush();
};

function toolRequest(decide = vi.fn()): AiToolApprovalToolRequest {
  return {
    toolName: "mcp__fs__write_file",
    source: "filesystem",
    args: { path: "one.md", content: "hello" },
    decide,
  };
}

it("shows the MCP request (origin, operation, target, summary, args) and approving decides once with true", async () => {
  const onMcpDecide = vi.fn();
  const mcpRequest = { id: "a", operation: "write", target: "one.md", summary: "first" };
  render(() => <AiToolApproval mcpRequest={mcpRequest} onMcpDecide={onMcpDecide} />);
  expect(screen.getByText("MCP operation request")).toBeTruthy();
  expect(screen.getByText(/Authenticated local MCP client/)).toBeTruthy();
  expect(document.body.textContent).toContain("write");
  expect(document.body.textContent).toContain("one.md");
  expect(document.body.textContent).toContain("first");

  const approve = screen.getByRole("button", { name: "Allow once" });
  fireEvent.click(approve);
  fireEvent.click(approve);
  flush();
  // Mutants killed: deciding with false, and deciding twice on a double click.
  expect(onMcpDecide.mock.calls).toEqual([["a", true]]);
});

it("denying the MCP request decides with false, once", async () => {
  const onMcpDecide = vi.fn();
  const mcpRequest = { id: "a", operation: "write", target: "one.md", summary: "first" };
  render(() => <AiToolApproval mcpRequest={mcpRequest} onMcpDecide={onMcpDecide} />);
  const deny = screen.getByRole("button", { name: "Deny" });
  fireEvent.click(deny);
  fireEvent.click(deny);
  await tick();
  expect(onMcpDecide.mock.calls).toEqual([["a", false]]);
});

it("shows the engine tool request (tool, source, args) and approving resolves the gate with true", () => {
  const decide = vi.fn();
  const engineRequest = toolRequest(decide);
  render(() => <AiToolApproval toolRequest={engineRequest} />);
  expect(screen.getByText("Allow this tool to run?")).toBeTruthy();
  expect(document.body.textContent).toContain("mcp__fs__write_file");
  expect(document.body.textContent).toContain("filesystem");
  expect(document.body.textContent).toContain("one.md");
  expect(document.body.textContent).toContain("hello");

  const approve = screen.getByRole("button", { name: "Accept" });
  fireEvent.click(approve);
  fireEvent.click(approve);
  flush();
  expect(decide.mock.calls).toEqual([[true]]);
});

it("denying the engine tool request resolves the gate with false", async () => {
  const decide = vi.fn();
  const engineRequest = toolRequest(decide);
  render(() => <AiToolApproval toolRequest={engineRequest} />);
  fireEvent.click(screen.getByRole("button", { name: "Reject" }));
  await tick();
  expect(decide.mock.calls).toEqual([[false]]);
});

it("shows concurrent MCP and engine requests side by side, each deciding only its own", async () => {
  const onMcpDecide = vi.fn();
  const decide = vi.fn();
  const mcpRequest = { id: "a", operation: "write", target: "one.md", summary: "first" };
  const engineRequest = toolRequest(decide);
  render(() => (
    <AiToolApproval mcpRequest={mcpRequest} onMcpDecide={onMcpDecide} toolRequest={engineRequest} />
  ));
  expect(screen.getByText("MCP operation request")).toBeTruthy();
  expect(screen.getByText("Allow this tool to run?")).toBeTruthy();

  // Mutant killed: the MCP decision deciding the engine request (or reverse).
  fireEvent.click(screen.getByRole("button", { name: "Allow once" }));
  flush();
  expect(onMcpDecide.mock.calls).toEqual([["a", true]]);
  expect(decide).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Reject" }));
  await tick();
  expect(decide.mock.calls).toEqual([[false]]);
  expect(onMcpDecide.mock.calls).toEqual([["a", true]]);
});

it("marks only the approve buttons with data-agent-confirm, with the right text for each request type", () => {
  const onMcpDecide = vi.fn();
  const decide = vi.fn();
  const mcpRequest = { id: "a", operation: "write", target: "one.md", summary: "first" };
  const engineRequest = toolRequest(decide);
  render(() => (
    <AiToolApproval mcpRequest={mcpRequest} onMcpDecide={onMcpDecide} toolRequest={engineRequest} />
  ));
  // Mutant killed: removing the attribute from the approve button.
  expect(screen.getByRole("button", { name: "Allow once" }).getAttribute("data-agent-confirm")).toBe(
    "Allow once",
  );
  expect(screen.getByRole("button", { name: "Accept" }).getAttribute("data-agent-confirm")).toBe(
    "Allow this tool to run? (Tool: mcp__fs__write_file)",
  );
  // Mutant killed: putting the lock on a deny button.
  expect(screen.getByRole("button", { name: "Deny" }).getAttribute("data-agent-confirm")).toBeNull();
  expect(screen.getByRole("button", { name: "Reject" }).getAttribute("data-agent-confirm")).toBeNull();
});

it("an agent pressing approve by label is stopped by the lock, on both request types", async () => {
  const agent = createAgent({ allow: (step) => !step.confirm });
  const onMcpDecide = vi.fn();
  const decide = vi.fn();
  const mcpRequest = { id: "a", operation: "write", target: "one.md", summary: "first" };
  const engineRequest = toolRequest(decide);
  render(() => (
    <AiToolApproval mcpRequest={mcpRequest} onMcpDecide={onMcpDecide} toolRequest={engineRequest} />
  ));
  const rejectedMcp = await agent.act({ steps: [{ ref: "Allow once", action: "press" }] });
  expect(rejectedMcp.ok).toBe(false);
  const rejectedTool = await agent.act({ steps: [{ ref: "Accept", action: "press" }] });
  expect(rejectedTool.ok).toBe(false);
  expect(onMcpDecide).not.toHaveBeenCalled();
  expect(decide).not.toHaveBeenCalled();
});

it("renders a hostile argument as escaped text, never as HTML", () => {
  const decide = vi.fn();
  const hostile = "<img src=x onerror=alert(1)>";
  const engineRequest = { toolName: "run", args: { command: hostile }, decide };
  const { container } = render(() => <AiToolApproval toolRequest={engineRequest} />);
  // Mutant killed: rendering the argument with innerHTML would create the img.
  expect(container.querySelector("img")).toBeNull();
  expect(container.textContent).toContain(hostile);
});

it("renders a request without arguments with the empty-args text and still decides", async () => {
  const decide = vi.fn();
  const engineRequest = { toolName: "ping", decide };
  render(() => <AiToolApproval toolRequest={engineRequest} />);
  expect(document.body.textContent).toContain("did not receive any inputs");
  fireEvent.click(screen.getByRole("button", { name: "Accept" }));
  flush();
  expect(decide.mock.calls).toEqual([[true]]);
});

it("renders a very long argument in full", () => {
  const decide = vi.fn();
  const long = "x".repeat(5000);
  const engineRequest = { toolName: "write", args: { content: long }, decide };
  const { container } = render(() => <AiToolApproval toolRequest={engineRequest} />);
  expect(container.textContent).toContain(long);
});

it("advances the MCP queue after a decision and drops a silently-resolved request without answering it", async () => {
  const respond = vi.fn(async (_response: { id: string; approved: boolean }) => {});
  let queue!: ReturnType<typeof createMcpApprovalQueue>;
  render(() => {
    queue = createMcpApprovalQueue(respond);
    return <AiToolApproval mcpRequest={queue.current()} onMcpDecide={queue.decide} />;
  });
  queue.enqueue({ id: "a", operation: "write", target: "one.md", summary: "first" });
  queue.enqueue({ id: "b", operation: "delete", target: "two.md", summary: "second" });
  flush();
  expect(document.body.textContent).toContain("first");

  fireEvent.click(screen.getByRole("button", { name: "Allow once" }));
  flush();
  await tick();
  expect(respond.mock.calls).toEqual([[{ id: "a", approved: true }]]);
  expect(document.body.textContent).toContain("second");
  expect(document.body.textContent).not.toContain("first");

  // The server ends the showing request: the card goes, nothing is answered
  // for it (the Confirmation unmount-deny must not leak a decision here).
  queue.resolve("b");
  flush();
  await tick();
  expect(screen.queryByRole("button", { name: "Allow once" })).toBeNull();
  expect(respond.mock.calls).toEqual([[{ id: "a", approved: true }]]);
});

it("does not decide when unmounted without a user choice (panel or chat switch is not a denial)", async () => {
  const decide = vi.fn();
  const engineRequest = toolRequest(decide);
  const screenResult = render(() => <AiToolApproval toolRequest={engineRequest} />);
  screenResult.unmount();
  flush();
  await tick();
  expect(decide).not.toHaveBeenCalled();
});

it("does not decide when the request is cleared by the host (Stop/clear aborts the gate)", async () => {
  const decide = vi.fn();
  let setRequest!: (req: AiToolApprovalToolRequest | null) => void;
  const { createSignal } = await import("solid-js");
  render(() => {
    const [request, setReq] = createSignal<AiToolApprovalToolRequest | null>(toolRequest(decide));
    setRequest = setReq;
    return <AiToolApproval toolRequest={request()} />;
  });
  setRequest(null);
  flush();
  await tick();
  expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
  expect(decide).not.toHaveBeenCalled();
});
