// Desktop bridge to the Rust MCP manager (src-tauri/src/ai_mcp.rs). Wraps the
// Tauri commands so the engine-neutral packages/ai and the settings UI can talk
// to MCP servers without importing Tauri directly.

import { invoke } from "./chaos-invoke.ts";
import { getApiKey } from "./ai-credentials.ts";
import { createReconnectBreaker } from "./reconnect-breaker.ts";
import type { MCPBridge, MCPToolDescriptor } from "@markdraw/ai/mcp-tools.ts";
import type { MCPServerConfig } from "@markdraw/ai/config-schema.ts";
import { expandRecord, type HostResolvers } from "@markdraw/ai/resolve-credential.ts";

export interface McpServerStatus {
  id: string;
  connected: boolean;
  toolCount: number;
  /** OAuth-gated HTTP server with no usable stored tokens — the UI offers an
   *  "Authorize" action wired to {@link authorizeMcpServer}. */
  requiresAuth?: boolean;
}

/** The last connection that was asked for, of one server. */
interface Connection {
  /** With the secrets already resolved; none until they are. */
  config?: MCPServerConfig;
  isPending: boolean;
  made: Promise<McpServerStatus>;
  /** Ends when another connection takes its place, or the server is switched off. */
  replaced: Promise<false>;
  replace: () => void;
}

/** By server id. A server that was switched off or removed has none, and so it is
 *  never connected again by itself. */
const connections = new Map<string, Connection>();

let listChanged = (): void => {};

/** `listener` runs after each connection or disconnection that ends, well or not, whoever asked for it:
 *  what {@link listMcpServers} said before is old by then. */
export function onMcpListChange(listener: () => void): void {
  listChanged = listener;
}

/** Reconnects are capped (5 per 30s sliding window, exponential backoff): a
 *  crash-looping stdio server must not become a spawn loop (the omp project's
 *  issue #1592). */
const reconnectBreaker = createReconnectBreaker();

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Opens a connection, which replaces the one before: Rust stops that one when it is
 *  still being made. */
function connect(
  id: string,
  configured: MCPServerConfig | Promise<MCPServerConfig>,
  command = "ai_mcp_connect",
): Promise<McpServerStatus> {
  const isLast = () => connections.get(id) === connection;
  const make = async () => {
    const config = await configured;
    connection.config = config;
    // Switched off, removed or connected again while the secrets were read.
    if (!isLast()) throw new Error(`MCP connect stopped: ${id}`);
    const status = await invoke<McpServerStatus>(command, { config });
    if (isLast()) reconnectBreaker.reset(id);
    return status;
  };
  const connection = { isPending: true } as Connection;
  connection.replaced = new Promise((done) => { connection.replace = () => done(false); });
  connections.get(id)?.replace();
  connections.set(id, connection);
  connection.made = make().finally(() => {
    connection.isPending = false;
    listChanged();
  });
  return connection.made;
}

/** Whether the server is connected, once nobody is connecting it any more. */
async function isConnected(id: string): Promise<boolean> {
  for (;;) {
    const connection = connections.get(id);
    if (!connection) return false;
    // One that was replaced can still take minutes: an authorization waits for the person.
    const connected = await Promise.race([
      connection.made.then((status) => status.connected, () => false),
      connection.replaced,
    ]);
    if (connections.get(id) === connection) return connected;
  }
}

/** By server id: calls that fail together wait for the same reconnection. */
const reconnections = new Map<string, Promise<boolean>>();

/** One reconnect-and-retry pass for a call that failed with "not connected". `used` is
 *  the connection that the call had. The connection of a person is never replaced here,
 *  only waited for. False when the server is not connected in the end (caller rethrows
 *  the original error). */
function tryReconnect(id: string, used: Connection | undefined): Promise<boolean> {
  const reconnect = async () => {
    if (used && connections.get(id) === used) {
      const delay = reconnectBreaker.nextDelay(id);
      if (delay === null) return false;
      await sleep(delay);
      // Read after the wait: the person can have changed or removed the server.
      if (connections.get(id) === used) {
        if (!used.config) return false;
        // Its failure is read below.
        connect(id, used.config).catch(() => {});
      }
    }
    return isConnected(id);
  };
  let reconnection = reconnections.get(id);
  if (!reconnection) {
    reconnection = reconnect().finally(() => reconnections.delete(id));
    reconnections.set(id, reconnection);
  }
  return reconnection;
}

/** `work`, or an error as soon as the run is stopped. */
function unlessStopped<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const stop = () => reject(new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

function isNotConnectedError(e: unknown): boolean {
  return /not connected/i.test(e instanceof Error ? e.message : String(e));
}

/** Invoke one MCP tool, threading the run's abort signal: a `callId` lets Rust
 *  cancel the in-flight call when the user stops the turn. A call that fails
 *  because the server dropped gets ONE reconnect-and-retry pass, guarded by
 *  the circuit breaker. */
async function callMcpTool(
  server: string,
  name: string,
  args: unknown,
  opts?: { signal?: AbortSignal },
): Promise<unknown> {
  // None while it is being made: a call that fails then waits for it.
  const connection = connections.get(server);
  const used = connection?.isPending ? undefined : connection;
  try {
    return await callMcpToolOnce(server, name, args, opts);
  } catch (e) {
    if (!isNotConnectedError(e) || opts?.signal?.aborted) throw e;
    if (!(await unlessStopped(tryReconnect(server, used), opts?.signal))) throw e;
    return callMcpToolOnce(server, name, args, opts);
  }
}

async function callMcpToolOnce(
  server: string,
  name: string,
  args: unknown,
  opts?: { signal?: AbortSignal },
): Promise<unknown> {
  const signal = opts?.signal;
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  // Every call carries its own number, with or without a signal: a re-sent
  // call after a page reload repeats it, and Rust drops the repetition.
  const callId = crypto.randomUUID();
  const onAbort = () => {
    void invoke("ai_mcp_cancel_call", { callId }).catch(() => {});
  };
  if (signal) signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await invoke<unknown>("ai_mcp_call_tool", { server, name, args, callId });
  } finally {
    if (signal) signal.removeEventListener("abort", onAbort);
  }
}

/** The bridge the chat engine uses to discover + invoke MCP tools. */
export function createMcpBridge(): MCPBridge {
  return {
    listTools: () => invoke<MCPToolDescriptor[]>("ai_mcp_list_tools"),
    callTool: (server, name, args, opts) => callMcpTool(server, name, args, opts),
  };
}

/** Resolvers for `{env:VAR}` / `{file:path}` / `{keychain:id}` references in MCP
 *  `env` / `headers`. Secrets resolve here (in memory, at connect time) and the
 *  resolved values go straight to Rust — `ai.json` only ever holds the refs. */
function mcpSecretResolvers(): HostResolvers {
  return {
    env: (name) => invoke<string | null>("ai_read_env", { name }).then((v) => v ?? undefined),
    file: async (path) => {
      try {
        return await invoke<string>("read_file", { path });
      } catch {
        return undefined; // missing/unreadable file -> ref unresolved -> key dropped
      }
    },
    keychain: (id) => getApiKey(id).then((k) => k ?? undefined),
  };
}

/** Resolve secret references in a server's `env`/`headers` before it crosses the
 *  IPC boundary. Keys whose refs can't be resolved are dropped (never sent as a
 *  literal `{env:...}` placeholder). */
async function resolveServerSecrets(config: MCPServerConfig): Promise<MCPServerConfig> {
  if (!config.env && !config.headers) return config;
  const resolvers = mcpSecretResolvers();
  return {
    ...config,
    ...(config.env ? { env: await expandRecord(config.env, resolvers) } : {}),
    ...(config.headers ? { headers: await expandRecord(config.headers, resolvers) } : {}),
  };
}

/** Connect (or reconnect) one server. The Rust manager spawns the stdio child
 *  process or opens the Streamable-HTTP connection, then lists + caches tools.
 *  `env`/`headers` secret references are resolved first (see config-schema). */
export function connectMcpServer(config: MCPServerConfig): Promise<McpServerStatus> {
  return connect(config.id, resolveServerSecrets(config));
}

/** Run the interactive OAuth flow for an OAuth-gated HTTP server: Rust opens the
 *  browser, captures the loopback redirect, stores the tokens, then reconnects.
 *  Resolves to the post-auth status (connected, with its tools). */
export async function authorizeMcpServer(config: MCPServerConfig): Promise<McpServerStatus> {
  const { id } = config;
  const authorizing = connect(id, resolveServerSecrets(config), "ai_mcp_authorize");
  const own = connections.get(id);
  const result = await authorizing.then((status) => ({ status }), (error: unknown) => ({ error }));
  // The browser can take minutes, and Rust connects at the end with this configuration,
  // over what the person did meanwhile. That wins, also when this connection fails.
  const last = connections.get(id);
  if (!last) await disconnectMcpServer(id);
  // With no configuration yet, it still reads its secrets, and connects after this.
  else if (last !== own && last.config) return connect(id, last.config);
  if ("error" in result) throw result.error;
  return result.status;
}

export function disconnectMcpServer(id: string): Promise<void> {
  // Deliberate disconnects (toggle off / remove) must not auto-reconnect.
  connections.get(id)?.replace();
  connections.delete(id);
  // Whoever asks does not wait for the end, so the list is told here.
  return invoke<void>("ai_mcp_disconnect", { id }).finally(() => listChanged());
}

export function listMcpServers(): Promise<McpServerStatus[]> {
  return invoke<McpServerStatus[]>("ai_mcp_list_servers");
}

/** Connect every enabled server in parallel (Promise.allSettled — a slow or
 *  bad server must not block the others). Each entry still resolves its
 *  secrets and connects independently; per-server failures are logged and
 *  swallowed. Returns the ids that connected, in input order. */
export async function connectEnabledServers(
  servers: MCPServerConfig[] | undefined,
): Promise<string[]> {
  const enabled = (servers ?? []).filter((server) => server.enabled !== false);
  const results = await Promise.allSettled(
    enabled.map((server) => connectMcpServer(server)),
  );
  const connected: string[] = [];
  results.forEach((result, index) => {
    const server = enabled[index];
    if (!server) return;
    if (result.status === "fulfilled") connected.push(server.id);
    else console.warn(`[mcp] connect failed for "${server.id}":`, result.reason);
  });
  return connected;
}
