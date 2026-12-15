import { createRoot, flush } from "solid-js";
import { expect, it, vi } from "vitest";
import { createMcpApprovalQueue } from "./mcp-approval-dialog.tsx";

// The inline rendering of the queue head (and its decisions) is covered by
// ai-tool-approval.vtest.tsx; this file pins the queue semantics themselves:
// FIFO, dedupe by id, head-only decisions, silent resolution.

it("queues FIFO, dedupes by id, and only the head can be decided", () => {
  const respond = vi.fn(async (_response: { id: string; approved: boolean }) => {});
  const { queue, dispose } = createRoot((dispose) => ({
    queue: createMcpApprovalQueue(respond),
    dispose,
  }));
  queue.enqueue({ id: "a", operation: "write", target: "one.md", summary: "first" });
  queue.enqueue({ id: "b", operation: "delete", target: "two.md", summary: "second" });
  queue.enqueue({ id: "c", operation: "move", target: "three.md", summary: "third" });
  queue.enqueue({ id: "a", operation: "write", target: "one.md", summary: "duplicate" });
  flush();
  expect(queue.current()?.id).toBe("a");

  // A waiting request cannot be decided out of turn.
  queue.decide("b", true);
  expect(respond).not.toHaveBeenCalled();
  flush();
  expect(queue.current()?.id).toBe("a");

  queue.decide("a", true);
  expect(respond.mock.calls).toEqual([[{ id: "a", approved: true }]]);
  flush();
  expect(queue.current()?.id).toBe("b");

  queue.decide("b", false);
  expect(respond.mock.calls).toEqual([
    [{ id: "a", approved: true }],
    [{ id: "b", approved: false }],
  ]);
  flush();
  expect(queue.current()?.id).toBe("c");

  queue.decide("c", false);
  flush();
  expect(queue.current()).toBeNull();
  dispose();
});

it("drops a request the server ended, whether it is showing or still waiting, and never answers it", () => {
  const respond = vi.fn(async (_response: { id: string; approved: boolean }) => {});
  const { queue, dispose } = createRoot((dispose) => ({
    queue: createMcpApprovalQueue(respond),
    dispose,
  }));
  queue.enqueue({ id: "a", operation: "write", target: "one.md", summary: "first" });
  queue.enqueue({ id: "b", operation: "delete", target: "two.md", summary: "second" });
  queue.enqueue({ id: "c", operation: "move", target: "three.md", summary: "third" });

  // A waiting one expires: the head stays.
  queue.resolve("b");
  flush();
  expect(queue.current()?.id).toBe("a");

  // The head is cancelled: the next waiting one shows, nothing answered.
  queue.resolve("a");
  flush();
  expect(queue.current()?.id).toBe("c");

  // A late request event for an ended id is not shown again.
  queue.enqueue({ id: "a", operation: "write", target: "one.md", summary: "first" });
  flush();
  expect(queue.current()?.id).toBe("c");

  // Ending the last one empties the queue; an unknown id changes nothing.
  queue.resolve("zzz");
  queue.resolve("c");
  flush();
  expect(queue.current()).toBeNull();
  expect(respond).not.toHaveBeenCalled();

  // A request that ended before it was heard is never shown.
  queue.resolve("early");
  queue.enqueue({ id: "early", operation: "write", target: "x.md", summary: "early" });
  flush();
  expect(queue.current()).toBeNull();
  dispose();
});
