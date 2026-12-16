// Bugbash AB2 (about-and-updates explore triage, 2026-12-16,
// phase 1 static): Settings -> About shows the version but no
// commit string anywhere. Verdict: app defect (low, missing
// wiring). The legacy About surface was designed to carry the
// commit: AboutDialogProps.commit is documented "Optional commit
// short SHA injected at build time" and renders a Commit row
// when present (packages/ui/src/components/about-dialog.tsx) —
// but no caller passes it (apps/desktop/src/app.tsx wires only
// aboutVersion into AppShell, whose AboutDialog gets
// commit={aboutCommit} undefined) and no build step injects one
// (no commit define in the desktop vite config or CI), while the
// Settings About section renders version only
// (settings-dialog.tsx, appVersion). So no About surface can ever
// show the commit the design promised.
// Fixed (MRK-89, 2026-12-16): the desktop vite config
// (apps/desktop/vite.config.ts) injects the short git SHA at build time as
// import.meta.env.__MARKDRAW_BUILD_COMMIT__ (no SHA — git missing or no
// .git — leaves the key undefined and the row unrendered), app.tsx passes
// it as aboutCommit (AboutDialog already rendered the row) and the
// Settings > About section renders the same commit (settings-dialog.tsx).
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
      `bd-ab2-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash AB2 About commit", () => {
  test(
    "Settings -> About states the build commit alongside the version",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("button", "Menu").tap();
      await screen.getByRole("menuitem", /settings/i).tap();
      await expect(screen.getByRole("alertdialog")).toBeVisible();

      await screen.getByRole("tab", /about/i).tap();
      await expect(screen.getByText(/Markdraw v[\d.]/)).toBeVisible();
      await expect(screen.getByText(/commit/i)).toBeVisible();
    },
  );
});
