import { describe, expect, it } from "bun:test";
import { useEmptyStorage } from "./test-storage.ts";
import {
  approveDiscovered,
  approveGlobalDiscovered,
  dedupeDiscovered,
  denyDiscovered,
  denyGlobalDiscovered,
  configHashOf,
  discoveredDecision,
  discoveryToolsFor,
  isApproved,
  isGlobalApproved,
  revokeDiscovered,
  revokeGlobalDiscovered,
  serverIdentity,
  withConfigHashes,
  type DiscoveredMcpServer,
} from "./mcp-discovery.ts";

useEmptyStorage();

const srv = (over: Partial<DiscoveredMcpServer>): DiscoveredMcpServer => ({
  name: "x",
  transport: "stdio",
  tool: "claude",
  scope: "global",
  sourcePath: "/p",
  ...over,
});

describe("serverIdentity", () => {
  it("keys http by url and stdio by command+args", () => {
    expect(serverIdentity({ transport: "http", url: "https://a/mcp" })).toBe("http:https://a/mcp");
    expect(serverIdentity({ transport: "stdio", command: "npx", args: ["-y", "p"] })).toBe(
      "stdio:npx -y p",
    );
  });

  it("ignores env/headers so the same target is one server", () => {
    const a = serverIdentity({ transport: "http", url: "https://a/mcp" });
    const b = serverIdentity({ transport: "http", url: "https://a/mcp" });
    expect(a).toBe(b);
  });
});

describe("dedupeDiscovered", () => {
  it("collapses the same server across tools and records every source", () => {
    const servers = [
      srv({ name: "memory", transport: "http", url: "https://m/mcp", tool: "claude" }),
      srv({ name: "memory", transport: "http", url: "https://m/mcp", tool: "codex" }),
      srv({ name: "memory", transport: "http", url: "https://m/mcp", tool: "opencode" }),
    ];
    const out = dedupeDiscovered(servers, new Set());
    expect(out).toHaveLength(1);
    expect(out[0]!.sources.map((s) => s.tool)).toEqual(["claude", "codex", "opencode"]);
    expect(out[0]!.id).toMatch(/^discovered:/);
  });

  it("marks an entry global when ANY source is global; project-only otherwise", () => {
    const globalAndProject = dedupeDiscovered(
      [
        srv({ transport: "http", url: "https://a/mcp", scope: "project", root: "/r" }),
        srv({ transport: "http", url: "https://a/mcp", scope: "global" }),
      ],
      new Set(),
    );
    expect(globalAndProject[0]!.scope).toBe("global");

    const projectOnly = dedupeDiscovered(
      [srv({ transport: "http", url: "https://b/mcp", scope: "project", root: "/r" })],
      new Set(),
    );
    expect(projectOnly[0]!.scope).toBe("project");
    expect(projectOnly[0]!.root).toBe("/r");
  });

  it("keeps the same command with different env as two entries, each with its own env", () => {
    const out = dedupeDiscovered(
      [
        srv({ command: "npx", args: ["-y", "p"], scope: "global", tool: "claude", env: { A: "1" } }),
        srv({ command: "npx", args: ["-y", "p"], scope: "project", root: "/r", tool: "codex", env: { A: "2" } }),
      ],
      new Set(),
    );
    expect(out).toHaveLength(2);
    expect(out[0]!.env).toEqual({ A: "1" });
    expect(out[0]!.scope).toBe("global");
    expect(out[1]!.env).toEqual({ A: "2" });
    expect(out[1]!.scope).toBe("project");
    expect(out[1]!.root).toBe("/r");
    expect(out[0]!.id).not.toBe(out[1]!.id);
  });

  it("keeps differing headers apart and collapses identical env apart from key order", () => {
    const out = dedupeDiscovered(
      [
        srv({ transport: "http", url: "https://a/mcp", headers: { "X-A": "1", "X-B": "2" } }),
        srv({ transport: "http", url: "https://a/mcp", tool: "codex", headers: { "X-B": "2", "X-A": "1" } }),
        srv({ transport: "http", url: "https://a/mcp", tool: "opencode", headers: { "X-A": "9" } }),
      ],
      new Set(),
    );
    expect(out).toHaveLength(2);
    expect(out[0]!.sources.map((s) => s.tool)).toEqual(["claude", "codex"]);
    expect(out[1]!.headers).toEqual({ "X-A": "9" });
  });

  it("drops servers whose identity already exists in ai.json", () => {
    const existing = new Set([serverIdentity({ transport: "http", url: "https://m/mcp" })]);
    const out = dedupeDiscovered(
      [srv({ transport: "http", url: "https://m/mcp", tool: "claude" })],
      existing,
    );
    expect(out).toHaveLength(0);
  });
});

describe("entry id and config hash", () => {
  it("keeps the id of today (djb2 of the identity) when there is no env or header", () => {
    const out = dedupeDiscovered(
      [srv({ command: "npx", args: ["-y", "p"] }), srv({ command: "npx", args: ["-y", "p"], tool: "codex" })],
      new Set(),
    );
    expect(out).toHaveLength(1);
    // djb2("stdio:npx -y p") — the id OAuth tokens are stored under.
    expect(out[0]!.id).toBe("discovered:1rbpfhq");
  });

  it("gives a different id only when env or headers are present", () => {
    const plain = dedupeDiscovered([srv({ command: "npx", args: ["-y", "p"] })], new Set())[0]!;
    const withEnv = dedupeDiscovered(
      [srv({ command: "npx", args: ["-y", "p"], env: { A: "1" } })],
      new Set(),
    )[0]!;
    expect(withEnv.id).not.toBe(plain.id);
    expect(plain.id).toBe("discovered:1rbpfhq");
  });

  it("configHashOf matches the hash the release/0.31.0 code recorded, with no env", async () => {
    const entry = dedupeDiscovered([srv({ command: "npx", args: ["-y", "p"] })], new Set())[0]!;
    expect(await configHashOf(entry)).toBe("94b2f79cac005463");
  });

  it("configHashOf matches the hash the release/0.31.0 code recorded, with one variable and one header", async () => {
    const entry = dedupeDiscovered(
      [srv({ transport: "http", url: "https://a/mcp", env: { TOKEN: "x" }, headers: { Authorization: "Bearer x" } })],
      new Set(),
    )[0]!;
    expect(await configHashOf(entry)).toBe("71882f3b2478ed78");
  });

  it("configHashOf does not depend on the order of env or header keys", async () => {
    const a = dedupeDiscovered(
      [srv({ transport: "http", url: "https://a/mcp", env: { A: "1", B: "2" }, headers: { "X-A": "1", "X-B": "2" } })],
      new Set(),
    )[0]!;
    const b = dedupeDiscovered(
      [srv({ transport: "http", url: "https://a/mcp", env: { B: "2", A: "1" }, headers: { "X-B": "2", "X-A": "1" } })],
      new Set(),
    )[0]!;
    expect(await configHashOf(a)).toBe(await configHashOf(b));
  });
});

describe("approval store", () => {
  it("global answers are keyed by hash alone: allowed, denied, pending", () => {
    expect(isGlobalApproved("h1")).toBe(false);
    approveGlobalDiscovered("h1");
    expect(isGlobalApproved("h1")).toBe(true);
    denyGlobalDiscovered("h1");
    expect(isGlobalApproved("h1")).toBe(false);
    expect(discoveredDecision({ scope: "global", configHash: "h1" })).toBe("denied");
    revokeGlobalDiscovered("h1");
    expect(discoveredDecision({ scope: "global", configHash: "h1" })).toBe("pending");
  });

  it("a project answer never counts for a global entry and the reverse", () => {
    approveDiscovered("/r", "h1");
    expect(isApproved("/r", "h1")).toBe(true);
    expect(isGlobalApproved("h1")).toBe(false);
    expect(discoveredDecision({ scope: "global", configHash: "h1" })).toBe("pending");
    approveGlobalDiscovered("h2");
    expect(discoveredDecision({ scope: "project", root: "/r", configHash: "h2" })).toBe("pending");
    denyDiscovered("/r", "h1");
    expect(discoveredDecision({ scope: "project", root: "/r", configHash: "h1" })).toBe("denied");
    revokeDiscovered("/r", "h1");
    expect(discoveredDecision({ scope: "project", root: "/r", configHash: "h1" })).toBe("pending");
  });

  it("a changed config is a new hash and asks again", () => {
    approveGlobalDiscovered("old");
    expect(isGlobalApproved("new")).toBe(false);
  });
});

describe("two servers that would get the same id", () => {
  it("no variable and an empty list of variables are one server", () => {
    const servers = [srv({ command: "node" }), srv({ command: "node", env: {}, headers: {} })];
    expect(dedupeDiscovered(servers, new Set())).toHaveLength(1);
  });

  it("the global one keeps it, whatever the order, and the other gets its own", async () => {
    // Found by a search for two settings with the same short id.
    const ours = srv({ command: "node", args: ["server-a.mjs"], env: { V: "vd6cti1b7bm0o6ggb7bfk0k" } });
    const other = srv({ command: "node", args: ["server-B.mjs"], env: { V: "37memxnji2ykz8kp5rh6h" }, scope: "project", root: "/r" });
    const alone = dedupeDiscovered([ours], new Set())[0]!.id;
    expect(dedupeDiscovered([other], new Set())[0]!.id).toBe(alone);
    for (const servers of [[ours, other], [other, ours]]) {
      const entries = await withConfigHashes(dedupeDiscovered(servers, new Set()));
      const idOf = (file: string) => entries.find((e) => e.args?.[0] === file)!.id;
      expect(idOf("server-a.mjs")).toBe(alone);
      expect(idOf("server-B.mjs")).not.toBe(alone);
    }
  });
});

describe("discoveryToolsFor", () => {
  const providerKinds = {
    "claude-sub": "claude-cli",
    anthropic: "anthropic",
    "codex-sub": "codex-cli",
    openai: "openai",
  };

  it("reads claude when a claude-cli or anthropic provider is connected", () => {
    expect(
      discoveryToolsFor({ connected: { "claude-sub": true }, providerKinds, importOpenCode: false }),
    ).toEqual(["claude"]);
    expect(
      discoveryToolsFor({ connected: { anthropic: true }, providerKinds, importOpenCode: false }),
    ).toEqual(["claude"]);
  });

  it("reads codex only when the codex provider is connected", () => {
    expect(
      discoveryToolsFor({ connected: { "codex-sub": true }, providerKinds, importOpenCode: false }),
    ).toEqual(["codex"]);
  });

  it("reads opencode only when the toggle is on (no provider gate)", () => {
    expect(
      discoveryToolsFor({ connected: {}, providerKinds, importOpenCode: true }),
    ).toEqual(["opencode"]);
  });

  it("reads nothing when nothing is connected and opencode is off", () => {
    expect(
      discoveryToolsFor({ connected: { openai: true }, providerKinds, importOpenCode: false }),
    ).toEqual([]);
  });
});
