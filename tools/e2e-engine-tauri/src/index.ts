import {
  ConfigurationError,
  defineEngine,
  EngineError,
  resolveExpression,
} from "e2e/engine";
import type {
  EngineFixtureContext,
  EngineHandle,
  EngineSnapshot,
  LocatorAction,
  NodeRef,
  OperationContext,
  SemanticNode,
} from "e2e/engine";
import {
  BridgeError,
  BridgeTimeoutError,
  TauriBridgeClient,
} from "./bridge.ts";
import {
  assertE2eWindow,
  resolveTauriOptions,
  type TauriEngineOptions,
} from "./options.ts";
import { SpawnError, SpawnLifecycle } from "./lifecycle.ts";
import { join } from "node:path";
import {
  parsePressKey,
  performScript,
  throwIfActionError,
  type PerformPayload,
} from "./perform.ts";
import {
  ENTRY_PENDING_SOURCE,
  ENTRY_SETTLE_SOURCE,
  parseReaderPayload,
  readerScript,
  stripEmptyForObservation,
} from "./reader.ts";

/** Storage wipe run before the reload of `session.reset` and `resetOnStart`. */
const CLEAR_STORAGE_SCRIPT =
  "try { localStorage.clear(); } catch (e) {} try { sessionStorage.clear(); } catch (e) {}";

export type { TauriEngineOptions } from "./options.ts";
export {
  EXPECTED_WINDOW_TITLE,
  OWNER_BRIDGE_PORT,
  resolveTauriOptions,
} from "./options.ts";

/** The fixture this engine contributes: non-UI steps over the bridge. */
export interface TauriFixture {
  evalJs(script: string): Promise<unknown>;
  invoke(
    command: string,
    args?: Record<string, unknown>,
  ): Promise<unknown>;
  emit(event: string, payload?: unknown): Promise<unknown>;
}

/** Test fixtures a `tauri` target carries beside `screen`/`app`. */
export interface TauriFixtures {
  readonly tauri: TauriFixture;
}

const sleep = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));

const ROOT_REF: NodeRef = { id: "root", revision: "" };

export function tauri(
  options: TauriEngineOptions = {},
): EngineHandle<TauriFixtures, "tauri"> {
  const resolved = resolveTauriOptions(options);
  let client: TauriBridgeClient | null = null;
  let lifecycle: SpawnLifecycle | null = null;

  const requireClient = (): TauriBridgeClient => {
    if (client === null || client.closed) {
      throw new EngineError(
        "INVALID_STATE",
        "tauri engine is not initialized (no bridge connection); init must run first",
        { retryable: false },
      );
    }
    return client;
  };

  const evalBounded = async (
    script: string,
    context?: OperationContext,
    timeoutCode:
      | "ENGINE_FAILURE"
      | "ACTION_MAY_HAVE_COMMITTED"
      | "OPERATION_TIMEOUT" = "ENGINE_FAILURE",
  ): Promise<unknown> => {
    const budget = context?.timeoutMs;
    const timeoutMs =
      budget !== undefined && budget > 0
        ? Math.min(budget, 4_500)
        : 4_500;
    try {
      return await requireClient().evalJs(script, timeoutMs);
    } catch (err) {
      if (err instanceof EngineError) throw err;
      const message = (err as Error).message;
      // Structured signal only: BridgeTimeoutError is raised solely by
      // this client's own timer. A page/bridge error that merely says
      // "timeout" is an ENGINE_FAILURE, never a timeout.
      if (err instanceof BridgeTimeoutError) {
        if (timeoutCode === "OPERATION_TIMEOUT") {
          throw new EngineError(
            "OPERATION_TIMEOUT",
            `tauri bridge read timed out after ${timeoutMs}ms: ${message}`,
            { retryable: false, cause: err },
          );
        }
        if (timeoutCode === "ACTION_MAY_HAVE_COMMITTED") {
          throw new EngineError(
            "ACTION_MAY_HAVE_COMMITTED",
            `tauri bridge execute_js timed out; the action may already have reached the app: ${message}`,
            { retryable: false, cause: err },
          );
        }
      }
      throw new EngineError(
        "ENGINE_FAILURE",
        `tauri bridge execute_js failed: ${message}`,
        { retryable: false, cause: err },
      );
    }
  };

  /**
   * After a reload, `typeof window.__DEV__` alone is not proof of a fresh
   * page: the old page still answers until navigation commits, and work
   * issued then is lost with it. The caller marks the old window first;
   * a fresh page has no mark. Poll until __DEV__ is back AND the mark
   * is gone.
   */
  const waitForFreshPage = async (token: string): Promise<void> => {
    const timeoutMs = Math.min(resolved.readyTimeoutMs, 30_000);
    const deadline = Date.now() + timeoutMs;
    let lastError = "";
    while (Date.now() < deadline) {
      await sleep(200);
      try {
        const probe = (await requireClient().evalJs(
          `({ dev: typeof window.__DEV__, mark: window.__e2eTauriPageMark || null })`,
          2_000,
        )) as { dev?: unknown; mark?: unknown } | null;
        if (probe?.dev === "object" && probe.mark !== token) return;
        lastError = `dev=${String(probe?.dev)} mark=${String(probe?.mark)}`;
      } catch (err) {
        lastError = (err as Error).message;
      }
    }
    throw new EngineError(
      "INVALID_STATE",
      `tauri engine: fresh page after reload never became ready within ${timeoutMs}ms (${lastError || "no response"})`,
      { retryable: false },
    );
  };

  const reloadAndWait = async (prepareScript: string): Promise<void> => {
    const token = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    // Freshness is only decidable when the mark was actually written:
    // a missing mark on old-page probe answers (mark: null) must never
    // count as a fresh page. A failed mark write is an error. The
    // plugin's execute_js does not reliably return the script's
    // completion value, so confirm by reading the mark back.
    try {
      await requireClient().evalJs(
        `${prepareScript} window.__e2eTauriPageMark = ${JSON.stringify(token)}; 'marked'`,
        2_000,
      );
    } catch (err) {
      throw new EngineError(
        "INVALID_STATE",
        `tauri engine: reload mark write failed, refusing to treat the current page as fresh after reload: ${(err as Error).message}`,
        { retryable: false, cause: err },
      );
    }
    let readBack: unknown;
    try {
      readBack = await requireClient().evalJs(
        "window.__e2eTauriPageMark || null",
        2_000,
      );
    } catch (err) {
      throw new EngineError(
        "INVALID_STATE",
        `tauri engine: reload mark read-back failed, refusing to treat the current page as fresh after reload: ${(err as Error).message}`,
        { retryable: false, cause: err },
      );
    }
    if (readBack !== token) {
      throw new EngineError(
        "INVALID_STATE",
        `tauri engine: reload mark was not written (read back ${JSON.stringify(readBack)}), refusing to treat the current page as fresh after reload`,
        { retryable: false },
      );
    }
    try {
      await evalBounded("location.reload(); 'reloading'");
    } catch {
      // A reload dispatch can interrupt its own script_result
      // round-trip; that is only accepted together with the written
      // mark above — the fresh-page poll then requires mark !== token
      // (old page answers mark === token), and times out as an error
      // if the reload never happened.
    }
    await waitForFreshPage(token);
  };

  const waitForDev = async (
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    let lastError = "";
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        throw new EngineError("CANCELLED", "tauri engine wait aborted", {
          retryable: false,
        });
      }
      try {
        const t = await requireClient().evalJs(
          "typeof window.__DEV__",
          2_000,
        );
        if (t === "object") return;
        lastError = `typeof window.__DEV__ is ${JSON.stringify(t)}`;
      } catch (err) {
        lastError = (err as Error).message;
      }
      await sleep(250);
    }
    throw new EngineError(
      "INVALID_STATE",
      `tauri engine: window.__DEV__ never appeared within ${timeoutMs}ms (${lastError || "no response"})`,
      { retryable: false },
    );
  };

  /**
   * `openFolder` option: call `window.__DEV__.openFolder(path)` and wait
   * until the async open reports success and the folder's root header is
   * mounted in the file tree (`.workspace-root-name` shows the folder
   * basename, mirroring `getPathName` in the app's folder store). The
   * promise result is parked on a window slot and read back, because the
   * plugin's `execute_js` does not reliably return a script's completion
   * value (see the reload-mark pattern above). No-op without the option.
   */
  const openConfiguredFolder = async (): Promise<void> => {
    const path = resolved.openFolder;
    if (path === undefined) return;
    const expectedName =
      path
        .replace(/\\/g, "/")
        .replace(/\/+$/, "")
        .split("/")
        .filter(Boolean)
        .pop() || "Root";
    try {
      await requireClient().evalJs(
        `window.__e2eTauriOpenFolderResult = null; (async () => { try { const dev = window.__DEV__; if (!dev || typeof dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); const opened = await dev.openFolder(${JSON.stringify(path)}); window.__e2eTauriOpenFolderResult = { opened: opened === true }; } catch (err) { window.__e2eTauriOpenFolderResult = { opened: false, error: String((err && err.message) || err) }; } })(); 'started'`,
        2_000,
      );
    } catch (err) {
      throw new EngineError(
        "INVALID_STATE",
        `tauri engine: openFolder(${JSON.stringify(path)}) dispatch failed: ${(err as Error).message}`,
        { retryable: false, cause: err },
      );
    }
    const timeoutMs = resolved.readyTimeoutMs;
    const deadline = Date.now() + timeoutMs;
    let lastState = "no response yet";
    while (Date.now() < deadline) {
      try {
        const probe = (await requireClient().evalJs(
          `({ result: window.__e2eTauriOpenFolderResult || null, rootNames: Array.from(document.querySelectorAll('.workspace-root-name')).map((el) => (el.textContent || '').trim()) })`,
          2_000,
        )) as {
          result?: { opened?: boolean; error?: string } | null;
          rootNames?: string[];
        } | null;
        const result = probe?.result ?? null;
        const rootNames = probe?.rootNames ?? [];
        lastState = `result=${JSON.stringify(result)} rootNames=${JSON.stringify(rootNames)}`;
        if (result?.opened === false) {
          throw new EngineError(
            "INVALID_STATE",
            `tauri engine: openFolder(${JSON.stringify(path)}) did not open the folder: ${result.error ?? "__DEV__.openFolder returned false"}`,
            { retryable: false },
          );
        }
        if (result?.opened === true && rootNames.includes(expectedName)) {
          return;
        }
      } catch (err) {
        if (err instanceof EngineError) throw err;
        lastState = (err as Error).message;
      }
      await sleep(250);
    }
    throw new EngineError(
      "INVALID_STATE",
      `tauri engine: openFolder(${JSON.stringify(path)}) root ${JSON.stringify(expectedName)} never mounted within ${timeoutMs}ms (${lastState})`,
      { retryable: false },
    );
  };

  interface SnapshotInternal {
    root: SemanticNode;
    children: SemanticNode[];
    carry: { truncated: boolean; viewport: { width: number; height: number }; location: string };
  }

  /**
   * Settle entry transitions before an observation reads the page
   * (engi fix1): ui-sdk menus mount at opacity 0 with
   * `data-starting-style`, removed on the next animation frame
   * before opacity transitions to 1, so a read taken in that window
   * would see an open dropdown as empty. Probe first (one extra
   * round-trip when nothing is entering); when entry is pending,
   * dispatch the bounded in-page settle (300ms) and poll its parked
   * slot for at most a further few hundred ms. Best-effort by
   * design: any settle failure falls through to the reader, whose
   * own entry check keeps entering elements visible, and a reader
   * timeout still classifies the read as before.
   */
  const settleEntryTransitions = async (
    context?: OperationContext,
  ): Promise<void> => {
    let pending: unknown;
    try {
      pending = await evalBounded(ENTRY_PENDING_SOURCE, context, "OPERATION_TIMEOUT");
    } catch {
      return;
    }
    if (typeof pending !== "number" || pending <= 0) return;
    try {
      await evalBounded(ENTRY_SETTLE_SOURCE, context, "OPERATION_TIMEOUT");
    } catch {
      return;
    }
    const deadline = Date.now() + 450;
    while (Date.now() < deadline) {
      await sleep(20);
      let slot: unknown;
      try {
        slot = await evalBounded(
          "globalThis.__e2eTauriEntrySettle || null",
          context,
          "OPERATION_TIMEOUT",
        );
      } catch {
        return;
      }
      if (
        slot === null ||
        typeof slot !== "object" ||
        (slot as { done?: unknown }).done === true
      ) {
        return;
      }
    }
  };

  const readSnapshot = async (
    context?: OperationContext,
  ): Promise<SnapshotInternal> => {
    await settleEntryTransitions(context);
    const data = await evalBounded(
      readerScript(resolved.nodeCap),
      context,
      "OPERATION_TIMEOUT",
    );
    const payload = parseReaderPayload(data);
    const root: SemanticNode = {
      ref: { id: "root", revision: "" },
      role: "window",
      children: payload.nodes,
    };
    return {
      root,
      children: payload.nodes,
      carry: {
        truncated: payload.truncated,
        viewport: payload.viewport,
        location: payload.title || payload.url,
      },
    };
  };

  const runPerform = async (
    payload: PerformPayload,
    ref: NodeRef,
    context?: OperationContext,
  ): Promise<void> => {
    const result = await evalBounded(
      performScript(payload),
      context,
      "ACTION_MAY_HAVE_COMMITTED",
    );
    throwIfActionError(result, ref);
  };

  const toSnapshot = (internal: SnapshotInternal): EngineSnapshot => ({
    ...(internal.carry.location
      ? { location: internal.carry.location }
      : {}),
    root: {
      ref: internal.root.ref,
      role: "window",
      children: internal.root.children
        ? stripEmptyForObservation(internal.root.children)
        : [],
    },
    viewport: internal.carry.viewport,
    ...(internal.carry.truncated ? { truncated: true } : {}),
  });

  return defineEngine<TauriFixtures, "tauri">({
    name: "tauri",
    version: "0.1.0",
    spiVersion: 1,
    platform: "tauri",
    workers: 1,
    validateApp(_app, info) {
      // No app URL/command is consumed in either mode: spawn mode
      // starts scripts/run-e2e.sh itself (prepare), attach mode
      // expects an instance someone else started.
      void info;
    },
    async init(info) {
      client?.close();
      client = null;
      const deadline = Date.now() + resolved.readyTimeoutMs;
      let lastError = "";
      let connected: TauriBridgeClient | null = null;
      while (Date.now() < deadline) {
        if (info.signal.aborted) {
          throw new EngineError(
            "CANCELLED",
            "tauri engine init aborted before connecting to the bridge",
            { retryable: false },
          );
        }
        try {
          connected = await TauriBridgeClient.connect(
            resolved.bridgeHost,
            resolved.bridgePort,
            Math.min(2_000, Math.max(250, deadline - Date.now())),
          );
          break;
        } catch (err) {
          lastError = (err as Error).message;
          await sleep(250);
        }
      }
      if (connected === null) {
        throw new EngineError(
          "INVALID_STATE",
          `tauri engine: cannot connect to the bridge at ${resolved.bridgeHost}:${resolved.bridgePort} within ${resolved.readyTimeoutMs}ms (${lastError}); is the isolated e2e instance running? ${
            resolved.mode === "spawn"
              ? `Spawn mode starts it in prepare (log: ${lifecycle?.logPath ?? "not started"}); a prepare failure is reported before any test runs.`
              : "Start it with: E2E_HOLD=1 bash scripts/run-e2e.sh"
          }`,
          { retryable: false },
        );
      }
      // Identity guard first: the bridge is assigned to `client` only
      // after the handshake title proves it is the e2e instance. On
      // any guard failure it is closed and never reachable.
      try {
        const windows = await connected.listWindows();
        assertE2eWindow(windows, resolved.windowLabel);
      } catch (err) {
        connected.close();
        throw err;
      }
      client = connected;
      try {
        await waitForDev(resolved.readyTimeoutMs, info.signal);
        if (resolved.resetOnStart) await reloadAndWait(CLEAR_STORAGE_SCRIPT);
        await openConfiguredFolder();
      } catch (err) {
        client = null;
        connected.close();
        throw err;
      }
      info.log(
        `tauri bridge connected at ${resolved.bridgeHost}:${resolved.bridgePort} (window "${resolved.windowLabel}")${resolved.openFolder !== undefined ? `, workspace opened: ${resolved.openFolder}` : ""}`,
      );
    },
    async dispose() {
      client?.close();
      client = null;
    },
    async prepare(info) {
      // Attach mode (B1): no process lifecycle here or in finish. The
      // instance is owned by scripts/run-e2e.sh; never signal anything.
      if (resolved.mode === "attach") return;
      if (info.slots === 0) return;
      const vitePort = Number(info.env.MARKDRAW_VITE_PORT);
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const env: Record<string, string> = {};
      for (const [key, value] of Object.entries(info.env)) {
        if (typeof value === "string") env[key] = value;
      }
      lifecycle = new SpawnLifecycle({
        command: "bash",
        args: ["scripts/run-e2e.sh"],
        cwd: info.projectRoot,
        env: { ...env, E2E_HOLD: "1" },
        logFile: join(
          info.projectRoot,
          ".tmp",
          "e2e-tauri",
          stamp,
          "run-e2e.log",
        ),
        startTimeoutMs: resolved.startTimeoutMs,
        ports: [
          { host: resolved.bridgeHost, port: resolved.bridgePort },
          {
            host: "127.0.0.1",
            port:
              Number.isInteger(vitePort) && vitePort > 0 ? vitePort : 2446,
          },
        ],
      });
      try {
        const started = await lifecycle.start();
        info.log(
          `tauri spawn mode: isolated instance up (pid ${started.pid}, log ${started.logPath})`,
        );
      } catch (err) {
        const message =
          err instanceof SpawnError
            ? err.message
            : (err as Error).message;
        throw new EngineError("INVALID_STATE", message, {
          retryable: false,
          cause: err instanceof Error ? err : undefined,
        });
      }
    },
    async finish() {
      if (resolved.mode === "attach" || lifecycle === null) return;
      await lifecycle.finish();
    },
    async observe(context) {
      const internal = await readSnapshot(context);
      return toSnapshot(internal);
    },
    async locate(expression, context) {
      // No timeout swallowing: a read that times out throws
      // OPERATION_TIMEOUT from readSnapshot (see evalBounded). `[]`
      // means only a completed read with no matches, so hidden/absent
      // assertions can never pass on a slow or hung app.
      const internal = await readSnapshot(context);
      return resolveExpression(expression, [internal.root]);
    },
    actions: [
      "tap",
      "doubleTap",
      "secondaryTap",
      "fill",
      "clear",
      "press",
      "focus",
      "hover",
      "scrollIntoView",
      "swipe",
    ],
    async perform(ref, action: LocatorAction, context) {
      if (action.kind === "fill" && action.sensitive) {
        throw new EngineError(
          "UNSUPPORTED_CAPABILITY",
          "tauri engine: sensitive (secret) fill is not supported",
          { retryable: false },
        );
      }
      const payload: PerformPayload =
        action.kind === "press"
          ? { refId: ref.id, action, parsedKey: parsePressKey(action.key) }
          : { refId: ref.id, action };
      await runPerform(payload, ref, context);
    },
    keyboard: {
      async type(text, keyboardOptions, context) {
        const payload: PerformPayload = {
          refId: "root",
          action: {
            kind: "keyboard-type",
            text,
            replace: keyboardOptions.replace,
          } as never,
        };
        const result = await evalBounded(performScript(payload), context, "ACTION_MAY_HAVE_COMMITTED");
        throwIfActionError(result, ROOT_REF);
      },
      async press(key, context) {
        const parsed = parsePressKey(key);
        const payload: PerformPayload = {
          refId: "root",
          action: { kind: "keyboard-press" } as never,
          parsedKey: parsed,
        };
        const result = await evalBounded(performScript(payload), context, "ACTION_MAY_HAVE_COMMITTED");
        throwIfActionError(result, ROOT_REF);
      },
    },
    session: {
      async restart() {
        await reloadAndWait("");
        await openConfiguredFolder();
      },
      async reset() {
        await reloadAndWait(CLEAR_STORAGE_SCRIPT);
        await openConfiguredFolder();
      },
    },
    fixtures: {
      tauri: (context: EngineFixtureContext) =>
        context.fixture(
          "tauri",
          {
            evalJs: async (script: string) => {
              try {
                return await requireClient().evalJs(script);
              } catch (err) {
                if (err instanceof BridgeError) throw err;
                throw err;
              }
            },
            invoke: async (
              command: string,
              args: Record<string, unknown> = {},
            ) => requireClient().invoke(command, args),
            emit: async (event: string, payload: unknown = null) =>
              requireClient().emit(event, payload),
          } satisfies TauriFixture,
          {
            evalJs: { kind: "resource" },
            invoke: { kind: "resource" },
            emit: { kind: "resource" },
          },
        ),
    },
  });
}

export default tauri;
export { ConfigurationError };
