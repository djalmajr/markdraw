// Bugbash QO1 (quick-open-file explore triage, 2026-12-16,
// phase 1 static): typing uppercase "GUIDE" in Quick Open showed
// "No matches" although guide.adoc exists and the lowercase
// query found it. Verdict: app defect (low). fuzzyFilter runs
// both fzf passes with casing: "smart-case" (packages/core/
// src/fuzzy.ts:63 and :75): under smart-case an all-uppercase
// query becomes case-SENSITIVE, so "GUIDE" cannot match
// "guide.adoc". The sidebar filter on the same workspace is
// fully case-insensitive (query and names lowercased,
// packages/ui/src/components/file-tree.tsx:105), so the two
// file finders disagree on caps-lock input — the common way a
// user types an uppercase query by accident. The unit contract
// pins only the lowercase direction ("smart-case: a lowercase
// query matches a mixed-case basename", fuzzy.test.ts), not
// this exclusion. Expected failure until Quick Open matching
// is case-insensitive for uppercase queries too.
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts and adjusts locators; rows
// are read in the DOM because <mark> chunks split row text).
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
      `tg-qo1-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

const READ_ROWS_TEXT =
  `(() => { const rows = document.querySelectorAll('.quick-open-row'); return Array.prototype.map.call(rows, (r) => r.textContent || '').join('\\n'); })()`;

describe("bugbash QO1 Quick Open uppercase query", () => {
  test(
    "an uppercase query still lists guide.adoc",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "QO1 app defect: fuzzyFilter's fzf smart-case (fuzzy.ts:63, :75) makes an all-uppercase query case-sensitive, so GUIDE finds nothing while the sidebar filter is case-insensitive (file-tree.tsx:105)",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.press("Control+p");
      const input = screen.getByRole("combobox");
      await expect(input).toBeVisible();

      await input.fill("GUIDE");
      await expect
        .poll(async () => String(await tauri.evalJs(READ_ROWS_TEXT)), {
          timeout: 10_000,
        })
        .toContain("guide.adoc");
    },
  );
});
