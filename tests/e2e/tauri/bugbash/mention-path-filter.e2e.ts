// Bugbash AT2 (ai-attachments-and-context explore triage,
// 2026-12-16, phase 1 static): typing "@media/" filtered the
// mention list down to the folder entry only, hiding every file
// whose displayed path hint starts with "media/". Verdict: app
// defect (filter), with the drill-down half not a defect.
// fileMatches (packages/ui/src/components/ai-panel.tsx) filters
// by entry label only (`f.label.toLowerCase().includes(ql)`), so
// a path-shaped query matches only the folder entry whose label
// carries the trailing slash — the path hints the rows display
// ("media/sample.png") are never searched. Folder selection
// itself is by design: it inserts the "@media/ " token and the
// host attaches a subtree listing (addFileMention "dir" branch
// in apps/desktop/src/app.tsx; unit test "offers folders … with
// a trailing slash" in ai-panel.vtest.tsx) — no drill-down list
// exists to ask for — fixed by MRK-67: the mention filter also matches
// each row's relative path.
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
      `tf-at2-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash AT2 mention path filter", () => {
  test(
    "query '@media/' also lists the files under media/ (path match)",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      // No document is opened in this test, so the placeholder is the
      // state-aware no-document wording (MRK-56) — match any of the three
      // composer wordings instead of the old static string.
      await screen.getByPlaceholder(/ask about|ask anything/i).fill("@media/");
      await expect(screen.getByRole("button", /sample\.png/)).toBeVisible();
    },
  );
});
