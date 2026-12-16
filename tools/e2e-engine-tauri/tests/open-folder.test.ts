import { afterEach, describe, expect, test } from "bun:test";
import { EngineError } from "e2e/engine";
import { tauri } from "../src/index.ts";

/**
 * The `openFolder` engine option against a fake bridge: init, restart and
 * reset must each dispatch `window.__DEV__.openFolder(path)` and wait for
 * the root header to mount; a failed open and a never-mounted root must
 * fail init instead of leaving the agent facing an empty tree.
 */

type Mode = "ok" | "open-throws" | "never-mounts";

const WORKSPACE = "/tmp/e2e-explore/workspace-test";
const ROOT_NAME = "workspace-test";

let server: ReturnType<typeof Bun.serve> | null = null;

interface FakeState {
  openFolderCalls: string[];
  result: { opened: boolean; error?: string } | null;
  rootNames: string[];
  pageMark: string | null;
  /** Ordered `clear` (storage wipe) and `open` (openFolder) dispatches. */
  events: string[];
}

function startFakeBridge(mode: Mode): { port: number; state: FakeState } {
  const state: FakeState = {
    openFolderCalls: [],
    result: null,
    rootNames: [],
    pageMark: null,
    events: [],
  };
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
        if (msg.command === "list_windows") {
          reply([
            {
              label: "main",
              title: "Markdraw (e2e)",
              url: "http://127.0.0.1:2446/",
            },
          ]);
          return;
        }
        if (msg.command !== "execute_js") {
          reply(null);
          return;
        }
        // The openFolder dispatch runs first: its script also mentions
        // __DEV__, so it must win over the generic answers below.
        if (script.includes("__DEV__.openFolder")) {
          const match = /openFolder\(("(?:[^"\\]|\\.)*")\)/.exec(script);
          state.events.push("open");
          state.openFolderCalls.push(
            match ? (JSON.parse(match[1]) as string) : "(unparsed)",
          );
          if (mode === "open-throws") {
            state.result = { opened: false, error: "no such folder: boom" };
            state.rootNames = [];
          } else {
            state.result = { opened: true };
            state.rootNames = mode === "never-mounts" ? [] : [ROOT_NAME];
          }
          reply("started");
          return;
        }
        if (script.includes("workspace-root-name")) {
          reply({ result: state.result, rootNames: state.rootNames });
          return;
        }
        if (script.includes("localStorage.clear()")) state.events.push("clear");
        if (script.includes("window.__e2eTauriPageMark =")) {
          const match = /__e2eTauriPageMark = "([^"]+)"/.exec(script);
          state.pageMark = match?.[1] ?? null;
          reply("marked");
          return;
        }
        if (script.includes("location.reload")) {
          // A fresh page: the old page's mark is gone.
          state.pageMark = null;
          state.result = null;
          state.rootNames = [];
          reply("reloading");
          return;
        }
        // The fresh-page probe contains the read-back substring too
        // (`mark: window.__e2eTauriPageMark || null`), so it must be
        // matched first; the bare read-back has no `mark:` prefix.
        if (script.includes("mark: window.__e2eTauriPageMark")) {
          reply({ dev: "object", mark: state.pageMark });
          return;
        }
        if (script.includes("window.__e2eTauriPageMark || null")) {
          reply(state.pageMark);
          return;
        }
        // `typeof window.__DEV__` readiness probe (and anything else).
        reply("object");
      },
    },
  });
  return { port: server.port as number, state };
}

afterEach(() => {
  server?.stop(true);
  server = null;
});

const info = {
  signal: new AbortController().signal,
  log: () => {},
} as never;

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return "RESOLVED";
  } catch (err) {
    return (err as EngineError).code ?? "NO_CODE";
  }
}

describe("openFolder option", () => {
  test("init opens the configured folder once, with the exact path", async () => {
    const fake = startFakeBridge("ok");
    const engine = tauri({
      bridgePort: fake.port,
      readyTimeoutMs: 5_000,
      openFolder: WORKSPACE,
    });
    await engine.init!(info);
    try {
      expect(fake.state.openFolderCalls).toEqual([WORKSPACE]);
    } finally {
      await engine.dispose!({} as never).catch(() => {});
    }
  });

  test("restart and reset reopen the folder after the reload", async () => {
    const fake = startFakeBridge("ok");
    const engine = tauri({
      bridgePort: fake.port,
      readyTimeoutMs: 5_000,
      openFolder: WORKSPACE,
    });
    await engine.init!(info);
    try {
      await engine.session!.restart!({} as never);
      expect(fake.state.openFolderCalls).toEqual([WORKSPACE, WORKSPACE]);
      await engine.session!.reset!({} as never);
      expect(fake.state.openFolderCalls).toEqual([
        WORKSPACE,
        WORKSPACE,
        WORKSPACE,
      ]);
    } finally {
      await engine.dispose!({} as never).catch(() => {});
    }
  });

  test("a failed open fails init with INVALID_STATE naming the page error", async () => {
    const fake = startFakeBridge("open-throws");
    const engine = tauri({
      bridgePort: fake.port,
      readyTimeoutMs: 5_000,
      openFolder: WORKSPACE,
    });
    const err = await engine.init!(info).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EngineError);
    expect((err as EngineError).code).toBe("INVALID_STATE");
    expect((err as Error).message).toContain("did not open");
    expect((err as Error).message).toContain("no such folder: boom");
    // The refused bridge is unreachable after the failed init.
    expect(
      await codeOf(engine.observe!({ timeoutMs: 5_000 } as never)),
    ).toBe("INVALID_STATE");
    await engine.dispose!({} as never).catch(() => {});
  });

  test("an open that reports success but never mounts the root times out as INVALID_STATE", async () => {
    const fake = startFakeBridge("never-mounts");
    const engine = tauri({
      bridgePort: fake.port,
      readyTimeoutMs: 1_200,
      openFolder: WORKSPACE,
    });
    const err = await engine.init!(info).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EngineError);
    expect((err as EngineError).code).toBe("INVALID_STATE");
    expect((err as Error).message).toContain("never mounted");
    expect((err as Error).message).toContain(ROOT_NAME);
    await engine.dispose!({} as never).catch(() => {});
  });

  test("negative control: without the option, init/restart/reset never call openFolder", async () => {
    const fake = startFakeBridge("ok");
    const engine = tauri({ bridgePort: fake.port, readyTimeoutMs: 5_000 });
    await engine.init!(info);
    try {
      await engine.session!.restart!({} as never);
      await engine.session!.reset!({} as never);
      expect(fake.state.openFolderCalls).toEqual([]);
    } finally {
      await engine.dispose!({} as never).catch(() => {});
    }
  });

  test("resetOnStart wipes storage through a reload before the first open", async () => {
    const fake = startFakeBridge("ok");
    const engine = tauri({
      bridgePort: fake.port,
      readyTimeoutMs: 5_000,
      openFolder: WORKSPACE,
      resetOnStart: true,
    });
    await engine.init!(info);
    try {
      expect(fake.state.events).toEqual(["clear", "open"]);
    } finally {
      await engine.dispose!({} as never).catch(() => {});
    }
  });

  test("negative control: without resetOnStart, init opens without wiping storage", async () => {
    const fake = startFakeBridge("ok");
    const engine = tauri({
      bridgePort: fake.port,
      readyTimeoutMs: 5_000,
      openFolder: WORKSPACE,
    });
    await engine.init!(info);
    try {
      expect(fake.state.events).toEqual(["open"]);
    } finally {
      await engine.dispose!({} as never).catch(() => {});
    }
  });
});
