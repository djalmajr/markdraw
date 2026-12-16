// Bugbash CP-5 (command-palette-run explore triage, 2026-12-16,
// phase 1 static): sidebar "Filter files…" with "GUIS" found
// nothing though guide.adoc exists, while lowercase "gui"
// narrowed to it — read by the run as case-sensitive filtering.
// Verdict: NOT a defect (model misreading of its own query). The
// filter is case-insensitive by code: the query is lowercased
// (packages/ui/src/components/file-tree.tsx:105) and both dir and
// file names are matched lowercased (:113, :122). But "guis" is
// not a substring of "guide.adoc" at ANY case (g-u-i-s vs
// g-u-i-d…), so "GUIS" correctly finds nothing; the same run's
// CP-13 finding independently observed "GUIDE"/"Guide"/"guide"
// all keeping guide.adoc listed. This draft pins both halves:
// the case-insensitive match that does exist, and the non-match
// of the run's literal query.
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
      `trie-filter-case-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash CP-5 sidebar filter case handling", () => {
  test(
    "GUIDE matches guide.adoc (case-insensitive); GUIS does not (not a substring)",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      const filter = screen.getByRole("textbox", /filtrar|filter/i);

      await filter.fill("GUIDE");
      await expect(nav.getByText("guide.adoc")).toBeVisible();

      await filter.fill("GUIS");
      await expect(nav.getByText("guide.adoc")).toBeHidden();
      await expect(screen.getByText(/no supported files found/i)).toBeVisible();
    },
  );
});
