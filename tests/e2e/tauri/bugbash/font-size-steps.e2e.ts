// Bugbash PV-9 (preview-modes-and-find explore triage, 2026-12-16,
// phase 1 static): warning that the preview font-size counter
// moves in uneven steps (28→32→40→48, then −8). Verdict: NOT a
// defect — intended stepped scale. The counter walks the fixed
// FontSizes list [13,14,15,16,18,20,24,28,32,40,48]
// (packages/core/src/font-prefs.ts), one index per press
// (packages/ui/src/components/content-toolbar.tsx,
// increaseFont/decreaseFont ±1 index): small sizes step by 1–2,
// large ones by 4–8, which is exactly the observed sequence.
// This test pins the scale and its endpoints.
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
      `tric-pv9-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash PV-9 font size steps", () => {
  test(
    "the counter walks the FontSizes scale one step per press and stops at 48",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("README.md").tap();
      // Mode tabs stay disabled while the file converts; poll until enabled.
      await expect(screen.getByRole("tab", "Edit & Preview")).toBeEnabled();
      await screen.getByRole("tab", "Edit & Preview").tap();

      const increase = screen.getByRole("button", "Increase font size");
      const decrease = screen.getByRole("button", "Decrease font size");
      await expect(screen.getByText(/^15$/)).toBeVisible();

      // Default 15 → 16 → 18 → 20 → 24 → 28 → 32 → 40 → 48: the
      // gaps grow with size; that is the scale, not a drift.
      for (const size of ["16", "18", "20", "24", "28", "32", "40", "48"]) {
        await increase.tap();
        await expect(screen.getByText(new RegExp(`^${size}$`))).toBeVisible();
      }
      await expect(increase).toBeDisabled();

      await decrease.tap();
      await expect(screen.getByText(/^40$/)).toBeVisible();
    },
  );
});
