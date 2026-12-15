import { createSignal } from "solid-js";

export interface McpApprovalRequest {
  id: string;
  operation: string;
  target: string;
  summary: string;
}

/**
 * FIFO queue for server-originated MCP approval requests. The head is shown
 * inline in the conversation (`AiToolApproval`); answering it advances the
 * queue. `resolve` drops a request the server ended (deadline, queue full,
 * cancelled) without answering it.
 */
export function createMcpApprovalQueue(respond: (response: { id: string; approved: boolean }) => Promise<unknown>) {
  const [current, setCurrent] = createSignal<McpApprovalRequest | null>(null);
  const queue: McpApprovalRequest[] = [];
  const seen = new Set<string>();
  function enqueue(request: McpApprovalRequest) {
    if (seen.has(request.id)) return;
    seen.add(request.id);
    queue.push(request);
    if (queue.length === 1) setCurrent(request);
  }
  function decide(id: string, approved: boolean) {
    if (queue[0]?.id !== id) return;
    const request = queue.shift()!;
    setCurrent(queue[0] ?? null);
    void respond({ id: request.id, approved }).catch(() => {});
  }
  /** The request ended without the user (deadline, queue full, cancelled): drop it, ask nothing. */
  function resolve(id: string) {
    // An id heard of only now is remembered, so a request event that arrives
    // after its own ending is not shown.
    seen.add(id);
    const index = queue.findIndex((request) => request.id === id);
    if (index < 0) return;
    queue.splice(index, 1);
    if (index === 0) setCurrent(queue[0] ?? null);
  }
  return { current, enqueue, decide, resolve };
}
