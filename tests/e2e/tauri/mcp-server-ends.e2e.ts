// MRK-347 — an MCP server that ignores the end of its input ends when the person
// switches it off or removes it, with the program that it started. It went on running
// before, also after the app.
//
// "Quit" and the end of the session are in tests/e2e/session-end/: they end the app,
// which this suite shares. What each kind of server does is in
// apps/desktop/src-tauri/src/mcp_programs/tests.rs.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const SERVER = join(PROJECT_ROOT, "tests/e2e/session-end/stubborn-server.mjs").replaceAll("\\", "/");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "mcp-server-ends");
const ID = "stubborn-e2e";

const test = base.extend<{ folder: string }>({
  folder: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const folder = mkdtempSync(join(TMP_BASE, "run-"));
    try {
      // The shortcut of Settings is pressed in the tree.
      writeFileSync(join(folder, "notes.md"), "# Notes\n");
      await app.clearState();
      await tauri.evalJs(`(async () => { await window.__DEV__.openFolder(${JSON.stringify(folder.replaceAll("\\", "/"))}); return "opened"; })()`);
      await expect(screen.getByRole("navigation").getByText("notes.md")).toBeVisible();
      await use(folder);
    } finally {
      // Whatever step failed, neither the server nor its line in the settings stays.
      await tauri.evalJs(`window.__TAURI_INTERNALS__.invoke("ai_mcp_disconnect", { id: ${JSON.stringify(ID)} }).then(() => "off")`);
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

/** The server and the program that it started, once both run. */
async function programsIn(file: string): Promise<number[]> {
  await expect.poll(() => existsSync(file), { timeout: 20_000 }).toBe(true);
  const programs = readFileSync(file, "utf8").split(" ").map(Number);
  expect(programs).toHaveLength(2);
  expect(programs.map(isRunning)).toEqual([true, true]);
  return programs;
}

/** Two seconds and a half for the server; the rest is for a slow computer. */
const areGone = (programs: number[]) =>
  expect.poll(() => programs.some(isRunning), { timeout: 8_000 }).toBe(false);

describe("the end of an MCP server", () => {
  test(
    "switched off and removed in Settings, a server that ignores it ends with its program",
    { platforms: ["tauri"] },
    async ({ screen, folder }) => {
      const first = join(folder, "first").replaceAll("\\", "/");
      await screen.getByRole("navigation").press("Control+,");
      const dialog = screen.getByRole("alertdialog");
      await dialog.getByRole("tab", "MCP servers").tap();
      await dialog.getByRole("button", /New MCP Server/).tap();
      await dialog.getByRole("textbox", "ID").fill(ID);
      await dialog.getByRole("textbox", "Command").fill(process.execPath);
      await dialog.getByRole("textbox", "Arguments (space-separated)").fill(`${SERVER} ${first}`);
      await dialog.getByRole("button", "Add server").tap();
      const card = dialog.getByRole("group", ID);
      await expect(card.getByText("one")).toBeVisible();
      const before = await programsIn(first);

      await card.getByRole("switch").tap();
      await areGone(before);
      await expect(card.getByText("one")).toBeHidden();

      // On again: the same file gets the numbers of the new ones.
      rmSync(first);
      await card.getByRole("switch").tap();
      await expect(card.getByText("one")).toBeVisible();
      const after = await programsIn(first);
      await card.getByRole("button", "Remove").tap();
      await areGone(after);
      await expect(card).toBeHidden();
    },
  );
});
