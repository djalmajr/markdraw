// Bugbash ST6 (settings-sections-tour explore triage,
// 2026-12-16, phase 1 static): Escape closed the "Find in
// preview" bar only while focus was inside its field; after
// clicking into the article, Escape left the bar open.
// Verdict: app defect (low). SearchOverlay's handleKeyDown
// (packages/ui/src/components/search-overlay.tsx) handles
// Escape/Enter and is bound only on the search input
// (onKeyDown={handleKeyDown} on the field) — there is no
// window-level Escape handling for the bar, so once focus
// leaves the field nothing closes it except its Close button.
// Expected failure until Escape dismisses the find bar from
// anywhere in the document view while it is open.
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts and adjusts locators, notably
// the article element Escape is pressed on).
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
      `tf-st6-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash ST6 preview find Escape", () => {
  test(
    "Escape closes the preview find bar after focus leaves the field",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "ST6 app defect: SearchOverlay handles Escape only on its input, so Escape in the article does not close the bar",
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("navigation").getByText("guide.adoc").tap();
      // Mode tabs stay disabled while the file converts; poll until enabled.
      await expect(screen.getByRole("tab", "Preview")).toBeEnabled();
      await screen.getByRole("tab", "Preview").tap();
      await screen.getByRole("button", /find in preview/i).tap();
      const field = screen.getByPlaceholder("Find in page...");
      await field.fill("section");

      // Move focus into the article body (the heading), then Escape:
      // the bar must close even though the field no longer has focus.
      const heading = screen.getByRole("heading", /sample guide/i);
      await heading.tap();
      await heading.press("Escape");

      await expect(field).toHaveCount(0);
    },
  );
});
