// Bugbash F12 (edit-save-document explore triage, 2026-12-16, phase 1
// static): scratch-note.md's counter read "31 words" for a ~15-word
// one-line document, lagged typing, and jumped 21 → 31 on a mode
// switch with no edit. Verdict: app defect, mechanism proven
// statically. The counter counts the rendered HTML when present
// (packages/ui/src/composables/create-app-state.ts, readingMetrics),
// and markdown conversion prepends a TOC block that duplicates every
// heading plus a "Table of Contents" title
// (packages/core/src/markdown.ts, buildTocHtml + `tocHtml + bodyHtml`);
// computeReadingMetricsFromHtml (packages/core/src/reading-metrics.ts)
// never strips it. Measured on the fixture: notes.md counts 33 words
// from its HTML but 24 from the body alone — the explore's initial
// "33 words" exactly. The mode-switch jump is the raw→HTML source
// switch when the conversion lands. Expected failure until the TOC
// block is excluded from the count.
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
      `esd-f12-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash F12 word counter vs TOC", () => {
  test(
    "the status-bar counter counts the document body, not the generated TOC",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "F12 app defect: word counter counts rendered HTML including the prepended TOC block (notes.md reads 33 words; body alone is 24)",
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").tap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();

      // notes.md body: "Sample notes" + intro sentence + two section
      // headings + Section A sentence = 24 words (code block excluded).
      await expect(screen.getByText(/^\d+ words$/)).toHaveText("24 words");
    },
  );
});
