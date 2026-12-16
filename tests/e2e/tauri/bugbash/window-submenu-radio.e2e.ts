// Bugbash TB1 (toolbar-menu-and-native-menu explore triage, 2026-12-16,
// phase 1 static): the Window submenu was a two-entry radio group
// ("Minimize to tray" checked / "Quit app") with no third entry
// "Keep the app running" that the charter expected. Verdict: NOT
// a defect — charter misreading. The submenu is a close-behaviour
// radio by design (packages/ui/src/components/toolbar.tsx,
// DropdownMenuRadioGroup over "tray" | "quit", mirroring the
// Theme submenu), and the tray entry's label switches to "Keep
// the app running" only when the tray icon itself is off
// (showTrayIcon === false branch next to menu_window_close_tray
// in packages/i18n/messages/en.json) — it is the same radio
// option, not a missing third command. This test pins the
// two-option radio in the default (tray icon on) state.
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts and adjusts locators, notably
// submenu expansion, which may need hover).
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "../../../../tools/e2e-engine-tauri/src/index.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "..",
  "..",
  "..",
  "..",
);
const SAMPLE = join(
  PROJECT_ROOT,
  "apps/desktop/e2e/fixtures/sample-workspace",
);

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    const root = join(
      PROJECT_ROOT,
      ".tmp",
      "bugbash",
      `bd-tb1-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash TB1 Window submenu radio", () => {
  test(
    "Window submenu is the two-option close-behaviour radio",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("button", "Menu").tap();
      const windowItem = screen.getByRole("menuitem", /^Window/);
      await expect(windowItem).toBeVisible();
      await windowItem.hover();

      await expect(
        screen.getByRole("menuitemradio", /minimize to tray/i),
      ).toBeVisible();
      await expect(
        screen.getByRole("menuitemradio", /quit app/i),
      ).toBeVisible();
    },
  );
});
