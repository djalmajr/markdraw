// Bugbash QO0 (quick-open-file explore triage, 2026-12-16,
// phase 1 static): with an empty query the intro.adoc row's
// meta suffix read "partials" (its folder); after typing "s"
// the same row's suffix became "partials/intro.adoc",
// duplicating the file name already shown as the row title,
// while sibling rows kept folder-only suffixes. Verdict: app
// defect (low, display). renderRowMeta switches representation
// on HOW the match landed (packages/ui/src/components/
// quick-open.tsx:96): a path match (pathPositions non-empty,
// :98) renders the FULL file.path including the basename,
// while a name match or empty query renders parentDir only
// (:107). "s" misses intro.adoc's basename (no "s") but hits
// its path ("partials"), so the same row flips format by
// query. Expected failure until the meta format is stable
// across match kinds (folder-only, or full path consistently).
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts and adjusts locators; the
// meta is read in the DOM because <mark> chunks split the row
// text for semantic locators).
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
      `tg-qo0-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

const READ_INTRO_META =
  `(() => { const rows = Array.prototype.slice.call(document.querySelectorAll('.quick-open-row')); const row = rows.find((r) => (r.querySelector('.quick-open-row-name')?.textContent || '').includes('intro.adoc')); if (!row) return ''; const meta = row.querySelector('.quick-open-row-meta'); return meta ? meta.textContent : ''; })()`;

describe("bugbash QO0 Quick Open row path suffix", () => {
  test(
    "the intro.adoc meta suffix stays folder-only when the query matches its path",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "QO0 app defect: renderRowMeta prints the full file.path (basename included) for path matches but parentDir only otherwise (quick-open.tsx:98), so the suffix duplicates the row title for path hits",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.press("Control+p");
      const input = screen.getByRole("combobox");
      await expect(input).toBeVisible();

      // Empty query: folder-only suffix (the stable baseline).
      await expect
        .poll(async () => String(await tauri.evalJs(READ_INTRO_META)), {
          timeout: 10_000,
        })
        .toContain("partials");

      // "s" hits the path ("partials") but not the basename.
      await input.fill("s");
      await expect
        .poll(async () => String(await tauri.evalJs(READ_INTRO_META)), {
          timeout: 10_000,
        })
        .not.toContain("intro.adoc");
    },
  );
});
