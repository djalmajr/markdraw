import { describe, expect, it } from "bun:test";
import { useEmptyStorage } from "./test-storage.ts";
import { createMcpGestureQueue } from "./mcp-gesture-queue.ts";
import { createMcpDiscoveryController, type McpDiscoveryControllerDeps } from "./mcp-discovery-controller.ts";
import { denyGlobalDiscovered } from "./mcp-discovery.ts";
import type { DiscoveredEntry, DiscoveredMcpServer } from "./mcp-discovery.ts";

useEmptyStorage();

const srv = (over: Partial<DiscoveredMcpServer>): DiscoveredMcpServer => ({
  name: "x", transport: "stdio", tool: "opencode", scope: "global", sourcePath: "/p", ...over,
});

interface Harness {
  deps: McpDiscoveryControllerDeps;
  entries: DiscoveredEntry[];
  started: string[];
  disconnected: string[];
  notices: number[];
  seen: string[];
  connectedIds: Set<string>;
  discover: { raw: DiscoveredMcpServer[]; fail?: boolean };
}

function harness(): Harness {
  const h: Harness = {
    deps: undefined as unknown as McpDiscoveryControllerDeps,
    entries: [], started: [], disconnected: [], notices: [], seen: [],
    connectedIds: new Set(), discover: { raw: [] },
  };
  h.deps = {
    discover: async () => { if (h.discover.fail) throw new Error("discovery failed"); return h.discover.raw; },
    existingIdentities: () => new Set(),
    roots: () => ["/r"],
    providerKinds: () => ({}),
    connected: () => ({}),
    importOpenCode: () => true,
    // A connection that never ends: registers synchronously (as ai-mcp does),
    // then hangs. Gestures must not wait for it.
    connect: (config) => { h.started.push(config.id); h.connectedIds.add(config.id); return new Promise(() => {}); },
    disconnect: (id) => { h.disconnected.push(id); h.connectedIds.delete(id); return Promise.resolve(); },
    listStatuses: async () => [...h.connectedIds].map((id) => ({ id, connected: true })),
    onEntries: (entries) => { h.entries = entries; },
    onBump: () => {},
    notice: (count) => { h.notices.push(count); },
    seenPending: { load: () => [...h.seen], save: (hashes) => { h.seen = hashes; } },
    getEntries: () => h.entries,
    queue: createMcpGestureQueue(),
  };
  return h;
}

const globalServer = srv({ command: "stub", scope: "global" });
const projectServer = srv({ command: "stub-project", scope: "project", root: "/r" });

describe("discovery controller", () => {
  it("nothing starts before the yes, for global or project servers", async () => {
    const h = harness();
    h.discover.raw = [globalServer, projectServer];
    const c = createMcpDiscoveryController(h.deps);
    await c.refresh();
    expect(h.started).toEqual([]);
    expect(h.entries).toHaveLength(2);
    await c.allow(h.entries[0]!.id);
    expect(h.started).toEqual([h.entries[0]!.id]);
  });

  it("don't allow and a changed setting start nothing", async () => {
    const h = harness();
    h.discover.raw = [globalServer];
    const c = createMcpDiscoveryController(h.deps);
    await c.refresh();
    await c.deny(h.entries[0]!.id);
    expect(h.started).toEqual([]);
    // A changed command is a new hash: the old answer does not cover it.
    h.discover.raw = [srv({ command: "stub2", scope: "global" })];
    await c.refresh();
    expect(h.started).toEqual([]);
    expect(h.notices).toEqual([1, 1]);
  });

  it("take back while it connects ends disconnected, at once", async () => {
    const h = harness();
    h.discover.raw = [globalServer];
    const c = createMcpDiscoveryController(h.deps);
    await c.refresh();
    await c.allow(h.entries[0]!.id);
    expect(h.started).toHaveLength(1);
    await c.revoke(h.entries[0]!.id);
    expect(h.disconnected).toEqual([h.entries[0]!.id]);
  });

  it("a revoke between the read and the start wins in discovery", async () => {
    const h = harness();
    h.discover.raw = [globalServer];
    const c = createMcpDiscoveryController(h.deps);
    // Answer first so discovery wants to start it.
    await c.refresh();
    await c.allow(h.entries[0]!.id);
    h.started = [];
    h.disconnected = [];
    // A slow queued task holds the queue after the outer check passed, and
    // the recorded answer is taken back before the start runs. The start
    // must re-check the answer instead of connecting a revoked server.
    let release!: () => void;
    const slow = new Promise<void>((resolve) => { release = resolve; });
    void h.deps.queue.enqueue(h.entries[0]!.id, () => slow);
    h.deps.listStatuses = async () => []; // not live, so discovery wants to start
    const refreshing = c.refresh();
    await new Promise((resolve) => setTimeout(resolve, 10)); // start queued behind slow
    denyGlobalDiscovered(h.entries[0]!.configHash);
    release();
    await refreshing;
    expect(h.started).toHaveLength(0); // no new start after the answer was taken back
  });

  it("off and on fast ends as the last one", async () => {
    const h = harness();
    h.discover.raw = [globalServer];
    const c = createMcpDiscoveryController(h.deps);
    await c.refresh();
    await c.allow(h.entries[0]!.id);
    await c.revoke(h.entries[0]!.id);
    await c.allow(h.entries[0]!.id);
    expect(h.disconnected).toEqual([h.entries[0]!.id]);
    expect(h.started).toHaveLength(2);
  });

  it("one notice for each new hash, and none after a reload", async () => {
    const h = harness();
    h.discover.raw = [globalServer, srv({ command: "other", scope: "global" })];
    await createMcpDiscoveryController(h.deps).refresh();
    expect(h.notices).toEqual([2]);
    // Reload: a new controller over the same seen storage.
    await createMcpDiscoveryController(h.deps).refresh();
    expect(h.notices).toEqual([2]);
    h.discover.raw = [...h.discover.raw, srv({ command: "third", scope: "global" })];
    await createMcpDiscoveryController(h.deps).refresh();
    expect(h.notices).toEqual([2, 1]);
  });

  it("a connected server that leaves the list is disconnected; a failed discovery disconnects nothing", async () => {
    const h = harness();
    h.discover.raw = [globalServer];
    const c = createMcpDiscoveryController(h.deps);
    await c.refresh();
    const id = h.entries[0]!.id;
    await c.allow(id);
    expect(h.connectedIds).toContain(id);
    h.discover.raw = [];
    await c.refresh();
    expect(h.disconnected).toContain(id);
    // Reconnect, then a failed discovery must leave it running.
    h.discover.raw = [globalServer];
    await c.refresh();
    h.disconnected = [];
    h.discover.fail = true;
    await c.refresh();
    expect(h.disconnected).toEqual([]);
  });

  it("a hanging connection does not hold the next gesture", async () => {
    const h = harness();
    h.discover.raw = [globalServer];
    const c = createMcpDiscoveryController(h.deps);
    await c.refresh();
    const allowing = c.allow(h.entries[0]!.id);
    // The connection never ends, yet allow resolves and revoke runs.
    await allowing;
    await c.revoke(h.entries[0]!.id);
    expect(h.disconnected).toEqual([h.entries[0]!.id]);
  });
});
