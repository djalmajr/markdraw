// Per-server serialization of MCP gestures (toggle, save, remove, approve,
// deny, revoke, authorize). Gestures on ONE server run one after the other,
// in the order the person made them, so the last one decides what is
// connected; gestures on different servers never wait for each other.
// A rejected gesture does not poison the chain: the next one still runs.

export interface McpGestureQueue {
  /** Run `task` after every gesture already queued for `id` has settled. */
  enqueue<T>(id: string, task: () => Promise<T> | T): Promise<T>;
}

export function createMcpGestureQueue(): McpGestureQueue {
  const tails = new Map<string, Promise<unknown>>();
  return {
    enqueue<T>(id: string, task: () => Promise<T> | T): Promise<T> {
      const previous = tails.get(id) ?? Promise.resolve();
      const run = previous.then(task, task);
      // The stored tail swallows the outcome so a failure cannot block the
      // next gesture; the caller still sees the real result via `run`.
      tails.set(id, run.then(() => undefined, () => undefined));
      return run;
    },
  };
}
