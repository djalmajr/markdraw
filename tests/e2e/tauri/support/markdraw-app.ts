// What the `e2e-tauri` engine has to know about Markdraw. Both configs
// (`e2e.config.ts` and `e2e.explore.config.ts`) take it from here.
import { setTimeout as delay } from "node:timers/promises";
import { ConfigurationError } from "e2e/engine";
import type { TauriAfterReadyContext, TauriEngineOptions } from "e2e-tauri";

/** The port both starters of the app give to Vite. */
function vitePort(): number {
  const port = Number(process.env.MARKDRAW_VITE_PORT);
  return Number.isInteger(port) && port > 0 ? port : 2446;
}

/** What starts the app and holds it. Windows needs one without a shell. */
export const starterFor = (platform: NodeJS.Platform) =>
  platform === "win32"
    ? { command: "bun", args: ["scripts/run-e2e-windows.ts"] }
    : { command: "bash", args: ["scripts/run-e2e.sh"] };

export const markdrawApp = {
  // `tauri.e2e.conf.json` gives this title to the isolated instance only.
  expectedTitle: "Markdraw (e2e)",
  ready:
    "location.href !== 'about:blank' && typeof window.__DEV__ === 'object' && window.__DEV__ !== null",
  launch: {
    ...starterFor(process.platform),
    // `memory`: the app keeps keys to itself, never in the user's keyring.
    env: { E2E_HOLD: "1", MARKDRAW_KEYRING_STORE: "memory" },
    readyMarker: "E2E_HOLD=1:",
    ports: [vitePort()],
  },
  bridgeHost: "127.0.0.1",
  bridgePort: 9323,
  windowLabel: "main",
} satisfies Partial<TauriEngineOptions>;

const POLL_MS = 250;

interface OpenProbe {
  readonly result: { readonly opened: boolean; readonly error?: string } | null;
  readonly rootNames: readonly string[];
}

function absolutePath(path: unknown): string {
  const trimmed = typeof path === "string" ? path.trim() : "";
  const isAbsolute =
    trimmed.startsWith("/") ||
    /^[A-Za-z]:[\\/]/.test(trimmed) ||
    trimmed.startsWith("\\\\");
  if (!isAbsolute || trimmed.includes("\0")) {
    throw new ConfigurationError(
      "INVALID_CONFIG",
      `openWorkspace(path) must get a non-empty absolute path, got ${JSON.stringify(path)}`,
    );
  }
  return trimmed;
}

/** The name the file tree shows, as `getPathName` in the app's folder store. */
function rootNameOf(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() || "Root";
}

/**
 * An `afterReady` hook that opens `path` as the workspace and waits until its
 * root is in the file tree. Give it throwaway copies only: nothing stops an
 * agent from writing inside the opened folder.
 *
 * The engine bounds the hook with `readyTimeoutMs` and aborts `signal`.
 */
export function openWorkspace(
  path: string,
): (page: TauriAfterReadyContext) => Promise<void> {
  const folder = absolutePath(path);
  const rootName = rootNameOf(folder);
  const label = `openWorkspace(${JSON.stringify(folder)})`;
  // `execute_js` does not reliably return a script's completion value, so the
  // outcome is parked on the window and read back by the probe.
  const openScript = `window.__e2eOpenWorkspaceResult = null; (async () => { try { const dev = window.__DEV__; if (!dev || typeof dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); const opened = await dev.openFolder(${JSON.stringify(folder)}); window.__e2eOpenWorkspaceResult = { opened: opened === true }; } catch (err) { window.__e2eOpenWorkspaceResult = { opened: false, error: String((err && err.message) || err) }; } })(); 'started'`;
  const probeScript =
    "({ result: window.__e2eOpenWorkspaceResult || null, rootNames: Array.from(document.querySelectorAll('.workspace-root-name')).map((el) => (el.textContent || '').trim()) })";

  return async ({ evalJs, signal }) => {
    await evalJs(openScript);
    let lastState = "no response yet";
    while (!signal.aborted) {
      let probe: OpenProbe | null = null;
      try {
        probe = (await evalJs(probeScript)) as OpenProbe | null;
        lastState = JSON.stringify(probe);
      } catch (err) {
        // A failed read is retried; once aborted, every read fails.
        if (!signal.aborted) lastState = (err as Error).message;
      }
      if (probe?.result?.opened === false) {
        throw new Error(
          `${label} did not open the folder: ${probe.result.error ?? "__DEV__.openFolder returned false"}`,
        );
      }
      if (probe?.result?.opened && probe.rootNames.includes(rootName)) return;
      await delay(POLL_MS);
    }
    throw new Error(
      `${label} stopped before root ${JSON.stringify(rootName)} mounted (last state: ${lastState})`,
      { cause: signal.reason },
    );
  };
}
