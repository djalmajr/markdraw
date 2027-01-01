// Bugbash F1 (stage C2 triage): with no document open, the empty editor
// pane said "Choose an .adoc file from the sidebar to preview it.", but
// the sidebar also lists and opens .md files (notes.md, README.md).
// Verdict: app defect (copy) — the hint was the .adoc-era text
// (packages/ui/src/components/empty-state.tsx, i18n
// `empty_select_file_hint`). Fixed (MRK-50): the hint speaks of any
// document; the expected failure came off and what it checks stayed.
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";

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

// Each test runs against a throwaway copy of the sample workspace under
// .tmp/ (created and removed by this fixture), never the tracked
// fixture, so bugbash mutations cannot dirty `apps/desktop/e2e/fixtures`.
const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    const root = join(
      PROJECT_ROOT,
      ".tmp",
      "bugbash",
      `f1-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash F1 empty-pane hint", () => {
  test(
    "empty editor pane does not claim only .adoc files can be chosen",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      // No document is open: the empty pane is showing.
      await expect(screen.getByText("Select a file")).toBeVisible();
      // The hint must not restrict the choice to .adoc files when the
      // sidebar lists .md/.adoc/media supported by the same pane.
      await expect(
        screen.getByText(/Choose an \.adoc file from the sidebar/),
      ).toBeHidden();
    },
  );
});
