// Bugbash F11 (edit-save-document explore triage, 2026-12-16, phase 1
// static): tapping the switch next to "Show Hidden" / "Show All
// Folders" in Tree options did nothing (3 attempts each); only the row
// label toggled. Verdict: app defect. Each row is a DropdownMenuItem
// whose onSelect toggles the setting
// (packages/ui/src/components/file-tree.tsx, Tree options items), but
// the nested ui-sdk Switch is rendered controlled (`checked` only, no
// `onChange`) and its press handler preventDefaults
// (packages/ui/node_modules/@ui-sdk/core/dist/foundation/forms/
// toggle-control.js), so a real click on the switch itself neither
// bubbles a select to the menu item nor flips the controlled value.
// Expected failure until the switch is wired (onChange) or clicks on
// it reach the item.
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
      `esd-f11-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash F11 Tree options switches", () => {
  test(
    "the switches themselves toggle their setting (Show Hidden, Show All Folders)",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "F11 app defect: Tree options switches are dead controls; only the row label toggles",
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("button", /tree options/i).tap();

      for (const label of [/show hidden/i, /show all folders/i]) {
        const rowSwitch = screen
          .getByRole("menuitem")
          .filter({ hasText: label })
          .getByRole("switch");
        await expect(rowSwitch).toBeChecked({ checked: true });
        await rowSwitch.tap();
        await expect(rowSwitch).toBeChecked({ checked: false });
        // Restore for the next row (label tap is the known workaround;
        // the assertion above is on the switch tap itself).
        await screen.getByRole("menuitem").filter({ hasText: label }).tap();
        await expect(rowSwitch).toBeChecked({ checked: true });
      }
    },
  );
});
