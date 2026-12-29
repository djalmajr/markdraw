// MRK-177 — a page that loads again while a command runs does not run it
// twice.
//
// Tauri's injected script (`ipc-protocol.js` in tauri-2.13.1) sends the
// command first by `fetch` to the custom protocol. When the page unloads
// while the request is in flight, the `fetch` promise rejects, the script
// latches `customProtocolIpcFailed` and re-sends the same message by
// `postMessage` — after Rust has already dispatched the first one. The
// command then runs twice. A tool call of an MCP server is one of the
// commands that harms: the tool runs twice, and a side effect (a line
// appended to a file here) happens twice.
//
// The fake server (`support/counting-mcp-server.mjs`) answers its only
// tool, `count`, after a delay and appends one line to a file each time
// it is called. This test starts the call, reloads the page before it
// answers, and counts the lines: one. The first run is the one that
// counts; a re-sent call with the same `callId` must do nothing outside.
// On the code before the correction the file gets two lines.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { settled } from "./support/settled.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const test = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const SERVER = join(PROJECT_ROOT, "tests/e2e/tauri/support/counting-mcp-server.mjs").replaceAll("\\", "/");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "reload-runs-once");
const ID = "counting-e2e";

/** Waits until the page after a reload answers again. */
async function waitForPage(tauri: TauriFixtures["tauri"]): Promise<void> {
  await expect
    .poll(
      async () => {
        try {
          return String(
            await tauri.evalJs(
              `String(typeof window.__DEV__ === 'object' && window.__DEV__ !== null)`,
            ),
          );
        } catch {
          return "loading";
        }
      },
      { timeout: 30_000 },
    )
    .toBe("true");
}

/** Connects the fake server, and waits until it answers. */
async function connectCountingServer(
  tauri: TauriFixtures["tauri"],
  log: string,
): Promise<void> {
  await tauri.evalJs(
    `(async () => { const status = await window.__TAURI_INTERNALS__.invoke('ai_mcp_connect', { config: { id: ${JSON.stringify(ID)}, transport: 'stdio', command: ${JSON.stringify(process.execPath)}, args: [${JSON.stringify(SERVER)}, ${JSON.stringify(log.replaceAll("\\", "/"))}], enabled: true } }); window.__mrk177Connected = status && status.connected === true; return 'asked'; })()`,
  );
  await expect
    .poll(async () => String(await tauri.evalJs(`String(window.__mrk177Connected)`)), {
      timeout: 30_000,
    })
    .toBe("true");
}

/** The lines the tool appended, in order. */
function linesOf(log: string): string[] {
  return existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
}

describe("reload runs a command once (MRK-177)", () => {
  test(
    "a tool call in flight when the page loads again appends one line",
    { platforms: ["tauri"] },
    async ({ app, tauri }) => {
      mkdirSync(TMP_BASE, { recursive: true });
      const root = mkdtempSync(join(TMP_BASE, "run-"));
      const log = join(root, "counted.log");
      try {
        await app.clearState();
        await waitForPage(tauri);
        await connectCountingServer(tauri, log);
        // The call is started and the page loads again before it answers:
        // the first `fetch` is aborted by the unload, and the script
        // re-sends the same message, with the same `callId`, by
        // `postMessage`.
        await tauri.evalJs(
          `window.__mrk177 = 'started'; (async () => { try { await window.__TAURI_INTERNALS__.invoke('ai_mcp_call_tool', { server: ${JSON.stringify(ID)}, name: 'count', args: {}, callId: 'reload-once-call' }); window.__mrk177 = 'answered'; } catch (err) { window.__mrk177 = 'failed: ' + String((err && err.message) || err); } })(); setTimeout(() => location.reload(), 0); 'reloading'`,
        );
        await waitForPage(tauri);
        // Both sends sleep the same three seconds, so a second line lands
        // with the first: the count only settles once it stays one line
        // for longer than the tool's delay.
        const seen = await settled(() => Promise.resolve(linesOf(log)), { quietMs: 5_000, timeoutMs: 30_000 });
        expect(seen).toEqual(["counted"]);
      } finally {
        try {
          await tauri.evalJs(
            `window.__TAURI_INTERNALS__.invoke("ai_mcp_disconnect", { id: ${JSON.stringify(ID)} }).then(() => "off")`,
          );
        } catch {
          // The page may still be down; the next run starts clean.
        }
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  test(
    "the same tool call without a reload appends one line",
    { platforms: ["tauri"] },
    async ({ app, tauri }) => {
      mkdirSync(TMP_BASE, { recursive: true });
      const root = mkdtempSync(join(TMP_BASE, "run-"));
      const log = join(root, "counted.log");
      try {
        await app.clearState();
        await waitForPage(tauri);
        await connectCountingServer(tauri, log);
        await tauri.evalJs(
          `window.__mrk177 = 'started'; (async () => { try { await window.__TAURI_INTERNALS__.invoke('ai_mcp_call_tool', { server: ${JSON.stringify(ID)}, name: 'count', args: {}, callId: 'no-reload-call' }); window.__mrk177 = 'answered'; } catch (err) { window.__mrk177 = 'failed: ' + String((err && err.message) || err); } })(); 'started'`,
        );
        await expect
          .poll(async () => String(await tauri.evalJs(`String(window.__mrk177)`)), {
            timeout: 30_000,
          })
          .toBe("answered");
        expect(linesOf(log)).toEqual(["counted"]);
      } finally {
        try {
          await tauri.evalJs(
            `window.__TAURI_INTERNALS__.invoke("ai_mcp_disconnect", { id: ${JSON.stringify(ID)} }).then(() => "off")`,
          );
        } catch {
          // The page may still be down; the next run starts clean.
        }
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
