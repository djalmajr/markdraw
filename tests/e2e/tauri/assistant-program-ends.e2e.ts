// MRK-361 / MRK-301 — the program of a CLI chat (and what it started) ends when
// the page loads again. Before, nothing ended it when the page went away: it
// went on with nobody to see it, spending the quota and able to change files.
//
// The fake assistant is a script written by this test, one copy per chat: it
// prints one line, then stays, ignoring SIGTERM, and starts one more program
// like itself. It leaves the numbers of both in a file next to itself. The
// test drives the real `cli_chat_stream` command through the page, reloads the
// page, and looks at those numbers. The Rust proof for the stop, the exit and
// the natural end is in `cli_agent.rs`.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "assistant-program-ends");

const test = base.extend<{ folder: string }>({
  folder: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const folder = mkdtempSync(join(TMP_BASE, "run-"));
    try {
      writeFileSync(join(folder, "notes.md"), "# Notes\n");
      await app.clearState();
      await tauri.evalJs(`(async () => { await window.__DEV__.openFolder(${JSON.stringify(folder.replaceAll("\\", "/"))}); return "opened"; })()`);
      await expect(screen.getByRole("navigation").getByText("notes.md")).toBeVisible();
      await use(folder);
    } finally {
      // Whatever step failed, a chat still running gets its stop.
      await tauri.evalJs(`window.__TAURI_INTERNALS__.invoke("cli_chat_cancel", { callId: window.__ASSISTANT_CALL__ ?? "" }).catch(() => "off")`).catch(() => {});
      rmSync(folder, { recursive: true, force: true });
    }
  },
});

/** Only asks: no signal is sent. */
const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** The assistant and the program it started, once both run. */
async function programsIn(file: string): Promise<number[]> {
  await expect.poll(() => existsSync(file), { timeout: 20_000 }).toBe(true);
  const programs = readFileSync(file, "utf8").split(" ").map(Number);
  expect(programs).toHaveLength(2);
  expect(programs.map(isRunning)).toEqual([true, true]);
  return programs;
}

/** SIGTERM, half a second, then the kill: the rest is for a slow computer. */
const areGone = (programs: number[]) =>
  expect.poll(() => programs.some(isRunning), { timeout: 8_000 }).toBe(false);

/**
 * A fake assistant in its own folder, so the pids file is the folder's own.
 * The arguments the app passes (the prompt) are ignored.
 */
function fakeAssistant(folder: string, name: string): { script: string; pids: string } {
  const dir = join(folder, name);
  mkdirSync(dir, { recursive: true });
  const script = join(dir, "fake-assistant.mjs");
  writeFileSync(
    script,
    // The app starts it as a program, as it does with the real ones.
    `#!${process.execPath}
import { spawn } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => {});
process.stdout.on("error", () => {});
setTimeout(() => process.exit(9), 120_000);
const file = join(dirname(fileURLToPath(import.meta.url)), "pids");
const isChild = process.argv.includes("child");
if (!isChild) {
  const child = spawn(process.execPath, [import.meta.filename, "child"], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  child.stdout.once("data", () => {
    writeFileSync(file + ".part", process.pid + " " + child.pid);
    renameSync(file + ".part", file);
  });
  process.stdout.write(JSON.stringify({ type: "assistant_message" }) + "\\n");
} else {
  process.stdout.write("ready\\n");
}
`,
    { mode: 0o755 },
  );
  return { script, pids: join(dir, "pids") };
}

/** Starts a chat on the page, without waiting for it to end. One that ends at once
 *  did not start: what it told is the answer of the test. */
async function startChat(tauri: TauriFixtures["tauri"], assistant: string, callId: string): Promise<void> {
  const state = await tauri.evalJs(`(async () => {
    window.__ASSISTANT_CALL__ = ${JSON.stringify(callId)};
    const told = [];
    const handler = window.__TAURI_INTERNALS__.transformCallback((event) => { told.push(event); });
    window.__ASSISTANT_STREAM__ = window.__TAURI_INTERNALS__.invoke("cli_chat_stream", {
      request: {
        provider: "claude-cli",
        model: "fake",
        system: null,
        messages: [{ role: "user", content: "hi" }],
        pathOverride: ${JSON.stringify(assistant.replaceAll("\\", "/"))},
      },
      callId: ${JSON.stringify(callId)},
      onEvent: "__CHANNEL__:" + handler,
    }).then(() => "done").catch((error) => "failed: " + error);
    const later = new Promise((resolve) => setTimeout(() => resolve("started"), 500));
    const first = await Promise.race([window.__ASSISTANT_STREAM__, later]);
    return first === "started" ? first : first + " " + JSON.stringify(told);
  })()`);
  expect(state).toBe("started");
}

describe("the end of an assistant program", () => {
  test(
    "on a reload, the program of the old page ends with what it started, and the new page is not touched",
    { platforms: ["tauri"] },
    async ({ tauri, folder }) => {
      const firstRun = fakeAssistant(folder, "first");
      await startChat(tauri, firstRun.script, "assistant-reload-first");
      const before = await programsIn(firstRun.pids);

      await tauri.evalJs(`window.location.reload()`);
      await areGone(before);

      // The page is back: a chat of the new page runs, and the reload of the
      // old one did not touch it.
      await expect
        .poll(async () => String(await tauri.evalJs(`typeof window.__TAURI_INTERNALS__?.invoke === "function"`)), { timeout: 20_000 })
        .toBe("true");
      const secondRun = fakeAssistant(folder, "second");
      await startChat(tauri, secondRun.script, "assistant-reload-second");
      const after = await programsIn(secondRun.pids);
      await expect.poll(() => after.map(isRunning), { timeout: 3_000 }).toEqual([true, true]);

      await tauri.evalJs(`window.__TAURI_INTERNALS__.invoke("cli_chat_cancel", { callId: "assistant-reload-second" }).catch(() => "off")`);
      await areGone(after);
    },
  );
});
