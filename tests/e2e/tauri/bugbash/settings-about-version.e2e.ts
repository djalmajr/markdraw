// Bugbash AB1 (about-and-updates explore triage, 2026-12-16,
// phase 1 static): no "About Markdraw" entry exists in the
// toolbar overflow menu, so version looked unreachable. Verdict:
// NOT a defect — intended relocation. About moved into the
// Settings dialog with the other informational sections
// (toolbar.tsx in packages/ui/src/components: "About moved into
// the Settings dialog (their own sections)"), and the version is
// reachable there (Settings -> About shows "Markdraw v<version>",
// sourced from appVersion in settings-dialog.tsx) as well as via
// the palette's Help: About command (help.about in
// apps/desktop/src/app.tsx). The charter's toolbar-menu
// expectation predates that move. This test pins the reachable
// surface: Menu -> Settings -> About states the version.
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
      `bd-ab1-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash AB1 version reachable in Settings About", () => {
  test(
    "Menu -> Settings -> About states the app version",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("button", "Menu").tap();
      await screen.getByRole("menuitem", /settings/i).tap();
      await expect(screen.getByRole("alertdialog")).toBeVisible();

      await screen.getByRole("tab", /about/i).tap();
      await expect(screen.getByText(/Markdraw v[\d.]/)).toBeVisible();
    },
  );
});
