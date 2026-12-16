// Bugbash AE7 (ai-empty-states explore triage, 2026-12-16,
// phase 1 static): after removing the active file's context chip
// ("Remove from context" on the README.md chip) with README.md
// still open, clicking README.md again in the tree did not bring
// the chip back; it only returned after opening a different file
// and coming back. Verdict: app defect (low). The chip is the
// active-document chip: activeFileContext returns null while
// activeFileContextDismissed is set (packages/ui/src/composables/
// create-app-state.ts:663, :669), dismissActiveFileContext sets
// it (:741), and the ONLY reset is an effect on selectedFile's
// path — "re-show the active-file chip on a file switch" (:677).
// Re-clicking the already-open file is not a switch (same path),
// so no reset fires and the file silently stays out of context
// until the user switches away and back. The explicit tree-menu
// "Add to chat" path is not a substitute: it adds an explicit
// item on top of the active chip (duplicate-chip cause AT4).
// Expected failure until re-selecting the dismissed file (or an
// explicit re-add gesture) clears the dismissal.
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
      `tg-ae7-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash AE7 re-adding a dismissed context chip", () => {
  test(
    "dismissing the active-file chip, then re-clicking the same file in the tree, brings the chip back",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "AE7 app defect: activeFileContextDismissed resets only on a selectedFile path change (create-app-state.ts:677), so re-clicking the already-open file never re-adds its chip",
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("README.md").tap();
      await expect(
        screen.getByRole("button", /remove from context/i),
      ).toBeVisible();

      // Dismiss the active-file chip (the only chip in play).
      await screen.getByRole("button", /remove from context/i).tap();
      await expect(
        screen.getByRole("button", /remove from context/i),
      ).toHaveCount(0);

      // Re-select the same, still-open file in the tree.
      await nav.getByText("README.md").tap();

      // Correct behaviour: the chip is back in context.
      await expect(
        screen.getByRole("button", /remove from context/i),
      ).toBeVisible();
    },
  );
});
