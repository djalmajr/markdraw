// Bugbash TB8 (toolbar-menu-and-native-menu explore triage, 2026-12-16,
// phase 1 static): the toolbar Menu says "Settings" (Ctrl+,) but
// the Keybindings tab lists the same command as "Open Settings",
// and it catalogues no entries for several toolbar buttons.
// Verdict: split. The label mismatch is an app defect (low,
// consistency — same class as the workspace-menu shortcut-hints
// draft from the edit-save triage): menu_settings ("Settings")
// and shortcut_app_settings ("Open Settings") are two i18n keys
// for one command (packages/i18n/messages/en.json). The missing
// entries are NOT a defect: the Keybindings tab lists only the
// remappable-shortcuts catalog (SHORTCUTS minus NON_REMAPPABLE
// in packages/ui/src/components/settings-dialog.tsx), and buttons
// without a shortcut (Go back, toggles, Undo) correctly have no
// row. Expected failure until the keybindings entry uses the
// menu's label for the command.
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts and adjusts locators).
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
      `bd-tb8-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash TB8 settings keybindings label", () => {
  test(
    "the Keybindings entry for the settings command matches the Menu label",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "TB8 app defect (low): the same Ctrl+, command is 'Settings' in the toolbar Menu but 'Open Settings' in the Keybindings tab (two i18n keys, one command)",
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("button", "Menu").tap();
      await expect(screen.getByRole("menuitem", /^Settings/)).toBeVisible();
      await screen.getByRole("menuitem", /^Settings/).tap();
      await expect(screen.getByRole("alertdialog")).toBeVisible();

      await screen.getByRole("tab", /keybindings/i).tap();
      // Correct behaviour: the entry carries the Menu's label for
      // the command, so the divergent "Open Settings" row is gone.
      await expect(screen.getByText("Open Settings")).toBeHidden();
    },
  );
});
