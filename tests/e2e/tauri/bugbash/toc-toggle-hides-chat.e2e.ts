// Bugbash F5 (edit-save-document explore triage, 2026-12-16, phase 1
// static): the Preview toolbar button "Toggle table of contents"
// only hid/showed the whole right panel (whose default tab is the AI
// chat); no table of contents ever appeared. Verdict: app defect
// (label/behaviour mismatch, low). The toggle drives `tocVisible`
// panel visibility (packages/ui/src/components/app-shell.tsx,
// onToggleToc → setTocVisible; packages/ui/src/components/
// toc-panel.tsx keeps the TOC pane mounted but hidden unless the
// Outline tab is active, and the chat is the default tab), while the
// accessible name still promises a table of contents
// (packages/i18n/messages/en.json, toolbar_toggle_toc). The
// 2026-12-15 usability run already flagged the same mismatch.
// Fixed (MRK-80, 2026-12-16): "Toggle table of contents" now fronts the
// Outline tab and shows the right panel (toggleTocPanel in
// packages/ui/src/components/app-shell.tsx, routed through the toolbar
// button and the native menu alike); when the Outline tab is already
// fronted, the command hides the panel.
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
      `esd-f5-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash F5 Toggle table of contents", () => {
  test(
    "the TOC toggle shows the document's table of contents",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("guide.adoc").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();

      await screen.getByRole("button", /toggle table of contents/i).tap();

      // Correct behaviour: a visible TOC pane lists the headings.
      await expect(
        screen.getByRole("tabpanel").filter({ hasText: "First section" }),
      ).toBeVisible();
    },
  );
});
