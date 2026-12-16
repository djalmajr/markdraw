// Bugbash TB4 (toolbar-menu-and-native-menu explore triage, 2026-12-16,
// phase 1 static): while Split editor stayed pressed, clicking
// "Show line numbers" re-enabled the Edit tab (Edit selected) and
// brought back the status bar. Verdict: NOT a defect — model
// misreading of the active-pane model. Split opens a new empty
// pane and activates it (splitFromActive in
// packages/ui/src/composables/create-pane-manager.ts), so the
// banner tabs (supportsEdit/supportsPreview read the ACTIVE pane
// in packages/ui/src/components/app-shell.tsx) disable and the
// footer (active pane's file) disappears. Any mousedown in the
// first pane re-activates it (PaneView onMouseDown ->
// setActivePane in app-shell.tsx) — the line-numbers toggle lives
// in pane 1's editor toolbar, so clicking it activates pane 1:
// tabs and footer follow the active pane, while Split stays
// pressed because two panes still exist. Each surface is correct
// under the active-pane model. This test pins that model.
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
      `bd-tb4-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash TB4 split pane activation", () => {
  test(
    "clicking in the first split pane reactivates it (tabs + footer follow, split stays pressed)",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").tap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();
      await screen.getByRole("tab", "Edit").tap();

      await screen.getByRole("button", /split editor/i).tap();
      // The new empty pane is active: banner tabs disable.
      await expect(screen.getByRole("tab", "Edit")).toBeDisabled();

      // The mousedown that reaches pane 1's line-numbers toggle
      // activates pane 1 (PaneView onMouseDown) before the click.
      await screen.getByRole("button", /show line numbers/i).tap();

      await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
      await expect(screen.getByText(/^\d+ words?$/)).toBeVisible();
      await expect(
        screen.getByRole("button", { name: /split editor/i, pressed: true }),
      ).toBeVisible();
    },
  );
});
