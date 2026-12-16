// Bugbash ST2 (settings-sections-tour explore triage,
// 2026-12-16, phase 1 static): Settings always reopened on the
// "AI assistant" tab instead of the last visited section.
// Verdict: app defect (low). SettingsDialog holds the section
// in a component-local signal initialized from
// props.initialSection ?? "ai" (packages/ui/src/components/
// settings-dialog.tsx) and the caller never passes a remembered
// section, so every mount (the dialog mounts on open) resets
// to the first nav item; no persistence exists on this path.
// Fixed (MRK-86, 2026-12-16): the dialog now persists the last visited
// section in the app's preference storage (localStorage key
// "markdraw-settings-last-section", packages/ui/src/components/
// settings-dialog.tsx) and re-initializes the section signal from it on
// every mount; a first open or an unknown stored value falls back to the
// "AI assistant" section.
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
      `tf-st2-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash ST2 settings reopen tab", () => {
  test(
    "reopening Settings returns to the last visited section",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("button", "Menu").tap();
      await screen.getByRole("menuitem", /settings/i).tap();
      await screen.getByRole("tab", /keybindings/i).tap();
      await screen.getByRole("alertdialog").press("Escape");

      await screen.getByRole("button", "Menu").tap();
      await screen.getByRole("menuitem", /settings/i).tap();
      await expect(screen.getByRole("tab", /keybindings/i)).toBeSelected();
    },
  );
});
