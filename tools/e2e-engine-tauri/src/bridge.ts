/**
 * Minimal WebSocket client for `tauri-plugin-mcp-bridge` (0.13.x), adapted
 * from `apps/desktop/e2e/bridge.ts`: requests `{id, command, args}`,
 * responses `{id, success, data|error}`. Connect performs a `list_windows`
 * handshake so a non-bridge socket on the port does not pass.
 *
 * The plugin's Linux `execute_js` path times out server-side at 5s, so the
 * default request timeout (4.5s) stays under it regardless of caller budget.
 */
import type { BridgeWindowInfo } from "./options.ts";

export interface BridgeWindowList {
  readonly windows: BridgeWindowInfo[];
}

interface PendingRequest {
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

export class BridgeError extends Error {}

/**
 * Raised only when this client's own request timer fires — a structured
 * signal, distinct from a page/bridge error whose text merely mentions
 * a timeout. Callers classify `instanceof BridgeTimeoutError`, never
 * the message wording.
 */
export class BridgeTimeoutError extends BridgeError {}

export class TauriBridgeClient {
  readonly #ws: WebSocket;
  readonly #pending = new Map<string, PendingRequest>();
  #counter = 0;
  #closed = false;

  private constructor(ws: WebSocket) {
    this.#ws = ws;
    ws.addEventListener("message", (event: MessageEvent) => {
      const raw = typeof event.data === "string" ? event.data : "";
      let parsed: {
        id?: string;
        success?: boolean;
        data?: unknown;
        error?: string;
      };
      try {
        parsed = JSON.parse(raw) as typeof parsed;
      } catch {
        return;
      }
      if (typeof parsed.id !== "string") return; // broadcast, not a response
      const req = this.#pending.get(parsed.id);
      if (req === undefined) return;
      this.#pending.delete(parsed.id);
      if (req.timer !== undefined) clearTimeout(req.timer);
      if (parsed.success === true) req.resolve(parsed.data);
      else
        req.reject(
          new BridgeError(parsed.error ?? "unknown bridge error"),
        );
    });
    const failAll = (message: string) => {
      for (const [id, req] of this.#pending) {
        this.#pending.delete(id);
        if (req.timer !== undefined) clearTimeout(req.timer);
        req.reject(new BridgeError(message));
      }
    };
    ws.addEventListener("error", () => {
      if (!this.#closed) failAll("bridge WebSocket error");
    });
    ws.addEventListener("close", () => {
      this.#closed = true;
      failAll("bridge WebSocket closed");
    });
  }

  static async connect(
    host: string,
    port: number,
    handshakeTimeoutMs: number,
  ): Promise<TauriBridgeClient> {
    const url = `ws://${host}:${port}`;
    const ws = new WebSocket(url);
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          try {
            ws.close();
          } catch {
            // already closing
          }
          reject(
            new BridgeTimeoutError(
              `timeout connecting to bridge at ${url} (${handshakeTimeoutMs}ms)`,
            ),
          );
        }, handshakeTimeoutMs);
        ws.addEventListener("open", () => {
          clearTimeout(timer);
          resolve();
        }, { once: true });
        ws.addEventListener("error", () => {
          clearTimeout(timer);
          reject(new BridgeError(`WebSocket error connecting to ${url}`));
        }, { once: true });
      });
    } catch (err) {
      throw err instanceof BridgeError
        ? err
        : new BridgeError(
            `cannot connect to bridge at ${url}: ${(err as Error).message}`,
          );
    }
    const client = new TauriBridgeClient(ws);
    try {
      const windows = await client.send(
        "list_windows",
        {},
        handshakeTimeoutMs,
      );
      client.lastWindows = normalizeWindows(windows);
    } catch (err) {
      client.close();
      throw new BridgeError(
        `${url} accepted a WebSocket but failed the list_windows handshake (not the MCP bridge?): ${(err as Error).message}`,
      );
    }
    return client;
  }

  lastWindows: BridgeWindowInfo[] = [];

  get closed(): boolean {
    return this.#closed;
  }

  async send(
    command: string,
    args: Record<string, unknown> = {},
    timeoutMs = 4_500,
  ): Promise<unknown> {
    if (this.#closed) throw new BridgeError("bridge client is closed");
    const id = `req-${++this.#counter}`;
    return new Promise<unknown>((resolve, reject) => {
      const req: PendingRequest = { resolve, reject };
      req.timer = setTimeout(() => {
        if (this.#pending.delete(id)) {
          reject(
            new BridgeTimeoutError(
              `bridge timeout after ${timeoutMs}ms waiting for "${command}"`,
            ),
          );
        }
      }, timeoutMs);
      // Do not let a pending request timer pin a short-lived test process.
      (req.timer as { unref?: () => void }).unref?.();
      this.#pending.set(id, req);
      try {
        this.#ws.send(JSON.stringify({ id, command, args }));
      } catch (err) {
        if (req.timer !== undefined) clearTimeout(req.timer);
        this.#pending.delete(id);
        reject(err as Error);
      }
    });
  }

  async listWindows(
    timeoutMs = 4_500,
  ): Promise<BridgeWindowInfo[]> {
    const windows = normalizeWindows(
      await this.send("list_windows", {}, timeoutMs),
    );
    this.lastWindows = windows;
    return windows;
  }

  /** Raw `execute_js`; maps the plugin's `{__mcp_error__}` sentinel to a throw. */
  async evalJs(script: string, timeoutMs = 4_500): Promise<unknown> {
    const result = await this.send(
      "execute_js",
      { script },
      timeoutMs,
    );
    if (
      result !== null &&
      typeof result === "object" &&
      "__mcp_error__" in result
    ) {
      throw new BridgeError(
        `execute_js failed: ${String((result as { __mcp_error__: unknown }).__mcp_error__)}`,
      );
    }
    return result;
  }

  /** Invoke a Tauri command from inside the webview (like bridge.ts `invoke`). */
  async invoke(
    command: string,
    args: Record<string, unknown> = {},
    timeoutMs = 4_500,
  ): Promise<unknown> {
    const script =
      `(async () => { return await window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)}); })()`;
    try {
      return await this.evalJs(script, timeoutMs);
    } catch (err) {
      if (err instanceof BridgeTimeoutError) throw err;
      throw new BridgeError(
        `tauri invoke ${command} failed: ${(err as Error).message}`,
      );
    }
  }

  async emit(
    eventName: string,
    payload: unknown = null,
    timeoutMs = 4_500,
  ): Promise<unknown> {
    return this.send(
      "invoke_tauri",
      {
        command: "plugin:mcp-bridge|emit_event",
        args: { eventName, payload },
      },
      timeoutMs,
    );
  }

  close(): void {
    this.#closed = true;
    try {
      this.#ws.close();
    } catch {
      // already closed
    }
  }
}

export function normalizeWindows(data: unknown): BridgeWindowInfo[] {
  if (!Array.isArray(data)) return [];
  return data.filter(
    (w): w is BridgeWindowInfo =>
      w !== null && typeof w === "object",
  );
}
