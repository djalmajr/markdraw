// Bugbash OM1 (open-media-and-diagram-files explore triage, 2026-12-16,
// phase 1 static): media/sample.pdf showed "Unable to display
// sample.pdf" (with a contradictory "1 page" count) instead of an
// embedded PDF. Verdict: app defect at explore time, corrected at
// this baseline. The workspace copy lives under a dot path (.tmp/...),
// so the viewer takes the blob route (routeMediaAsset in
// apps/desktop/src/lib/media-asset.ts); the old code handed that
// blob: URL to pdf.js's worker fetch, which WebKitGTK answers with
// status 0. Baseline commit fb1c276 fetches the bytes on the main
// thread instead (packages/ui/src/components/media-viewer.tsx,
// `fetch(src)` before `getDocument({ data })`), pinned by the unit
// regression "loads a blob PDF from fetched bytes, not its URL" in
// media-viewer.vtest.tsx. This draft proves the fix on the real
// WebKitGTK webview, which the unit mock cannot.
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
      `bd-om1-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash OM1 sample.pdf displays", () => {
  test(
    "sample.pdf renders in the embedded PDF viewer, not 'Unable to display'",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("media").doubleTap();
      await nav.getByText("sample.pdf").tap();

      await expect(screen.getByText(/1 page/)).toBeVisible();
      await expect(
        screen.getByText(/Unable to display sample\.pdf/),
      ).toBeHidden();
    },
  );
});
