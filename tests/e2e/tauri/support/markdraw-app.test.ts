import { afterEach, describe, expect, test } from "bun:test";
import { delimiter, join } from "node:path";
import { ConfigurationError, EngineError } from "e2e/engine";
import { resolveTauriOptions, tauri } from "e2e-tauri";
import { markdrawApp, openWorkspace, OPENED_FILES, starterFor } from "./markdraw-app.ts";

/**
 * The real engine against a fake bridge. The bridge runs every script it
 * receives in a small fake page, so what is proved is what the scripts do.
 */

const WORKSPACE = "/tmp/e2e-explore/workspace-test";
const ROOT_NAME = "workspace-test";

type Mode = "ok" | "open-throws" | "open-refused" | "never-mounts";

interface FakePage {
  /** What reached the app, in order. */
  readonly events: string[];
  run(script: string): unknown;
}

function fakePage(mode: Mode): FakePage {
  const events: string[] = [];
  let rootNames: string[] = [];
  let window: Record<string, unknown> = {};
  const load = () => {
    rootNames = [];
    window = {
      __DEV__: {
        openFolder: async (path: string) => {
          events.push(`open ${path}`);
          if (mode === "open-throws") throw new Error("no such folder: boom");
          if (mode === "open-refused") return false;
          rootNames = [mode === "never-mounts" ? "another-folder" : ROOT_NAME];
          return true;
        },
      },
    };
  };
  load();
  const document = {
    querySelectorAll: (selector: string) =>
      selector === ".workspace-root-name"
        ? rootNames.map((name) => ({ textContent: ` ${name} ` }))
        : [],
  };
  const location = {
    protocol: "http:",
    host: "127.0.0.1:2446",
    href: "http://127.0.0.1:2446/",
    reload: () => {
      events.push("reload");
      load();
    },
  };
  const history = {
    replaceState: (_state: unknown, _title: string, address: string) => {
      location.href = address;
    },
  };
  const localStorage = { clear: () => events.push("clear") };
  const sessionStorage = { clear: () => {} };
  return {
    events,
    run: (script) =>
      new Function(
        "window",
        "document",
        "location",
        "history",
        "localStorage",
        "sessionStorage",
        "script",
        "return eval(script)",
      )(
        window,
        document,
        location,
        history,
        localStorage,
        sessionStorage,
        script,
      ),
  };
}

let server: ReturnType<typeof Bun.serve> | null = null;

function startFakeBridge(page: FakePage): number {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      if (srv.upgrade(req, { data: {} })) return undefined;
      return new Response("nope", { status: 404 });
    },
    websocket: {
      async message(ws, raw) {
        const { id, command, args } = JSON.parse(String(raw)) as {
          id: string;
          command: string;
          args?: { script?: string };
        };
        const data =
          command === "list_windows"
            ? [{ label: "main", title: "Markdraw (e2e)" }]
            : await page.run(args?.script ?? "");
        ws.send(JSON.stringify({ id, success: true, data }));
      },
    },
  });
  return server.port as number;
}

afterEach(() => {
  server?.stop(true);
  server = null;
});

function setup(
  mode: Mode,
  extra: { readyTimeoutMs?: number; resetOnStart?: boolean } = {},
) {
  const page = fakePage(mode);
  const engine = tauri({
    ...markdrawApp,
    mode: "attach",
    bridgePort: startFakeBridge(page),
    readyTimeoutMs: 5_000,
    afterReady: openWorkspace(WORKSPACE),
    ...extra,
  });
  return { page, engine };
}

const info = {
  signal: new AbortController().signal,
  log: () => {},
} as never;

/** The engine can wipe the storage more than once before one reload. */
const withoutRepeats = (events: string[]) =>
  events.filter((event, i) => event !== "clear" || events[i - 1] !== "clear");

const rejectionOf = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => "RESOLVED",
    (err: unknown) => err,
  );

describe("openWorkspace through the engine", () => {
  test("init, restart and reset each open the exact folder", async () => {
    const { page, engine } = setup("ok");
    await engine.init!(info);
    try {
      expect(page.events).toEqual([`open ${WORKSPACE}`]);
      await engine.session!.restart!({} as never);
      expect(page.events.slice(1)).toEqual(["reload", `open ${WORKSPACE}`]);
      await engine.session!.reset!({} as never);
      expect(withoutRepeats(page.events.slice(3))).toEqual([
        "clear",
        "reload",
        `open ${WORKSPACE}`,
      ]);
    } finally {
      await engine.dispose!({} as never);
    }
  });

  test("resetOnStart wipes the storage before the first open", async () => {
    const { page, engine } = setup("ok", { resetOnStart: true });
    await engine.init!(info);
    try {
      expect(withoutRepeats(page.events)).toEqual(["clear", "reload", `open ${WORKSPACE}`]);
    } finally {
      await engine.dispose!({} as never);
    }
  });

  test("a failed open fails init at once, naming the page's error", async () => {
    const { engine } = setup("open-throws", { readyTimeoutMs: 4_000 });
    const started = Date.now();
    const err = await rejectionOf(engine.init!(info));
    expect(err).toBeInstanceOf(EngineError);
    expect((err as EngineError).code).toBe("INVALID_STATE");
    expect((err as Error).message).toContain("did not open the folder");
    expect((err as Error).message).toContain("no such folder: boom");
    expect(Date.now() - started).toBeLessThan(3_000);
    // The engine keeps no connection after a failed init.
    const read = await rejectionOf(
      Promise.resolve(engine.observe!({ timeoutMs: 1_000 } as never)),
    );
    expect((read as EngineError).code).toBe("INVALID_STATE");
  });

  test("an open the app refuses fails init", async () => {
    const { engine } = setup("open-refused");
    const err = await rejectionOf(engine.init!(info));
    expect((err as EngineError).code).toBe("INVALID_STATE");
    expect((err as Error).message).toContain("openFolder returned false");
  });

  test("a root that never mounts fails init", async () => {
    const { page, engine } = setup("never-mounts", { readyTimeoutMs: 1_200 });
    const err = await rejectionOf(engine.init!(info));
    expect(err).toBeInstanceOf(EngineError);
    expect((err as EngineError).code).toBe("INVALID_STATE");
    expect((err as Error).message).toContain("did not finish within 1200ms");
    expect(page.events).toEqual([`open ${WORKSPACE}`]);
  });
});

describe("openWorkspace", () => {
  test("stops polling on abort and names the last state it saw", async () => {
    const page = fakePage("never-mounts");
    const controller = new AbortController();
    let calls = 0;
    const outcome = rejectionOf(
      openWorkspace(WORKSPACE)({
        evalJs: async (script) => {
          calls++;
          return page.run(script);
        },
        invoke: async () => null,
        signal: controller.signal,
      }),
    );
    // The open and at least two reads: it was really polling.
    while (calls < 3) await Bun.sleep(10);
    controller.abort(new Error("time is up"));
    const callsAtAbort = calls;
    await Bun.sleep(800);
    expect(calls).toBe(callsAtAbort);
    const { message } = (await outcome) as Error;
    expect(message).toContain(ROOT_NAME);
    expect(message).toContain("another-folder");
  });

  const openWith = (path: string, evalJs: (script: string) => unknown) =>
    openWorkspace(path)({
      evalJs: async (script) => evalJs(script),
      invoke: async () => null,
      signal: AbortSignal.timeout(3_000),
    });

  test("tries again when a read of the page fails", async () => {
    const page = fakePage("ok");
    let calls = 0;
    await openWith(WORKSPACE, (script) => {
      // The first call opens the folder; the second is the first read.
      if (++calls === 2) throw new Error("the page did not answer");
      return page.run(script);
    });
    expect(calls).toBe(3);
    expect(page.events).toEqual([`open ${WORKSPACE}`]);
  });

  test("finds the root of a path that ends with a slash", async () => {
    const page = fakePage("ok");
    await openWith(`${WORKSPACE}/`, page.run);
    expect(page.events).toEqual([`open ${WORKSPACE}/`]);
  });

  test.each(["relative/ws", "", "   ", "/tmp/\0ws", 42, undefined])(
    "refuses %p when the hook is created",
    (path) => {
      expect(() => openWorkspace(path as string)).toThrow(ConfigurationError);
      expect(() => openWorkspace(path as string)).toThrow(/absolute path/);
    },
  );

  test.each(["/tmp/ws", "C:\\tmp\\ws", "\\\\server\\share\\ws"])(
    "accepts the absolute path %p",
    (path) => {
      expect(openWorkspace(path)).toBeFunction();
    },
  );
});

describe("markdrawApp", () => {
  const isReady = (href: string, window: object): unknown =>
    new Function(
      "location",
      "window",
      `return (${resolveTauriOptions(markdrawApp).ready})`,
    )({ href }, window);

  test("is ready only on a loaded page that exposes __DEV__", () => {
    const loaded = "http://127.0.0.1:2446/";
    expect(isReady(loaded, { __DEV__: {} })).toBe(true);
    expect(isReady("about:blank", { __DEV__: {} })).toBe(false);
    expect(isReady(loaded, {})).toBe(false);
    expect(isReady(loaded, { __DEV__: null })).toBe(false);
  });

  test("on Linux and macOS run-e2e.sh starts the app, on Windows the launcher without a shell", () => {
    const script = { command: "bash", args: ["scripts/run-e2e.sh"] };
    expect(starterFor("linux")).toEqual(script);
    expect(starterFor("darwin")).toEqual(script);
    expect(starterFor("win32")).toEqual({
      command: "bun",
      args: ["scripts/run-e2e-windows.ts"],
    });
  });

  test.skipIf(process.platform === "win32")("the launch options", () => {
    expect(markdrawApp.launch).toEqual({
      command: "bash",
      args: ["scripts/run-e2e.sh"],
      env: {
        E2E_HOLD: "1",
        MARKDRAW_KEYRING_STORE: "memory",
        // The opener that starts no program of the person comes before the real one.
        MARKDRAW_E2E_OPENED: OPENED_FILES,
        PATH: `${join(import.meta.dir, "programs")}${delimiter}${process.env.PATH}`,
      },
      readyMarker: "E2E_HOLD=1:",
      ports: [2446],
    });
  });

  test("is accepted in spawn and in attach mode", () => {
    for (const mode of ["spawn", "attach"] as const) {
      expect(resolveTauriOptions({ ...markdrawApp, mode }).mode).toBe(mode);
    }
  });

  // The port is read when the module loads, so each case is a new process.
  test.each([
    [undefined, 2446],
    ["", 2446],
    ["abc", 2446],
    ["-1", 2446],
    ["2500", 2500],
  ])("MARKDRAW_VITE_PORT=%p checks Vite port %p", (value, expected) => {
    const module = join(import.meta.dir, "markdraw-app.ts");
    const { stdout, stderr } = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `const { markdrawApp } = await import(${JSON.stringify(module)}); console.log(JSON.stringify(markdrawApp.launch.ports));`,
      ],
      { env: value === undefined ? {} : { MARKDRAW_VITE_PORT: value } },
    );
    expect(stderr.toString()).toBe("");
    expect(JSON.parse(stdout.toString())).toEqual([expected]);
  });
});
