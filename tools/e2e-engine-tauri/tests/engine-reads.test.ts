import { afterEach, describe, expect, test } from "bun:test";
import { EngineError } from "e2e/engine";
import {
  BridgeError,
  BridgeTimeoutError,
  TauriBridgeClient,
} from "../src/bridge.ts";
import { tauri } from "../src/index.ts";

/**
 * Engine-level tests against a fake bridge (Bun.serve websocket on an
 * ephemeral port), for the findings that need no real app:
 * F1 timeout classification in locate/observe, F3 identity-guard
 * aftermath, F4 reload-mark freshness.
 */

type Mode =
  | "slow-reader"
  | "timeout-word-error"
  | "empty-reader"
  | "owner-title"
  | "mark-fails"
  | "mark-not-written"
  | "mark-ok-never-fresh";

let server: ReturnType<typeof Bun.serve> | null = null;

const READER_MARKER = "__e2eTauriNextId";

function startFakeBridge(mode: Mode): { port: number } {
  let pageMark: string | null = null;
  server = Bun.serve({
    port: 0,
    fetch(req, srv) {
      if (srv.upgrade(req, { data: {} })) return undefined;
      return new Response("nope", { status: 404 });
    },
    websocket: {
      message(ws, raw) {
        const msg = JSON.parse(String(raw)) as {
          id: string;
          command: string;
          args?: { script?: string };
        };
        const script = msg.args?.script ?? "";
        const reply = (data: unknown) =>
          ws.send(JSON.stringify({ id: msg.id, success: true, data }));
        const fail = (error: string) =>
          reply({ __mcp_error__: error });
        if (msg.command === "list_windows") {
          reply([
            {
              label: "main",
              title: mode === "owner-title" ? "Markdraw" : "Markdraw (e2e)",
              url: "http://127.0.0.1:2446/",
            },
          ]);
          return;
        }
        if (msg.command !== "execute_js") {
          reply(null);
          return;
        }
        const respond = () => {
          if (script.includes(READER_MARKER)) {
            if (mode === "timeout-word-error") {
              fail("execution timeout inside page");
              return;
            }
            reply({
              nodes:
                mode === "empty-reader"
                  ? []
                  : [
                      {
                        ref: { id: "n1", revision: "" },
                        role: "heading",
                        name: "Slow heading",
                        text: "Slow heading",
                      },
                    ],
              truncated: false,
              title: "Markdraw",
              url: "http://127.0.0.1:2446/",
              viewport: { width: 800, height: 600 },
            });
            return;
          }
          if (script.includes("window.__e2eTauriPageMark =")) {
            if (mode === "mark-fails") {
              fail("mark write failed");
              return;
            }
            const match = /__e2eTauriPageMark = "([^"]+)"/.exec(script);
            // mark-not-written: the write reports success but does not
            // persist; the read-back probe must catch it.
            pageMark =
              mode === "mark-not-written" ? null : (match?.[1] ?? null);
            reply("marked");
            return;
          }
          if (script.includes("location.reload")) {
            reply("reloading");
            return;
          }
          if (script.includes("window.__e2eTauriPageMark || null")) {
            reply(pageMark);
            return;
          }
          if (script.includes("mark: window.__e2eTauriPageMark")) {
            // mark-ok-never-fresh: the old page keeps answering with
            // the mark the (undispatched) reload was supposed to clear.
            reply({ dev: "object", mark: pageMark });
            return;
          }
          reply("object");
        };
        if (mode === "slow-reader" && script.includes(READER_MARKER)) {
          setTimeout(respond, 1_200);
        } else {
          respond();
        }
      },
    },
  });
  return { port: server.port as number };
}

afterEach(() => {
  server?.stop(true);
  server = null;
});

const info = {
  signal: new AbortController().signal,
  log: () => {},
} as never;

const headingExpr = {
  kind: "query",
  query: {
    kind: "role",
    value: { kind: "string", value: "heading", exact: true },
  },
} as never;

const ctx = (timeoutMs: number) => ({ timeoutMs }) as never;

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return "RESOLVED";
  } catch (err) {
    return (err as EngineError).code ?? "NO_CODE";
  }
}

describe("F1 locate/observe timeout classification", () => {
  test("a slow reader throws OPERATION_TIMEOUT from locate and observe, never []", async () => {
    const fake = startFakeBridge("slow-reader");
    const engine = tauri({ bridgePort: fake.port, readyTimeoutMs: 10_000 });
    await engine.init!(info);
    try {
      const locateCode = await codeOf(engine.locate!(headingExpr, ctx(300)));
      expect(locateCode).toBe("OPERATION_TIMEOUT");
      const observeCode = await codeOf(engine.observe!(ctx(300)));
      expect(observeCode).toBe("OPERATION_TIMEOUT");
    } finally {
      await engine.dispose!({} as never).catch(() => {});
    }
  });

  test("a page error merely containing the word 'timeout' is ENGINE_FAILURE, not [] and not OPERATION_TIMEOUT", async () => {
    const fake = startFakeBridge("timeout-word-error");
    const engine = tauri({ bridgePort: fake.port, readyTimeoutMs: 10_000 });
    await engine.init!(info);
    try {
      const locateCode = await codeOf(engine.locate!(headingExpr, ctx(5_000)));
      expect(locateCode).toBe("ENGINE_FAILURE");
      const observeCode = await codeOf(engine.observe!(ctx(5_000)));
      expect(observeCode).toBe("ENGINE_FAILURE");
    } finally {
      await engine.dispose!({} as never).catch(() => {});
    }
  });

  test("a completed read with no matches returns [] (negative control)", async () => {
    const fake = startFakeBridge("empty-reader");
    const engine = tauri({ bridgePort: fake.port, readyTimeoutMs: 10_000 });
    await engine.init!(info);
    try {
      await expect(engine.locate!(headingExpr, ctx(5_000))).resolves.toEqual(
        [],
      );
    } finally {
      await engine.dispose!({} as never).catch(() => {});
    }
  });

  test("the bridge client distinguishes its own timeout from a page error structurally", async () => {
    const slow = startFakeBridge("slow-reader");
    const slowClient = await TauriBridgeClient.connect(
      "127.0.0.1",
      slow.port,
      2_000,
    );
    const slowErr = await slowClient
      .evalJs("reader __e2eTauriNextId", 200)
      .catch((e: unknown) => e);
    expect(slowErr).toBeInstanceOf(BridgeTimeoutError);
    slowClient.close();
    server?.stop(true);

    const wordy = startFakeBridge("timeout-word-error");
    const wordyClient = await TauriBridgeClient.connect(
      "127.0.0.1",
      wordy.port,
      2_000,
    );
    const pageErr = await wordyClient
      .evalJs("reader __e2eTauriNextId", 2_000)
      .catch((e: unknown) => e);
    expect(pageErr).toBeInstanceOf(BridgeError);
    expect(pageErr).not.toBeInstanceOf(BridgeTimeoutError);
    wordyClient.close();
  });
});

describe("F3 identity guard aftermath", () => {
  test("after a refused init, observe throws INVALID_STATE instead of reading the refused bridge", async () => {
    const fake = startFakeBridge("owner-title");
    const engine = tauri({ bridgePort: fake.port, readyTimeoutMs: 5_000 });
    expect(await codeOf(engine.init!(info))).toBe("INVALID_STATE");
    expect(await codeOf(engine.observe!(ctx(5_000)))).toBe("INVALID_STATE");
    await engine.dispose!({} as never).catch(() => {});
  });
});

describe("F4 reload freshness requires the mark", () => {
  test("a failed mark write makes restart an error, not a fresh page", async () => {
    const fake = startFakeBridge("mark-fails");
    const engine = tauri({ bridgePort: fake.port, readyTimeoutMs: 5_000 });
    await engine.init!(info);
    const err = await engine.session!.restart!({} as never).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EngineError);
    expect((err as EngineError).code).toBe("INVALID_STATE");
    expect((err as Error).message).toContain("reload mark");
    await engine.dispose!({} as never).catch(() => {});
  });

  test("a mark write that does not persist is caught by the read-back", async () => {
    const fake = startFakeBridge("mark-not-written");
    const engine = tauri({ bridgePort: fake.port, readyTimeoutMs: 5_000 });
    await engine.init!(info);
    const err = await engine.session!.restart!({} as never).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(EngineError);
    expect((err as EngineError).code).toBe("INVALID_STATE");
    expect((err as Error).message).toContain("reload mark was not written");
    await engine.dispose!({} as never).catch(() => {});
  });

  test("with the mark written but no reload, restart times out as INVALID_STATE", async () => {
    const fake = startFakeBridge("mark-ok-never-fresh");
    const engine = tauri({ bridgePort: fake.port, readyTimeoutMs: 1_500 });
    await engine.init!(info);
    expect(await codeOf(engine.session!.restart!({} as never))).toBe("INVALID_STATE");
    await engine.dispose!({} as never).catch(() => {});
  });
});
