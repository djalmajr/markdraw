import { describe, expect, it } from "bun:test";
import { useEmptyStorage } from "./test-storage.ts";
import { createMcpGestureQueue } from "./mcp-gesture-queue.ts";
import { createMcpDiscoveryController, type ListedServer, type McpDiscoveryControllerDeps } from "./mcp-discovery-controller.ts";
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
  listed: ListedServer[];
  connectedIds: Set<string>;
  discover: { raw: DiscoveredMcpServer[]; fail?: boolean };
}

function harness(): Harness {
  const h: Harness = {
    deps: undefined as unknown as McpDiscoveryControllerDeps,
    entries: [], started: [], disconnected: [], notices: [], seen: [], listed: [],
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
    listed: { load: () => [...h.listed], save: (servers) => { h.listed = servers; } },
    pause: async () => {},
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

  /** An allowed server that is connected, and what a new list does to it. */
  async function allowed(server: DiscoveredMcpServer) {
    const h = harness();
    h.discover.raw = [server];
    const c = createMcpDiscoveryController(h.deps);
    await c.refresh();
    const { id } = h.entries[0]!;
    await c.allow(id);
    expect(h.connectedIds).toContain(id);
    return { h, c, id };
  }

  it("a server that was taken out of its file, or has other settings now, does not go on running", async () => {
    for (const now of [[], [srv({ command: "stub", env: { MODE: "2" } })]]) {
      const { h, c, id } = await allowed(globalServer);
      h.discover.raw = now;
      await c.refresh();
      expect(h.disconnected).toEqual([id]);
    }
  });

  it("a server of a folder that was closed, or of a program that is not imported any more, ends", async () => {
    const folder = await allowed(projectServer);
    folder.h.deps.roots = () => [];
    folder.h.discover.raw = [];
    await folder.c.refresh();
    expect(folder.h.disconnected).toEqual([folder.id]);
    // Also when its program is not read now: the folder is closed all the same.
    const closed = await allowed(srv({ command: "stub-project", scope: "project", root: "/r", tool: "claude" }));
    closed.h.deps.roots = () => [];
    closed.h.discover.raw = [];
    await closed.c.refresh();
    expect(closed.h.disconnected).toEqual([closed.id]);
    const imported = await allowed(globalServer);
    imported.h.deps.importOpenCode = () => false;
    imported.h.discover.raw = [];
    await imported.c.refresh();
    expect(imported.h.disconnected).toEqual([imported.id]);
  });

  it("a file that reads empty only once ends nothing", async () => {
    const { h, c } = await allowed(globalServer);
    h.discover.raw = [];
    h.deps.pause = async () => { h.discover.raw = [globalServer]; };
    await c.refresh();
    expect(h.disconnected).toEqual([]);
  });

  it("a discovery that fails, at the first or at the second look, ends nothing", async () => {
    const first = await allowed(globalServer);
    first.h.discover.fail = true;
    await first.c.refresh();
    expect(first.h.disconnected).toEqual([]);
    const second = await allowed(globalServer);
    second.h.discover.raw = [];
    second.h.deps.pause = async () => { second.h.discover.fail = true; };
    await second.c.refresh();
    expect(second.h.disconnected).toEqual([]);
  });

  it("an allowed server goes on while nobody knows yet if its provider is connected", async () => {
    const { h, c, id } = await allowed(srv({ command: "stub", tool: "claude" }));
    // The page has just loaded: no provider answered, so its program was not read.
    h.discover.raw = [];
    await c.refresh();
    expect(h.disconnected).toEqual([]);
    // It answered, and the server is really out of the file.
    h.deps.providerKinds = () => ({ claude: "claude-cli" });
    h.deps.connected = () => ({ claude: true });
    await c.refresh();
    expect(h.disconnected).toEqual([id]);
  });

  it("a server that left its file while the page loaded again ends too", async () => {
    const { h, id } = await allowed(globalServer);
    h.discover.raw = [];
    await createMcpDiscoveryController(h.deps).refresh();
    expect(h.disconnected).toEqual([id]);
    // What is kept has no settings of the server: they can have a password.
    h.discover.raw = [srv({ command: "stub", env: { KEY: "secret-value" } })];
    await createMcpDiscoveryController(h.deps).refresh();
    expect(h.listed).toHaveLength(1);
    expect(JSON.stringify(h.listed)).not.toContain("secret-value");
  });

  it("a yes for the whole computer ends when only a folder still has the server", async () => {
    const { h, c, id } = await allowed(globalServer);
    h.discover.raw = [srv({ command: "stub", scope: "project", root: "/r" })];
    await c.refresh();
    expect(h.entries[0]!.id).toBe(id);
    expect(h.disconnected).toEqual([id]);
    // The yes for the folder starts it again.
    await c.allow(id);
    await c.refresh();
    expect(h.disconnected).toEqual([id]);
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
