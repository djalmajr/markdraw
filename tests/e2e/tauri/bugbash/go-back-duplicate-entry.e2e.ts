// Bugbash F14 (edit-save-document explore triage, 2026-12-16, phase 1
// static): after re-clicking the already-open file in the tree, the
// first "Go back" click navigated nowhere (only Go forward flipped);
// a second click was needed. Verdict: app defect.
// pushNavHistory (packages/ui/src/composables/create-app-state.ts)
// unconditionally pushes the opened entry — no dedupe against the
// current stack top — and tree opens push history even when the file
// is already open (apps/desktop/src/lib/file-loader.ts), so the
// re-click plants a duplicate entry that Go back lands on.
// Expected failure until duplicate consecutive entries are not pushed.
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
      `esd-f14-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash F14 Go back after tree re-click", () => {
  test(
    "re-clicking the open file does not consume the next Go back",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "F14 app defect: re-clicking the already-open file pushes a duplicate nav-history entry, so the first Go back is a no-op",
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");

      await nav.getByText("guide.adoc").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();
      await nav.getByText("notes.md").tap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();

      // Re-click the already-open file, then a single Go back must
      // land on guide.adoc.
      await nav.getByText("notes.md").tap();
      await screen.getByRole("button", /go back/i).tap();

      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();
    },
  );
});
