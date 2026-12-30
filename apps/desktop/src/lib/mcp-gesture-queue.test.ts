import { describe, expect, it } from "bun:test";
import { createMcpGestureQueue } from "./mcp-gesture-queue.ts";

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe("mcp gesture queue", () => {
  it("runs gestures of one server in order, even when the first answers last", async () => {
    const queue = createMcpGestureQueue();
    const order: string[] = [];
    const first = deferred<string>();
    const p1 = queue.enqueue("srv", async () => { await first.promise; order.push("first"); return "first"; });
    const p2 = queue.enqueue("srv", async () => { order.push("second"); return "second"; });
    // The second must not start while the first is still running.
    await Promise.resolve();
    expect(order).toEqual([]);
    first.resolve("go");
    expect(await p1).toBe("first");
    expect(await p2).toBe("second");
    expect(order).toEqual(["first", "second"]);
  });

  it("the last gesture decides what is connected", async () => {
    const queue = createMcpGestureQueue();
    let connected = false;
    const gate = deferred<void>();
    const on = queue.enqueue("srv", async () => { await gate.promise; connected = true; });
    const off = queue.enqueue("srv", async () => { connected = false; });
    gate.resolve();
    await Promise.all([on, off]);
    expect(connected).toBe(false);
  });

  it("different servers never wait for each other", async () => {
    const queue = createMcpGestureQueue();
    const gate = deferred<void>();
    const slow = queue.enqueue("a", async () => { await gate.promise; return "slow"; });
    let fastRan = false;
    const fast = queue.enqueue("b", async () => { fastRan = true; return "fast"; });
    expect(await fast).toBe("fast");
    expect(fastRan).toBe(true);
    gate.resolve();
    expect(await slow).toBe("slow");
  });

  it("a rejected gesture does not block the next one for the same server", async () => {
    const queue = createMcpGestureQueue();
    const failed = queue.enqueue("srv", async () => { throw new Error("disk full"); });
    const next = queue.enqueue("srv", async () => "after");
    await expect(failed).rejects.toThrow("disk full");
    expect(await next).toBe("after");
  });
});
