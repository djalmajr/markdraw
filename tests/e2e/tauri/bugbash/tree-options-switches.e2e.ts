// Bugbash F11 (edit-save-document explore triage, 2026-12-16), MRK-79: a tap on
// the switch next to "Show Hidden" / "Show All Folders" in Tree options did
// nothing; only the row label toggled. The switch takes the click from the menu
// item around it, and had no handler of its own. It changes the setting now,
// and the item still does it for a click on the label and for the keys
// (packages/ui/src/components/file-tree.tsx, TreeOption).
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { settled } from "../support/settled.ts";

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
        // Once: a second change would put it back.
        expect(await settled(() => rowSwitch.isChecked())).toBe(false);
        // The label puts it back for the next row.
        await screen.getByRole("menuitem").filter({ hasText: label }).tap();
        await expect(rowSwitch).toBeChecked({ checked: true });
      }
    },
  );
});
