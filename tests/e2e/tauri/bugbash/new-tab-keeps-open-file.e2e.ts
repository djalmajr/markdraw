// Bugbash Close-17 + Split-1 (close-and-reopen-tab and
// split-panes explore triages, 2026-12-16, phase 1 static):
// Close-17 — pressing "New Tab" replaced the open README.md tab
// with a scratch tab (reproduced twice: also with two notes.md
// tabs), losing the open document from the strip. Split-1 —
// "New Tab" in the split created a blank tab whose pane listed
// no nodes at all (no empty-state prompt), with mode tabs
// disabled and the status bar gone. Verdict: UNDECIDABLE
// statically for Close-17, likely model misreading for most of
// Split-1. handleNewTab snapshots the active tab and openTabs
// the scratch beside it (apps/desktop/src/app.tsx:3287,
// openTab splice-after-active in create-tab-store.ts) — the code
// path ADDS, which contradicts the run's twice-reproduced
// replacement; something runtime (or a truncated tree read) must
// explain it, and only the app run decides. Split-1's disabled
// tabs/status loss is the pinned active-pane model (TB4: the
// new scratch pane is active and empty); its blank content area
// is the open question. Drafts are fail-marked on the correct
// behavior (file tab kept; empty state shown) — a phase-2 pass
// unmarks them as pins, a failure reproduces the defect.
// Phase 2 (2026-12-16) DECIDED — not defects, both pins:
// Close-17 passed on the app (scratch added beside README.md,
// run 2 UNEXPECTED_PASS; the explore's twice-seen replacement
// does not reproduce on current code), and Split-1 passed once
// the setup pressed the strip's New Tab button (the empty pane 2
// renders no tab strip of its own) — its prompt reads in the
// tree; the original "no nodes at all" was a misread.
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
      `trie-newtab-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

const TAB_NAMES_JS = `JSON.stringify(Array.prototype.slice.call(document.querySelectorAll('.tab-bar-item-name')).map(function (n) { return (n.textContent || '').trim(); }))`;

describe("bugbash Close-17/Split-1 New Tab button", () => {
  test(
    "New Tab adds a scratch tab beside the open file tab instead of replacing it",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("README.md").tap();
      await expect(
        screen.getByRole("heading", "Sample workspace"),
      ).toBeVisible();

      await screen.getByRole("button", { name: "New Tab" }).tap();

      const names = JSON.parse(
        String(await tauri.evalJs(TAB_NAMES_JS)),
      ) as string[];
      expect(names).toContain("README.md");
      expect(names).toContain("New Tab");
    },
  );

  test(
    "New Tab in the split pane shows the Select a file prompt in that pane",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("guide.adoc").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();

      await screen.getByRole("button", /split editor/i).tap();
      // The empty pane 2 renders no tab strip at all (run 2 screen:
      // no .tab-bar-new inside it), so there is no pane-2 + button
      // to press. The strip's New Tab button acts on the ACTIVE
      // pane, which the split just made pane 2 — press that one.
      await screen.getByRole("button", { name: "New Tab" }).tap();

      await expect(screen.getByText("Select a file")).toBeVisible();
    },
  );
});
