// A server found in another program's project config waits for a yes:
// it is not started before the person allows it, it connects on "Allow",
// and "Take back" disconnects it — even while the connection never ends.
// The config is a fixture written by this test in the opened folder
// (opencode.json, project scope); the servers are fixtures, whose marker
// files prove they were started.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const STUBBORN = join(PROJECT_ROOT, "tests/e2e/session-end/stubborn-server.mjs").replaceAll("\\", "/");
const HANGING = join(PROJECT_ROOT, "tests/e2e/tauri/hanging-server.mjs").replaceAll("\\", "/");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "mcp-discovery-approval");

const test = base.extend<{ fixture: { folder: string; marker: string; hangingMarker: string } }>({
  fixture: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const folder = mkdtempSync(join(TMP_BASE, "run-"));
    const marker = join(folder, "started").replaceAll("\\", "/");
    const hangingMarker = join(folder, "hanging-started").replaceAll("\\", "/");
    const config = {
      mcp: {
        stubborn: { type: "local", command: [process.execPath, STUBBORN, marker] },
        hanging: { type: "local", command: [process.execPath, HANGING, hangingMarker] },
      },
    };
    try {
      writeFileSync(join(folder, "notes.md"), "# Notes\n");
      writeFileSync(join(folder, "opencode.json"), JSON.stringify(config));
      await app.clearState();
      await tauri.evalJs(`(async () => { await window.__DEV__.openFolder(${JSON.stringify(folder.replaceAll("\\", "/"))}); return "opened"; })()`);
      await expect(screen.getByRole("navigation").getByText("notes.md")).toBeVisible();
      await use({ folder, marker, hangingMarker });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  },
});

describe("a discovered server waits for a yes", () => {
  test(
    "not started until allowed, connected on Allow, gone on Take back",
    { platforms: ["tauri"] },
    async ({ screen, tauri, fixture }) => {
      const { marker } = fixture;
      await screen.getByRole("navigation").press("Control+,");
      const dialog = screen.getByRole("alertdialog");
      await dialog.getByRole("tab", "MCP servers").tap();
      // Importing OpenCode configs is the only discovery switch the test needs.
      await dialog.getByRole("switch", "Import MCP servers from OpenCode").tap();

      const card = dialog.getByRole("group", "stubborn");
      await expect(card).toBeVisible();
      await expect(card.getByRole("button", "Allow")).toBeVisible();
      await expect(card.getByRole("button", "Don't allow")).toBeVisible();
      // Proof the discovery settled: the live server list can be read and it
      // does not contain this server, and only then look at the marker.
      await expect
        .poll(
          async () => {
            const ids = await tauri.evalJs(
              `window.__TAURI_INTERNALS__.invoke("ai_mcp_list_servers").then((list) => list.map((s) => s.id).join(","))`,
            );
            return ids;
          },
          { timeout: 10_000 },
        )
        .not.toContain("discovered:");
      expect(existsSync(marker)).toBe(false);

      await card.getByRole("button", "Allow").tap();
      await expect(card.getByText("one")).toBeVisible();
      await expect.poll(() => existsSync(marker), { timeout: 20_000 }).toBe(true);
      const pids = readFileSync(marker, "utf8").split(" ").map(Number);
      expect(pids).toHaveLength(2);

      await card.getByRole("button", "Take back").tap();
      await expect
        .poll(() => pids.some((pid) => { try { process.kill(pid, 0); return true; } catch { return false; } }), { timeout: 8_000 })
        .toBe(false);
    },
  );

  test(
    "taken back while it does not answer (hanging server)",
    { platforms: ["tauri"] },
    async ({ screen, fixture }) => {
      const { hangingMarker } = fixture;
      await screen.getByRole("navigation").press("Control+,");
      const dialog = screen.getByRole("alertdialog");
      await dialog.getByRole("tab", "MCP servers").tap();
      await dialog.getByRole("switch", "Import MCP servers from OpenCode").tap();

      const card = dialog.getByRole("group", "hanging");
      await expect(card.getByRole("button", "Allow")).toBeVisible();
      await card.getByRole("button", "Allow").tap();
      // It started (marker) but never answers, so no tools appear.
      await expect.poll(() => existsSync(hangingMarker), { timeout: 20_000 }).toBe(true);
      const pid = Number(readFileSync(hangingMarker, "utf8").trim());
      await card.getByRole("button", "Take back").tap();
      await expect
        .poll(() => { try { process.kill(pid, 0); return true; } catch { return false; } }, { timeout: 8_000 })
        .toBe(false);
      // The card waits again.
      await expect(card.getByRole("button", "Allow")).toBeVisible();
    },
  );
});
