// Bugbash TB7 (toolbar-menu-and-native-menu explore triage, 2026-12-16,
// phase 1 static): the Settings dialog's only dismiss control was
// labelled "Reject". Verdict: app defect (label). The close (X)
// button's aria-label reuses the inline-AI key ai_inline_reject
// ("Reject", packages/ui/src/components/settings-dialog.tsx) —
// the same message id the AI diff's Reject action uses — instead
// of a close label; a fitting "Close" key already exists
// (about_close in packages/i18n/messages/en.json, used by the
// legacy AboutDialog's identical X button). Expected failure
// until the settings close button carries a Close name.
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
      `bd-tb7-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash TB7 settings close label", () => {
  test(
    "the Settings dialog dismiss button is named Close, not Reject",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "TB7 app defect (low): Settings close (X) button aria-label reuses ai_inline_reject, so its only dismiss control reads 'Reject'",
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("button", "Menu").tap();
      await screen.getByRole("menuitem", /settings/i).tap();
      await expect(screen.getByRole("alertdialog")).toBeVisible();

      // Scoped to the dialog: the window frame and the right-panel tabs
      // render their own "Close" buttons behind it.
      await expect(
        screen.getByRole("alertdialog").getByRole("button", /close/i),
      ).toBeVisible();
    },
  );
});
