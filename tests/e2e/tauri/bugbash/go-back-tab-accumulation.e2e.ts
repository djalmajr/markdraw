// Bugbash TB2 (toolbar-menu-and-native-menu explore triage, 2026-12-16,
// phase 1 static): opening a file replaced the single tab, but
// Go back appended a tab, so the strip grew as history moved
// (README.md tab stayed while notes.md returned). Verdict: app
// defect. Tree opens recycle the one preview slot
// (loadInActiveTab in packages/ui/src/composables/
// create-tab-store.ts), but history navigation opens a *pinned*
// tab whenever the target is not currently in a tab
// (navigateToStackEntry in apps/desktop/src/lib/navigation.ts
// calls onOpenHistoryTab, wired in apps/desktop/src/app.tsx to
// openFile(entry, rootId, true, false) — pinned, no history
// push). Every back/forward to a recycled-away file therefore
// adds a permanent tab instead of activating/recycling, and the
// strip grows without bound. Fixed by MRK-71: navigateToStackEntry
// (apps/desktop/src/lib/navigation.ts) now shows a target that is not
// in a tab through the tree-open preview surface (onOpenFile, preview,
// no history push) instead of a pinned tab.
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
      `bd-tb2-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

// Scope file-name button assertions to the tab, not the tree row with the
// same accessible name. The tab contains its own Close Tab button.
const tabButton = (screen: TestFixtures["screen"], name: string) =>
  screen
    .getByRole("button", name)
    .filter({ has: screen.getByRole("button", "Close Tab") });

describe("bugbash TB2 Go back tab accumulation", () => {
  test(
    "Go back returns to the previous file without appending a tab",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").tap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();
      await nav.getByText("README.md").tap();
      await expect(
        screen.getByRole("heading", "Sample workspace"),
      ).toBeVisible();
      // Single-click opens recycle the preview slot: one tab.
      await expect(tabButton(screen, "README.md")).toHaveCount(1);
      await expect(tabButton(screen, "notes.md")).toHaveCount(0);

      await screen.getByRole("button", /go back/i).tap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();

      // Correct behaviour: back navigation reuses the tab surface;
      // the README.md tab does not survive as an extra pinned tab.
      await expect(tabButton(screen, "README.md")).toHaveCount(0);
      await expect(tabButton(screen, "notes.md")).toHaveCount(1);
    },
  );
});
