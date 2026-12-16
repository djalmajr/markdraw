// Bugbash QO2 (quick-open-file explore triage, 2026-12-16,
// phase 1 static): the sidebar "Filter files…" with the full
// in-workspace path "media/sample.png" showed "No supported
// files found" although that exact file was open in a tab and
// the Quick Open palette finds it by the same query. Verdict:
// app defect (low). The visible-paths walk matches the search
// against entry.name only (packages/ui/src/components/
// file-tree.tsx:105 lowercases the query; :113 dir name and
// :122 file name are the only haystacks), so a query containing
// "/" can never be a substring of a basename — every path query
// filters the whole tree away. Quick Open's path pass
// (packages/core/src/fuzzy.ts, path Fzf) already treats paths
// as searchable, so the two finders disagree. Expected failure
// until the sidebar filter also matches the in-workspace path
// (or at least its basename portion).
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
      `tg-qo2-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash QO2 sidebar filter by path", () => {
  test(
    "filtering by the full path media/sample.png keeps sample.png listed",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "QO2 app defect: the sidebar filter matches entry.name only (file-tree.tsx:113, :122), so a path query containing '/' matches nothing and the tree reports no supported files",
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      const filter = screen.getByRole("textbox", /filtrar|filter/i);

      await filter.fill("media/sample.png");
      await expect(nav.getByText("sample.png")).toBeVisible();
    },
  );
});
