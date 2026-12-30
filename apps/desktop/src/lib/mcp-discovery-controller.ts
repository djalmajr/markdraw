// Discovery of MCP servers from other programs, and the answers to them.
//
// The gesture queue holds only the write of the answer and the *start* of a
// connection or disconnection: `connect`/`disconnect` in ai-mcp.ts register
// the newest gesture as soon as they are called, so starting one is enough
// for the next gesture to win. Waiting for a connection (20s+) or a browser
// login (minutes) would hold every later gesture of that server, so the end
// of the connection and the status read happen outside the queue, in the
// caller.

import type { MCPServerConfig } from "@markdraw/ai/config-schema.ts";
import {
  approveDiscovered,
  approveGlobalDiscovered,
  dedupeDiscovered,
  denyDiscovered,
  denyGlobalDiscovered,
  discoveredDecision,
  discoveryToolsFor,
  isDiscoveredApproved,
  revokeDiscovered,
  revokeGlobalDiscovered,
  toMcpServerConfig,
  withConfigHashes,
  type DiscoveredEntry,
  type DiscoveredMcpServer,
} from "./mcp-discovery.ts";
import type { McpGestureQueue } from "./mcp-gesture-queue.ts";

export interface McpDiscoveryControllerDeps {
  discover: (roots: string[], tools: string[]) => Promise<DiscoveredMcpServer[]>;
  existingIdentities: () => Set<string>;
  roots: () => string[];
  providerKinds: () => Record<string, string>;
  connected: () => Record<string, boolean>;
  importOpenCode: () => boolean;
  connect: (config: MCPServerConfig) => Promise<unknown>;
  disconnect: (id: string) => Promise<unknown>;
  listStatuses: () => Promise<Array<{ id: string; connected: boolean }>>;
  onEntries: (entries: DiscoveredEntry[]) => void;
  onBump: () => void;
  /** Show the pending notice for `count` newly seen pending servers. */
  notice: (count: number) => void;
  /** Hashes already told about, persisted across starts. */
  seenPending: { load: () => string[]; save: (hashes: string[]) => void };
  getEntries: () => DiscoveredEntry[];
  queue: McpGestureQueue;
}

export interface McpDiscoveryController {
  refresh: () => Promise<void>;
  allow: (id: string) => Promise<void>;
  deny: (id: string) => Promise<void>;
  revoke: (id: string) => Promise<void>;
}

export function createMcpDiscoveryController(deps: McpDiscoveryControllerDeps): McpDiscoveryController {
  // Start only: the call itself registers the gesture in ai-mcp.ts, so the
  // queue can move on while the connection is still being made.
  const startConnect = (entry: DiscoveredEntry): void => {
    void deps.connect(toMcpServerConfig(entry)).catch(() => {});
  };
  const startDisconnect = (id: string): void => {
    void deps.disconnect(id).catch(() => {});
  };

  function record(id: string, decision: "allowed" | "denied" | null): DiscoveredEntry | undefined {
    const entry = deps.getEntries().find((e) => e.id === id);
    if (!entry) return undefined;
    if (entry.scope === "global") {
      if (decision === "allowed") approveGlobalDiscovered(entry.configHash);
      else if (decision === "denied") denyGlobalDiscovered(entry.configHash);
      else revokeGlobalDiscovered(entry.configHash);
    } else if (entry.root) {
      if (decision === "allowed") approveDiscovered(entry.root, entry.configHash);
      else if (decision === "denied") denyDiscovered(entry.root, entry.configHash);
      else revokeDiscovered(entry.root, entry.configHash);
    } else {
      return undefined;
    }
    return entry;
  }

  const allow: McpDiscoveryController["allow"] = (id) =>
    deps.queue.enqueue(id, () => {
      const entry = record(id, "allowed");
      deps.onBump();
      if (entry) startConnect(entry);
    });

  const deny: McpDiscoveryController["deny"] = (id) =>
    deps.queue.enqueue(id, () => {
      record(id, "denied");
      deps.onBump();
      startDisconnect(id);
    });

  const revoke: McpDiscoveryController["revoke"] = (id) =>
    deps.queue.enqueue(id, () => {
      record(id, null);
      deps.onBump();
      startDisconnect(id);
    });

  let generation = 0;

  async function refresh(): Promise<void> {
    const mine = ++generation;
    const roots = deps.roots();
    const tools = discoveryToolsFor({
      connected: deps.connected(),
      providerKinds: deps.providerKinds(),
      importOpenCode: deps.importOpenCode(),
    });
    let entries: DiscoveredEntry[];
    try {
      const raw = await deps.discover(roots, tools);
      entries = await withConfigHashes(dedupeDiscovered(raw, deps.existingIdentities()));
    } catch {
      // A failed discovery disconnects nothing.
      return;
    }
    if (mine !== generation) return;
    deps.onEntries(entries);

    // One notice for the batch, only for hashes never told about.
    const openRoots = new Set(roots);
    const pending = entries.filter(
      (e) => discoveredDecision(e) === "pending" && (e.scope === "global" || (!!e.root && openRoots.has(e.root))),
    );
    if (pending.length > 0) {
      const seen = new Set(deps.seenPending.load());
      const fresh = pending.filter((e) => !seen.has(e.configHash));
      if (fresh.length > 0) {
        for (const e of fresh) seen.add(e.configHash);
        deps.seenPending.save([...seen]);
        deps.notice(fresh.length);
      }
    }

    let live = new Set<string>();
    try {
      live = new Set((await deps.listStatuses()).filter((s) => s.connected).map((s) => s.id));
    } catch {
      // No live list: start what is approved; the connection layer dedupes.
    }
    if (mine !== generation) return;

    const starts: Promise<unknown>[] = [];
    for (const e of entries) {
      if (!isDiscoveredApproved(e) || live.has(e.id)) continue;
      // Re-check the answer at the moment of the start: a revoke recorded
      // between the read and the start must win.
      starts.push(
        deps.queue.enqueue(e.id, () => {
          const current = deps.getEntries().find((x) => x.id === e.id);
          if (current && isDiscoveredApproved(current)) startConnect(current);
        }),
      );
    }
    // Stale: a connected discovered server that is no longer in the list.
    const present = new Set(entries.map((e) => e.id));
    for (const id of live) {
      if (id.startsWith("discovered:") && !present.has(id)) {
        starts.push(deps.queue.enqueue(id, () => startDisconnect(id)));
      }
    }
    await Promise.allSettled(starts);
  }

  return { refresh, allow, deny, revoke };
}
