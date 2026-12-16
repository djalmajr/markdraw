// Bugbash FIF-1 (find-in-files explore triage, 2026-12-16, phase 1
// static): "Menu has no search-in-files item, so the workspace
// search panel is unreachable" — the explore could not press
// Ctrl+Shift+F (the tauri engine refused every Ctrl/Cmd combination
// except select-all) and read the minimal banner Menu (Open Folder,
// Open Recent, Window, Settings, Check for updates) as proof that
// no workspace search exists. Verdict: ENGINE ARTIFACT, fixed in
// this slice; not an app defect. The feature exists and is
// shortcut-first by design: Ctrl+Shift+F toggles the panel
// (apps/desktop/src/app.tsx, findInFilesVisible + the
// nav.findInFiles catalog command, also in the command palette),
// the panel is FindInFiles (packages/ui/src/components/
// find-in-files.tsx), and the bun spec
// apps/desktop/e2e/specs/palettes.webview.test.ts already proves
// the shortcut on the real app. The banner Menu intentionally
// carries only menu-first actions (toolbar.tsx renderMenu). The
// engine now dispatches a Ctrl/Cmd(+Shift) combination to page
// handlers and reports ok only when a handler claims it
// (preventDefault on keydown) — see
// tools/e2e-engine-tauri/src/perform.ts execPress and its unit
// tests. This test pins the reachable flow end-to-end (phase 2
// runs it on the app; it needs the engine fix above).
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
      `tric-fif1-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash FIF-1 search in files via shortcut", () => {
  test(
    "Ctrl+Shift+F opens the workspace search panel and finds matches",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("guide.adoc").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();

      // The engine dispatches the combination to the app's window
      // shortcut handler (claimed via preventDefault there).
      await nav.press("Control+Shift+f");

      await expect(
        screen.getByRole("dialog", "Search in files…"),
      ).toBeVisible();
      await screen.getByPlaceholder("Search in files…").fill("Sample");
      await expect(screen.getByText(/matches in/)).toBeVisible();
    },
  );
});
