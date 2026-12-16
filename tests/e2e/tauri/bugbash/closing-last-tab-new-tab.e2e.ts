// Bugbash OF2/QO8 (open-file-from-tree + quick-open-file explore
// triage, 2026-12-16, phase 1 static): closing the last file tab
// removed the whole tab strip, including the "New Tab" (+)
// button, in both charters. Verdict: app defect (low). The
// TabBar (which owns the New Tab button, packages/ui/src/
// components/tab-bar.tsx:312) is mounted by PaneView only when
// the pane holds at least one tab — <Show when={showEditorTabs
// && pane().tabs.tabs().length > 0}> (packages/ui/src/
// components/pane-view.tsx:474) — so the "+" affordance for
// creating a tab vanishes at exactly zero tabs, the state
// where starting a new tab is the only toolbar gesture left
// (open-from-tree and Ctrl+P still work, but the strip control
// the user just used disappears). Expected failure until the
// strip (or at least its New Tab control) renders in the empty
// state too; rendering it disabled would also pass the
// visibility half only if the fix keeps it visible — phase 2 /
// product decides visible-enabled vs visible-disabled.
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
      `tg-of2-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash OF2/QO8 New Tab after closing the last tab", () => {
  test(
    "closing the only file tab keeps a visible New Tab button",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "OF2/QO8 app defect: PaneView mounts TabBar only when tabs().length > 0 (pane-view.tsx:474), so the New Tab button inside it (tab-bar.tsx:312) disappears with the last tab",
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("guide.adoc").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();
      await expect(screen.getByRole("button", "New Tab")).toBeVisible();

      await screen.getByRole("button", "Close Tab").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeHidden();

      // Zero tabs: the way to start a new tab from the strip must
      // not vanish with the strip.
      await expect(screen.getByRole("button", "New Tab")).toBeVisible();
    },
  );
});
