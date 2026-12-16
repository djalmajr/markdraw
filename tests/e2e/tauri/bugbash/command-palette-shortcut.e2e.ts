// Bugbash CP-0 (command-palette-run explore triage, 2026-12-16,
// phase 1 static): no command palette was reachable by pointer —
// no palette entry in any menu, and the run's only routes failed:
// the engine refused Ctrl+Shift+P ("modifier combinations other
// than Ctrl/Cmd+A and Shift+key are not emulated") and F1 did
// nothing. Verdict: ENGINE ARTIFACT (at run time), not an app
// defect. The palette exists and is shortcut-first by design:
// Ctrl+Shift+P is catalogued (packages/core/src/keyboard-shortcuts.ts:83)
// and its handler preventDefaults and opens the palette
// (apps/desktop/src/app.tsx:3464); the banner Menu intentionally
// carries only menu-first actions (same precedent as FIF-1
// search-in-files). F1 has no binding, so doing nothing is
// correct. The engine now dispatches a claimed Ctrl/Cmd(+Shift)
// combination (tools/e2e-engine-tauri/src/perform.ts:521), which
// is the shape of the app's window keydown handler. This draft
// pins the reachable flow end-to-end for phase 2.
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
      `trie-palette-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash CP-0 command palette via shortcut", () => {
  test(
    "Ctrl+Shift+P opens the command palette",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("guide.adoc").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();

      // The engine dispatches the combination to the app's window
      // shortcut handler (claimed via preventDefault there).
      await nav.press("Control+Shift+p");

      await expect(screen.getByPlaceholder("Type a command…")).toBeVisible();
    },
  );
});
