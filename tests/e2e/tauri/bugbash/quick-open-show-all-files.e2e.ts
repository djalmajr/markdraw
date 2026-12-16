// Bugbash QO4 (quick-open-file explore triage, 2026-12-16,
// phase 1 static; setup fixed in fix round 1, review F2):
// with the tree's "Show All Files" switched OFF, the sidebar
// no longer listed the sample.* rows under media/ in the
// explore run, yet Quick Open (Ctrl+P) still listed all 14
// files including the nine media rows, with no message.
// Verdict:
// app defect (low) — the pref is a persisted, workspace-wide
// visibility setting (showAllFiles signal + storage effect,
// packages/ui/src/composables/create-app-state.ts), but the
// palette's file source never reads it: quickOpenFiles is
// just flattenWorkspace(s.rootsList()) while the overlay is
// open (packages/ui/src/components/app-shell.tsx:517), and
// the tree applies the same pref through visiblePaths
// (file-tree.tsx typeAllowed). A user who hides files from
// the workspace reasonably expects the file finder to agree.
// Phase 2/produto note: if "Quick Open searches everything"
// is the intended product rule, this draft flips to a plain
// pin of the current listing instead of being fixed. Resolved by
// MRK-96 (Q5): the owner decided Quick Open honours the pref —
// quickOpenFiles now filters through the tree's shared typeAllowed
// predicate (packages/core/src/file-type-visibility.ts), so hidden
// files leave Ctrl+P too.
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts and adjusts locators; the
// toggle uses the menuitem row tap, the known workaround for
// the dead switch control itself, F11 tree-options-switches).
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
      `tg-qo4-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash QO4 Quick Open vs Show All Files off", () => {
  test(
    "with Show All Files off, Quick Open does not list the hidden media files",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");

      // Setup (discriminating in both regimes): expand media so
      // a sample.* child row is listed, then switch "Show All
      // Files" off via its menuitem row (the switch control
      // itself is F11's dead-control defect) and assert the
      // CHILD row hides. The media folder row itself may stay
      // visible as an empty row — showAllDirs defaults on and
      // the walk admits a directory when showAllDirs ||
      // childrenVisible (file-tree.tsx:111-114), while the
      // sample.* children fail typeAllowed (file-tree.tsx:121)
      // — so the folder row is deliberately not asserted.
      await nav.getByText("media").doubleTap();
      await expect(nav.getByText("sample.png")).toBeVisible();

      const treeOptions = screen.getByRole("button", /tree options/i);
      await treeOptions.tap();
      await screen
        .getByRole("menuitem")
        .filter({ hasText: /show all files/i })
        .tap();
      await treeOptions.tap();
      await expect(nav.getByText("sample.png")).toBeHidden();

      await nav.press("Control+p");
      await expect(screen.getByRole("combobox")).toBeVisible();

      await expect
        .poll(async () => String(await tauri.evalJs(READ_ROWS_TEXT)), {
          timeout: 10_000,
        })
        .not.toContain("sample.png");
    },
  );
});
