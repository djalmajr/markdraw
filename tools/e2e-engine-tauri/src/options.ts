import { ConfigurationError, EngineError, rejectUnknownKeys } from "e2e/engine";

/** Port the owner's hand-run dev app binds (its bridge default in lib.rs). */
export const OWNER_BRIDGE_PORT = 9223;
/** Window title of the isolated e2e instance (`tauri.e2e.conf.json`). */
export const EXPECTED_WINDOW_TITLE = "Markdraw (e2e)";

export type TauriEngineMode = "spawn" | "attach";

export interface TauriEngineOptions {
  readonly bridgeHost?: string;
  readonly bridgePort?: number;
  readonly windowLabel?: string;
  readonly readyTimeoutMs?: number;
  readonly nodeCap?: number;
  /** `spawn` (default): the engine starts/stops the isolated instance via `scripts/run-e2e.sh`. `attach`: never touches processes (B1). */
  readonly mode?: TauriEngineMode;
  /** Spawn-mode readiness bound (first Rust build is slow). Default 600000. */
  readonly startTimeoutMs?: number;
  /**
   * Absolute path of a folder to open as workspace automatically: after
   * `init` readiness and after every `session.restart`/`session.reset`,
   * the engine calls `window.__DEV__.openFolder(path)` and waits for the
   * root to mount in the file tree. For throwaway copies only — nothing
   * stops the agent from writing inside the opened folder.
   */
  readonly openFolder?: string;
  /**
   * Clear the page's storage (the `session.reset` path) once at `init`,
   * before `openFolder`. The isolated instance keeps its app data between
   * runs, so without this a run starts with the previous run's workspace
   * roots, tabs and chat context. Default false (tests call
   * `app.clearState()` themselves).
   */
  readonly resetOnStart?: boolean;
}

export interface ResolvedTauriOptions {
  readonly bridgeHost: string;
  readonly bridgePort: number;
  readonly windowLabel: string;
  readonly readyTimeoutMs: number;
  readonly nodeCap: number;
  readonly mode: TauriEngineMode;
  readonly startTimeoutMs: number;
  readonly openFolder?: string;
  readonly resetOnStart: boolean;
}

const OPTION_KEYS = [
  "bridgeHost",
  "bridgePort",
  "windowLabel",
  "readyTimeoutMs",
  "nodeCap",
  "mode",
  "startTimeoutMs",
  "openFolder",
  "resetOnStart",
] as const;

export function resolveTauriOptions(
  options: TauriEngineOptions = {},
): ResolvedTauriOptions {
  rejectUnknownKeys("tauri()", options, OPTION_KEYS);
  const bridgePort = options.bridgePort ?? 9323;
  if (
    !Number.isInteger(bridgePort) ||
    bridgePort < 1 ||
    bridgePort > 65535
  ) {
    throw new ConfigurationError(
      "INVALID_CONFIG",
      `tauri({ bridgePort }) must be an integer in 1..65535, got ${String(options.bridgePort)}`,
    );
  }
  if (bridgePort === OWNER_BRIDGE_PORT) {
    throw new ConfigurationError(
      "INVALID_CONFIG",
      `tauri({ bridgePort: ${OWNER_BRIDGE_PORT} }) is refused: that is the owner's hand-run Markdraw app bridge; this engine only attaches to the isolated e2e instance (default 9323, see scripts/run-e2e.sh)`,
    );
  }
  const bridgeHost = options.bridgeHost ?? "127.0.0.1";
  if (bridgeHost.trim() === "") {
    throw new ConfigurationError(
      "INVALID_CONFIG",
      "tauri({ bridgeHost }) must be a non-empty host",
    );
  }
  const windowLabel = options.windowLabel ?? "main";
  if (windowLabel.trim() === "") {
    throw new ConfigurationError(
      "INVALID_CONFIG",
      "tauri({ windowLabel }) must be a non-empty label",
    );
  }
  const readyTimeoutMs = options.readyTimeoutMs ?? 30_000;
  if (!Number.isFinite(readyTimeoutMs) || readyTimeoutMs <= 0) {
    throw new ConfigurationError(
      "INVALID_CONFIG",
      `tauri({ readyTimeoutMs }) must be positive, got ${String(options.readyTimeoutMs)}`,
    );
  }
  const nodeCap = options.nodeCap ?? 800;
  if (!Number.isInteger(nodeCap) || nodeCap <= 0) {
    throw new ConfigurationError(
      "INVALID_CONFIG",
      `tauri({ nodeCap }) must be a positive integer, got ${String(options.nodeCap)}`,
    );
  }
  const mode = options.mode ?? "spawn";
  if (mode !== "spawn" && mode !== "attach") {
    throw new ConfigurationError(
      "INVALID_CONFIG",
      `tauri({ mode }) must be "spawn" or "attach", got ${JSON.stringify(options.mode)}`,
    );
  }
  const startTimeoutMs = options.startTimeoutMs ?? 600_000;
  if (!Number.isFinite(startTimeoutMs) || startTimeoutMs <= 0) {
    throw new ConfigurationError(
      "INVALID_CONFIG",
      `tauri({ startTimeoutMs }) must be positive, got ${String(options.startTimeoutMs)}`,
    );
  }
  let openFolder: string | undefined;
  if (options.openFolder !== undefined) {
    const trimmed =
      typeof options.openFolder === "string" ? options.openFolder.trim() : "";
    const isAbsolute =
      trimmed.startsWith("/") ||
      /^[A-Za-z]:[\\/]/.test(trimmed) ||
      trimmed.startsWith("\\\\");
    if (trimmed === "" || trimmed.includes("\0") || !isAbsolute) {
      throw new ConfigurationError(
        "INVALID_CONFIG",
        `tauri({ openFolder }) must be a non-empty absolute path, got ${JSON.stringify(options.openFolder)}`,
      );
    }
    openFolder = trimmed;
  }
  if (
    options.resetOnStart !== undefined &&
    typeof options.resetOnStart !== "boolean"
  ) {
    throw new ConfigurationError(
      "INVALID_CONFIG",
      `tauri({ resetOnStart }) must be a boolean, got ${JSON.stringify(options.resetOnStart)}`,
    );
  }
  const resetOnStart = options.resetOnStart ?? false;
  return {
    bridgeHost,
    bridgePort,
    windowLabel,
    readyTimeoutMs,
    nodeCap,
    mode,
    startTimeoutMs,
    openFolder,
    resetOnStart,
  };
}

export interface BridgeWindowInfo {
  readonly label?: unknown;
  readonly title?: unknown;
  readonly url?: unknown;
  readonly focused?: unknown;
  readonly visible?: unknown;
  readonly isMain?: unknown;
  readonly [key: string]: unknown;
}

/**
 * Identity guard for attach mode: the bridge must list the configured
 * window and its title must be the isolated e2e instance's title. Anything
 * else means we reached some other app (or no app) and must touch nothing.
 */
export function assertE2eWindow(
  windows: readonly BridgeWindowInfo[],
  windowLabel: string,
): BridgeWindowInfo {
  const win = windows.find((w) => w.label === windowLabel);
  if (win === undefined) {
    throw new EngineError(
      "INVALID_STATE",
      `tauri engine: no window labelled "${windowLabel}" on the bridge (got ${windows
        .map((w) => String(w.label))
        .join(", ") || "none"}); is the isolated e2e instance running (E2E_HOLD=1 bash scripts/run-e2e.sh)?`,
      { retryable: false },
    );
  }
  if (win.title !== EXPECTED_WINDOW_TITLE) {
    throw new EngineError(
      "INVALID_STATE",
      `tauri engine: window "${windowLabel}" title is ${JSON.stringify(win.title)}, expected ${JSON.stringify(
        EXPECTED_WINDOW_TITLE,
      )} (tauri.e2e.conf.json); refusing to drive what is not the isolated e2e instance`,
      { retryable: false },
    );
  }
  return win;
}
