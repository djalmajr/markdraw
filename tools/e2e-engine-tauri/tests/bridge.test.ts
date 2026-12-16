import { afterEach, describe, expect, test } from "bun:test";
import { TauriBridgeClient } from "../src/bridge.ts";

/**
 * Fake tauri-plugin-mcp-bridge on an ephemeral port (Bun.serve websocket):
 * answers list_windows/execute_js/invoke_tauri like the real plugin and can
 * be told to fail a command. Exercises the client's request/response
 * correlation and error mapping without the app.
 */

type Mode = "ok" | "fail-execute" | "fail-send";

interface ServerHandle {
  stop: () => void;
  port: number;
  seen: string[];
}

let server: ReturnType<typeof Bun.serve> | null = null;
let sockets: Array<{ send: (d: string) => void }> = [];

function startFakeBridge(mode: Mode): ServerHandle {
  const seen: string[] = [];
  server = Bun.serve<{ mode: Mode }>({
    port: 0,
    fetch(req, srv) {
      if (srv.upgrade(req, { data: { mode } })) return undefined;
      return new Response("nope", { status: 404 });
    },
    websocket: {
      open(ws) {
        sockets.push(ws as never);
      },
      message(ws, raw) {
        const msg = JSON.parse(String(raw)) as {
          id: string;
          command: string;
          args?: { script?: string };
        };
        seen.push(msg.command);
        const m = (ws.data as { mode: Mode }).mode;
        if (m === "fail-send") {
          ws.send(
            JSON.stringify({
              id: msg.id,
              success: false,
              error: "boom from bridge",
            }),
          );
          return;
        }
        if (msg.command === "list_windows") {
          ws.send(
            JSON.stringify({
              id: msg.id,
              success: true,
              data: [
                { label: "main", title: "Markdraw (e2e)", url: "http://127.0.0.1:2446/", focused: true, visible: true, isMain: true },
              ],
            }),
          );
          return;
        }
        if (msg.command === "execute_js") {
          if (m === "fail-execute") {
            ws.send(
              JSON.stringify({
                id: msg.id,
                success: true,
                data: { __mcp_error__: "window.__DEV__ is not defined" },
              }),
            );
            return;
          }
          ws.send(
            JSON.stringify({ id: msg.id, success: true, data: "object" }),
          );
          return;
        }
        if (msg.command === "invoke_tauri") {
          ws.send(
            JSON.stringify({ id: msg.id, success: true, data: { ok: true } }),
          );
          return;
        }
        ws.send(
          JSON.stringify({ id: msg.id, success: false, error: "unknown command" }),
        );
      },
    },
  });
  return {
    stop: () => {
      server?.stop(true);
      server = null;
      sockets = [];
    },
    port: server.port as number,
    seen,
  };
}

afterEach(() => {
  server?.stop(true);
  server = null;
  sockets = [];
});

describe("TauriBridgeClient against a fake bridge (ephemeral port)", () => {
  test("handshake (list_windows) then evalJs round-trip", async () => {
    const fake = startFakeBridge("ok");
    const client = await TauriBridgeClient.connect("127.0.0.1", fake.port, 2_000);
    expect(client.lastWindows[0]?.title).toBe("Markdraw (e2e)");
    await expect(client.evalJs("typeof window.__DEV__")).resolves.toBe("object");
    await expect(client.emit("open-folder", "/x")).resolves.toEqual({ ok: true });
    expect(fake.seen).toContain("list_windows");
    expect(fake.seen).toContain("execute_js");
    expect(fake.seen).toContain("invoke_tauri");
    client.close();
  });

  test("a failed bridge response rejects with the bridge error text", async () => {
    const fake = startFakeBridge("fail-send");
    // list_windows fails -> connect itself rejects (handshake proof).
    await expect(
      TauriBridgeClient.connect("127.0.0.1", fake.port, 2_000),
    ).rejects.toThrow(/boom from bridge|handshake/);
  });

  test("the __mcp_error__ sentinel from execute_js is mapped to a throw", async () => {
    const fake = startFakeBridge("fail-execute");
    const client = await TauriBridgeClient.connect("127.0.0.1", fake.port, 2_000);
    await expect(client.evalJs("window.__DEV__")).rejects.toThrow(
      /execute_js failed: window\.__DEV__ is not defined/,
    );
    client.close();
  });

  test("connecting where nothing listens fails promptly, not a hang", async () => {
    const fake = startFakeBridge("ok");
    const deadPort = fake.port;
    fake.stop();
    const start = Date.now();
    await expect(
      TauriBridgeClient.connect("127.0.0.1", deadPort, 600),
    ).rejects.toThrow(/cannot connect|WebSocket error|timeout/);
    expect(Date.now() - start).toBeLessThan(5_000);
  });
});
