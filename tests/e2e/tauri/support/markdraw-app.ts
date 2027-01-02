// What the `e2e-tauri` engine has to know about Markdraw. Both configs
// (`e2e.config.ts` and `e2e.explore.config.ts`) take it from here.
import { connect } from "node:net";
import { delimiter, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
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

/** On Linux, what the app asked the system to open, one path in each line: the opener
 *  of `support/programs` is found before the real one, and opens nothing. */
export const OPENED_FILES = fileURLToPath(new URL("../../../../.e2e/opened-files.txt", import.meta.url));
const PROGRAMS = join(fileURLToPath(new URL(".", import.meta.url)), "programs");

const READY = "location.href !== 'about:blank' && typeof window.__DEV__ === 'object' && window.__DEV__ !== null";

/** Longer than the wait of the app before it saves the list of the chats. */
const CHATS_SAVED_MS = 700;

/** The chats are files, and `app.clearState()` clears only the storage of the page. So a
 *  page that starts with no storage starts with no chats either, as the first time. */
async function withNoChats({ evalJs, invoke, signal }: TauriAfterReadyContext): Promise<void> {
  const isFresh = await evalJs(
    "(() => { const isFresh = localStorage.getItem('e2e-chats') === null; localStorage.setItem('e2e-chats', 'kept'); return String(isFresh); })()",
  );
  if (isFresh !== "true" || ((await invoke("chats_list")) as string[]).length === 0) return;
  await delay(CHATS_SAVED_MS, undefined, { signal });
  for (const name of (await invoke("chats_list")) as string[]) await invoke("chats_delete", { name });
  await evalJs("window.__e2eOldPage = true; setTimeout(() => location.reload(), 0); 'loading'");
  while (!signal.aborted) {
    const isNew = await evalJs(`String(window.__e2eOldPage !== true && ${READY})`).catch(() => "false");
    if (isNew === "true") return;
    await delay(50);
  }
}

export const markdrawApp = {
  // `tauri.e2e.conf.json` gives this title to the isolated instance only.
  expectedTitle: "Markdraw (e2e)",
  ready: READY,
  afterReady: withNoChats,
  launch: {
    ...starterFor(process.platform),
    // `memory`: the app keeps keys to itself, never in the user's keyring.
    env: {
      E2E_HOLD: "1",
      MARKDRAW_KEYRING_STORE: "memory",
      MARKDRAW_E2E_OPENED: OPENED_FILES,
      PATH: [PROGRAMS, process.env.PATH].join(delimiter),
    },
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

/** What a person sees of the folders: the tree, and the entry screen. */
interface FoldersProbe {
  readonly rootNames: readonly string[];
  readonly entryScreen: boolean;
  readonly recents: readonly string[];
}

const FOLDERS_SCRIPT =
  "({ rootNames: Array.from(document.querySelectorAll('.workspace-root-name')).map((el) => (el.textContent || '').trim()), entryScreen: document.querySelector('.empty-home .drop-zone') !== null, recents: Array.from(document.querySelectorAll('.recent-item-meta')).map((el) => (el.textContent || '').trim()) })";

/** The app reopens the folders of the last session after its first draw, so a state counts only once it holds. */
const HOLD_READS = 4;

/** Waits until `isThere` holds, and fails with what the page showed last. */
async function waitForFolders(
  { evalJs, signal }: TauriAfterReadyContext,
  label: string,
  isThere: (seen: FoldersProbe) => boolean,
  act?: () => Promise<unknown>,
): Promise<void> {
  let lastState = "no response yet";
  let lastError = "";
  let held = 0;
  while (!signal.aborted) {
    try {
      const seen = (await evalJs(FOLDERS_SCRIPT)) as FoldersProbe;
      lastState = JSON.stringify(seen);
      lastError = "";
      held = isThere(seen) ? held + 1 : 0;
      if (held >= HOLD_READS) return;
      if (held === 0) await act?.();
    } catch (err) {
      held = 0;
      if (!signal.aborted) lastError = `, then ${(err as Error).message}`;
    }
    await delay(POLL_MS);
  }
  throw new Error(`${label} was not reached (last state: ${lastState}${lastError})`, {
    cause: signal.reason,
  });
}

/**
 * An `afterReady` hook that leaves no folder open and `path` in the list of
 * recents. Only the app writes its storage: the folder is opened as in
 * `openWorkspace`, then closed with "Close Workspace" of its menu, which is what
 * a person does to get here.
 */
export function startWithRecent(
  path: string,
): (page: TauriAfterReadyContext) => Promise<void> {
  const folder = absolutePath(path);
  const open = openWorkspace(folder);
  // One click for each read: first the button, then the item of its menu. After
  // the item nothing else is clicked, or the menu would open again.
  const closeScript =
    "(() => { if (window.__e2eClosedWorkspace) return; const items = Array.from(document.querySelectorAll('[role=\"menuitem\"]')); const close = items.find((el) => (el.textContent || '').trim() === 'Close Workspace'); if (close) { window.__e2eClosedWorkspace = true; close.click(); return; } const button = document.querySelector('.workspace-root-actions button'); if (button && button.getAttribute('aria-expanded') !== 'true') button.click(); })()";
  return async (page) => {
    await open(page);
    await page.evalJs("window.__e2eClosedWorkspace = false");
    await waitForFolders(
      page,
      `startWithRecent(${JSON.stringify(folder)}): no folder open, and this one in the recents,`,
      (seen) =>
        seen.rootNames.length === 0 &&
        seen.entryScreen &&
        seen.recents.includes(folder),
      () => page.evalJs(closeScript),
    );
  };
}

/** An `afterReady` hook that waits for an app with no folder open and no recents. It clears nothing. */
export function startEmpty(): (page: TauriAfterReadyContext) => Promise<void> {
  return (page) =>
    waitForFolders(
      page,
      "startEmpty(): no folder open, and no recents,",
      (seen) =>
        seen.rootNames.length === 0 &&
        seen.entryScreen &&
        seen.recents.length === 0,
    );
}

/**
 * Where the app looks for models without any setup: Ollama and LM Studio. One
 * that answers is a connected provider, and its models are in the picker.
 */
export const LOCAL_MODEL_PORTS: readonly number[] = [11434, 1234];

function answers(port: number): Promise<boolean> {
  const reach = (host: string) =>
    new Promise<boolean>((done) => {
      const socket = connect({ host, port, timeout: 1_000 });
      const end = (reached: boolean) => {
        socket.destroy();
        done(reached);
      };
      socket.once("connect", () => end(true));
      socket.once("error", () => end(false));
      socket.once("timeout", () => end(false));
    });
  return Promise.all([reach("127.0.0.1"), reach("::1")]).then((all) =>
    all.includes(true),
  );
}

/**
 * An `afterReady` hook that fails when the app could answer with a real model.
 * The mock answers only while no model is chosen, so it refuses a provider, a
 * chosen model or a subscription. The page tells names only: never a key.
 */
export function refuseRealProvider(
  ports: readonly number[] = LOCAL_MODEL_PORTS,
): (page: TauriAfterReadyContext) => Promise<void> {
  const askScript = `window.__e2eProviders = null; (async () => { const found = []; try { const raw = await window.__TAURI_INTERNALS__.invoke('ai_read_config'); if (raw !== null && raw.trim() !== '') { const config = JSON.parse(raw); for (const id of Object.keys(config.provider || {})) found.push('provider ' + id); if (config.model) found.push('a model in ai.json'); if (config.small_model) found.push('a small model in ai.json'); } } catch (err) { found.push('an ai.json that cannot be read'); } for (const key of ['markdraw-ai-model', 'markdraw-ai-small-model', 'markdraw-ai-embedding-model']) if (localStorage.getItem(key)) found.push(key); const subscriptions = localStorage.getItem('markdraw-ai-connected-subscriptions'); if (subscriptions && subscriptions !== '[]') found.push('markdraw-ai-connected-subscriptions'); window.__e2eProviders = found; })(); 'started'`;
  return async ({ evalJs, signal }) => {
    const found: string[] = [];
    for (const port of ports) {
      if (await answers(port)) found.push(`a model server on port ${port}`);
    }
    await evalJs(askScript);
    let told: readonly string[] | null = null;
    while (told === null) {
      if (signal.aborted) {
        throw new Error("refuseRealProvider(): the app did not say its providers", {
          cause: signal.reason,
        });
      }
      told = (await evalJs("window.__e2eProviders")) as readonly string[] | null;
      if (told === null) await delay(POLL_MS);
    }
    found.push(...told);
    if (found.length > 0) {
      throw new Error(
        `the AI panel must answer with the mock only, and the app has: ${found.join(", ")}`,
      );
    }
  };
}

/** What the header of a journey says about its start (tools/explore/journey.mjs). */
export interface JourneyStart {
  readonly start: string;
  readonly allows: readonly string[];
}

/** The `afterReady` hook of a journey. Without one, `path` is open, as in a free exploration. */
export function startOfJourney(
  journey: JourneyStart | null,
  path: string,
): (page: TauriAfterReadyContext) => Promise<void> {
  const starts: Record<string, () => ReturnType<typeof startEmpty>> = {
    workspace: () => openWorkspace(path),
    recents: () => startWithRecent(path),
    empty: startEmpty,
  };
  const name = journey?.start ?? "workspace";
  if (!Object.hasOwn(starts, name)) {
    throw new ConfigurationError(
      "INVALID_CONFIG",
      `there is no start ${JSON.stringify(name)}`,
    );
  }
  const start = starts[name]!();
  // Whatever a journey may do besides the default leads to the AI panel or to Settings.
  if (!journey || journey.allows.length === 0) return start;
  const refuse = refuseRealProvider();
  return async (page) => {
    await refuse(page);
    await start(page);
  };
}
