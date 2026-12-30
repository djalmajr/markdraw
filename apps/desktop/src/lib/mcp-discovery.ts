// Bridge + logic for MCP servers that OTHER agent tools (Claude Code, Codex,
// OpenCode) already configure. Rust (`mcp_discover`) reads + normalizes the raw
// configs; this module decides WHICH tools to read (gated on a connected
// Markdraw provider), dedupes across tools/scopes, and gates every discovered
// server — global and project-scoped alike — behind explicit approval
// (remembered per hash for global, per root + hash for project, TOFU).

import { invoke } from "./chaos-invoke.ts";
import type { MCPServerConfig } from "@markdraw/ai/config-schema.ts";

/** One server as normalized by the Rust `mcp_discover` command. */
export interface DiscoveredMcpServer {
  name: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  tool: "claude" | "codex" | "opencode";
  scope: "global" | "project";
  root?: string;
  sourcePath: string;
}

/** A deduped server ready to surface/connect, with every place it was found. */
export interface DiscoveredEntry {
  /** Stable connection id (`discovered:<hash>`), derived from the identity. */
  id: string;
  name: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  /** "global" if found only in global configs; else "project". Either scope
   *  needs approval before it spawns. */
  scope: "global" | "project";
  /** The project root, for a project-only server (approval is keyed on it). */
  root?: string;
  sources: Array<{ tool: string; scope: string; path: string }>;
  /** SHA-256 of the executable + secret surface — the TOFU approval key. Filled
   *  by {@link withConfigHashes}; "" until then. */
  configHash: string;
}

/** Read + normalize the requested tools' MCP configs (global + per root). */
export function discoverMcpServers(
  roots: string[],
  tools: string[],
): Promise<DiscoveredMcpServer[]> {
  if (tools.length === 0) return Promise.resolve([]);
  return invoke<DiscoveredMcpServer[]>("mcp_discover", { roots, tools });
}

/** The connection target — what makes two configs "the same server" for dedup.
 *  Deliberately excludes env/headers: the same command/url is one server even if
 *  two tools pass different env (TOFU still tracks env via the config hash). */
export function serverIdentity(s: {
  transport: string;
  command?: string;
  args?: string[];
  url?: string;
}): string {
  return s.transport === "http"
    ? `http:${s.url ?? ""}`
    : `stdio:${s.command ?? ""} ${(s.args ?? []).join(" ")}`;
}

/** Cheap, stable, synchronous hash for the connection id (not security). */
function djb2(str: string): string {
  let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

/** Which tools may be read, gated on a CONNECTED provider of the matching kind
 *  (OpenCode has no first-class provider, so it rides a dedicated toggle). */
export function discoveryToolsFor(opts: {
  connected: Record<string, boolean>;
  providerKinds: Record<string, string>;
  importOpenCode: boolean;
}): string[] {
  const tools: string[] = [];
  const anyConnected = (kinds: string[]): boolean =>
    Object.entries(opts.providerKinds).some(
      ([id, kind]) => opts.connected[id] && kinds.includes(kind),
    );
  if (anyConnected(["claude-cli", "anthropic"])) tools.push("claude");
  if (anyConnected(["codex-cli"])) tools.push("codex");
  if (opts.importOpenCode) tools.push("opencode");
  return tools;
}

/** Canonical fingerprint of the secret surface (env + headers), key order
 *  aside. Two configs with the same command/url but different env/headers are
 *  different servers: one approval, one hash and one connection must never
 *  stand in for the other. */
function configFingerprint(s: { env?: Record<string, string>; headers?: Record<string, string> }): string {
  // No variable and an empty list of them are the same settings.
  const sorted = (r?: Record<string, string>) =>
    r && Object.keys(r).length > 0 ? Object.keys(r).sort().map((k) => [k, r[k]] as const) : null;
  return JSON.stringify({ e: sorted(s.env), h: sorted(s.headers) });
}

/** Collapse servers found under multiple tools/scopes into one entry each,
 *  dropping any whose identity already appears as an explicit ai.json server
 *  (`existingIdentities`). Only configs with the same command/url AND the
 *  same env/headers collapse: a project config that adds a variable to a
 *  global command stays its own entry, so its approval never covers the
 *  global one (or the reverse) and the entry that connects is the entry
 *  that was approved. An entry seen in both scopes with identical settings
 *  keeps the global scope (its root is kept for display only). */
export function dedupeDiscovered(
  servers: DiscoveredMcpServer[],
  existingIdentities: Set<string>,
): DiscoveredEntry[] {
  const byKey = new Map<string, DiscoveredEntry>();
  for (const s of servers) {
    const identity = serverIdentity(s);
    if (existingIdentities.has(identity)) continue;
    const key = `${identity}\n${configFingerprint(s)}`;
    const existing = byKey.get(key);
    if (existing) {
      existing.sources.push({ tool: s.tool, scope: s.scope, path: s.sourcePath });
      if (s.scope === "global") existing.scope = "global";
      if (s.scope === "project" && !existing.root) existing.root = s.root;
      continue;
    }
    // The id of a server with no env/headers stays `djb2(identity)` — the id
    // OAuth tokens are stored under (ai_mcp_oauth), so changing it would make
    // everyone log in again. Only a config carrying env or headers gets an
    // id that also covers those, so two variants never share a connection.
    const hasSecretSurface = (s.env && Object.keys(s.env).length > 0) || (s.headers && Object.keys(s.headers).length > 0);
    byKey.set(key, {
      id: `discovered:${djb2(hasSecretSurface ? key : identity)}`,
      name: s.name,
      transport: s.transport,
      command: s.command,
      args: s.args,
      env: s.env,
      url: s.url,
      headers: s.headers,
      scope: s.scope,
      root: s.scope === "project" ? s.root : undefined,
      sources: [{ tool: s.tool, scope: s.scope, path: s.sourcePath }],
      configHash: "",
    });
  }
  return [...byKey.values()];
}

/** SHA-256 (first 16 hex) of the executable + secret surface — the part whose
 *  change must re-trigger approval (a project flipping its command to something
 *  malicious). */
export async function configHashOf(e: DiscoveredEntry): Promise<string> {
  // Keep the object form the approvals were recorded with (env/headers as
  // objects, not pairs), but build them with sorted keys so the same config
  // hashes the same regardless of the order the source file listed them in.
  const sortedObject = (r?: Record<string, string>) =>
    r ? Object.fromEntries(Object.keys(r).sort().map((k) => [k, r[k]])) : null;
  const canon = JSON.stringify({
    t: e.transport,
    c: e.command ?? null,
    a: e.args ?? null,
    e: sortedObject(e.env),
    u: e.url ?? null,
    h: sortedObject(e.headers),
  });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canon));
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 16);
}

/** Fill each entry's `configHash` (mutates + returns the same array).
 *  The id is short, and a folder can have a server made to get the id of another one: the
 *  answer to one card would then count for the other. Only one keeps the id, a global one
 *  before one of a folder; the hash of the settings goes in the id of the others. */
export async function withConfigHashes(entries: DiscoveredEntry[]): Promise<DiscoveredEntry[]> {
  await Promise.all(
    entries.map(async (e) => {
      e.configHash = await configHashOf(e);
    }),
  );
  const taken = new Set<string>();
  const inOrder = [...entries].sort((a, b) =>
    a.scope === b.scope ? a.configHash.localeCompare(b.configHash) : a.scope === "global" ? -1 : 1);
  for (const entry of inOrder) {
    if (taken.has(entry.id)) entry.id = `${entry.id}-${entry.configHash}`;
    taken.add(entry.id);
  }
  return entries;
}

/** Build the MCPServerConfig used to connect a discovered entry. Env/header
 *  `{env:VAR}` refs are resolved in memory at connect time by the existing
 *  secret resolver — never persisted. */
export function toMcpServerConfig(e: DiscoveredEntry): MCPServerConfig {
  return {
    id: e.id,
    name: e.name,
    transport: e.transport,
    enabled: true,
    ...(e.command ? { command: e.command } : {}),
    ...(e.args && e.args.length ? { args: e.args } : {}),
    ...(e.env ? { env: e.env } : {}),
    ...(e.url ? { url: e.url } : {}),
    ...(e.headers ? { headers: e.headers } : {}),
  };
}

// ── Trust store (localStorage): per-machine approvals + the OpenCode toggle ──

const APPROVALS_KEY = "markdraw-mcp-approvals";
const IMPORT_OPENCODE_KEY = "markdraw-import-opencode-mcps";

export type McpApprovalDecision = "allowed" | "denied";
export type DiscoveredDecision = "pending" | McpApprovalDecision;

/** Stored approvals: key → decision. Legacy entries stored `true` for
 *  approvals made before denials existed; they read back as "allowed". */
function loadApprovals(): Record<string, McpApprovalDecision> {
  try {
    const raw = JSON.parse(localStorage.getItem(APPROVALS_KEY) ?? "{}") as Record<string, unknown>;
    const out: Record<string, McpApprovalDecision> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (v === true || v === "allowed") out[k] = "allowed";
      else if (v === "denied") out[k] = "denied";
    }
    return out;
  } catch {
    return {};
  }
}

function saveApprovals(approvals: Record<string, McpApprovalDecision>): void {
  try {
    localStorage.setItem(APPROVALS_KEY, JSON.stringify(approvals));
  } catch {
    // Storage unavailable: the answer lives only for this run.
  }
}

const approvalKey = (root: string, configHash: string): string => `${root} ${configHash}`;
const globalApprovalKey = (configHash: string): string => `global ${configHash}`;

function recordDecision(key: string, decision: McpApprovalDecision | null): void {
  const approvals = loadApprovals();
  if (decision === null) delete approvals[key];
  else approvals[key] = decision;
  saveApprovals(approvals);
}

/** Whether a project-scoped server (at this root + exact config) was approved.
 *  A changed config → new hash → not approved → re-prompt (TOFU). */
export function isApproved(root: string, configHash: string): boolean {
  return loadApprovals()[approvalKey(root, configHash)] === "allowed";
}

export function approveDiscovered(root: string, configHash: string): void {
  recordDecision(approvalKey(root, configHash), "allowed");
}

export function denyDiscovered(root: string, configHash: string): void {
  recordDecision(approvalKey(root, configHash), "denied");
}

/** Take back a project approval (and any denial), so the server waits again. */
export function revokeDiscovered(root: string, configHash: string): void {
  recordDecision(approvalKey(root, configHash), null);
}

export function getProjectApproval(root: string, configHash: string): McpApprovalDecision | null {
  return loadApprovals()[approvalKey(root, configHash)] ?? null;
}

/** Whether a global server (exact config hash) was approved. Global servers
 *  ask once per hash, just like project ones ask per root + hash. */
export function isGlobalApproved(configHash: string): boolean {
  return loadApprovals()[globalApprovalKey(configHash)] === "allowed";
}

export function approveGlobalDiscovered(configHash: string): void {
  recordDecision(globalApprovalKey(configHash), "allowed");
}

export function denyGlobalDiscovered(configHash: string): void {
  recordDecision(globalApprovalKey(configHash), "denied");
}

/** Take back a global approval (and any denial), so the server waits again. */
export function revokeGlobalDiscovered(configHash: string): void {
  recordDecision(globalApprovalKey(configHash), null);
}

export function getGlobalApproval(configHash: string): McpApprovalDecision | null {
  return loadApprovals()[globalApprovalKey(configHash)] ?? null;
}

/** The recorded answer for a discovered entry, by its scope: global answers
 *  are keyed by hash alone, project answers by root + hash. A project answer
 *  never counts for a global entry and vice versa. */
export function discoveredDecision(
  e: Pick<DiscoveredEntry, "scope" | "root" | "configHash">,
): DiscoveredDecision {
  if (!e.configHash) return "pending";
  if (e.scope === "global") return getGlobalApproval(e.configHash) ?? "pending";
  if (!e.root) return "pending";
  return getProjectApproval(e.root, e.configHash) ?? "pending";
}

export function isDiscoveredApproved(e: Pick<DiscoveredEntry, "scope" | "root" | "configHash">): boolean {
  return discoveredDecision(e) === "allowed";
}

export function getImportOpenCodeMcps(): boolean {
  return localStorage.getItem(IMPORT_OPENCODE_KEY) === "true";
}

export function setImportOpenCodeMcps(on: boolean): void {
  localStorage.setItem(IMPORT_OPENCODE_KEY, String(on));
}
