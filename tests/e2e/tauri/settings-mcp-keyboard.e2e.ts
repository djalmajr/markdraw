// MRK-439: the keyboard stays on an MCP server in Settings. A server added
// by the keyboard takes the focus to its edit button; Space on its switch
// moves the card between groups, passing over another card, and keeps the
// focus on the switch; removal by the keyboard moves the focus to the next
// card's same control.
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "..",
  "..",
  "..",
);
const SAMPLE = join(
  PROJECT_ROOT,
  "apps/desktop/e2e/fixtures/sample-workspace",
);
const IDS = ["kb-focus-e2e", "kb-focus-other", "kb-focus-off"];

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    const root = join(
      PROJECT_ROOT,
      ".tmp",
      "e2e",
      `mcp-keyboard-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
    );
    cpSync(SAMPLE, root, { recursive: true });
    try {
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByText("notes.md")).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

/** What has the focus: its control marker, and the card it is in. */
const focusedControl = `(() => { const el = document.activeElement; if (!el) return 'none'; const card = el.closest('[data-mcp-card]'); return (el.getAttribute('data-mcp-control') || el.getAttribute('role') || el.tagName) + '|' + (card ? card.getAttribute('data-mcp-card') : '-'); })()`;

/** The second Space goes through `tauri.press`, which sends the key to
 *  whatever has the focus, without taking the focus to a locator first: a
 *  press on the switch would hide a focus that was lost. */

describe("MCP servers by the keyboard", () => {
  test(
    "added, toggled with Space only over another card, and removed, the focus stays on the card",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      // The list is kept on the disk: a test that fails halfway must not
      // leave its servers to the next run.
      const removeServers = () =>
        tauri.evalJs(`(async () => {
          const { invoke } = window.__TAURI_INTERNALS__;
          const config = JSON.parse((await invoke('ai_read_config')) || '{}');
          if (!config.mcp?.some((server) => ${JSON.stringify(IDS)}.includes(server.id))) return 'nothing';
          await invoke('ai_write_config', { contents: JSON.stringify({ ...config, mcp: config.mcp.filter((server) => !${JSON.stringify(IDS)}.includes(server.id)) }) });
          return 'removed';
        })()`);
      const SAVED = { timeout: 20_000 };
      try {
        await screen.getByRole("navigation").press("Control+,");
        const dialog = screen.getByRole("alertdialog");
        await dialog.getByRole("tab", "MCP servers").tap();
        const add = async (id: string) => {
          await dialog.getByRole("button", /New MCP Server/).tap();
          await dialog.getByRole("textbox", "ID").fill(id);
          await dialog.getByRole("textbox", "Command").fill("true");
          await dialog.getByRole("button", "Add server").press("Enter");
          await expect(dialog.getByRole("group", id)).toBeVisible(SAVED);
        };
        await add("kb-focus-e2e");
        await expect
          .poll(async () => String(await tauri.evalJs(focusedControl)), { timeout: 20_000 })
          .toBe("edit|kb-focus-e2e");
        await add("kb-focus-other");
        await add("kb-focus-off");
        // One server off: its card goes to the disabled group, below the
        // two available ones. The main card will pass over it both ways.
        await dialog.getByRole("group", "kb-focus-off").getByRole("switch").tap();
        await expect
          .poll(async () => String(await tauri.evalJs(focusedControl)), { timeout: 20_000 })
          .toBe("switch|kb-focus-off");
        await expect(dialog.getByRole("group", "kb-focus-off").getByRole("switch")).toBeChecked({ checked: false, ...SAVED });

        const card = dialog.getByRole("group", "kb-focus-e2e");
        await card.getByRole("switch").press("Space");
        await expect
          .poll(async () => String(await tauri.evalJs(focusedControl)), { timeout: 20_000 })
          .toBe("switch|kb-focus-e2e");
        await expect(card.getByRole("switch")).toBeChecked({ checked: false, ...SAVED });

        // The second Space goes to what has the focus, not to the switch
        // by its locator: if the focus had been lost, this does nothing.
        await tauri.press("Space");
        await expect
          .poll(async () => String(await tauri.evalJs(focusedControl)), { timeout: 20_000 })
          .toBe("switch|kb-focus-e2e");
        await expect(card.getByRole("switch")).toBeChecked({ checked: true, ...SAVED });

        await card.getByRole("button", "Remove").press("Enter");
        await expect(card).toBeHidden(SAVED);
        await expect
          .poll(async () => String(await tauri.evalJs(focusedControl)), { timeout: 20_000 })
          .toBe("remove|kb-focus-other");
      } finally {
        await removeServers();
      }
    },
  );
});
