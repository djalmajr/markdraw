// Bugbash Split-11 + Split-12 (split-panes explore triage,
// 2026-12-16, phase 1 static): Split-12 — the first click on
// pane 2's tab after focusing pane 1 was ignored (only the
// second click switched pane 2's editor; reproduced 3x).
// Split-11 — clicking pane 1's notes.md tab swapped pane 2's
// editor to pane 1's document while pane 2's strip still
// labelled guide.adoc active. Verdict: app defect (one cause).
// Tab activation never learns WHICH pane the tab belongs to:
// TabBar calls onActivateTab(tabId) only
// (packages/ui/src/components/tab-bar.tsx onActivate wiring),
// and the host resolves the pane from global active state at
// click time — handleActivateTab uses
// state.paneManager.activePane() (apps/desktop/src/app.tsx:3308).
// Correctness therefore depends on PaneView's mousedown having
// flipped the active pane first (pane-view.tsx:472 ->
// app-shell.tsx:1055 setActivePane); when the click lands before
// (or without) that flip, activateTab runs in the wrong pane:
// a tab id the wrong pane does not hold no-ops (Split-12's dead
// first click) or activates that pane's same-path twin
// (Split-11's swapped editor). Expected failure until activation
// is routed by the tab's owning pane (pane index through
// TabBar, as moveTab already receives).
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts, confirms the click
// interleaving on the real app, and adjusts locators).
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
      `trie-tab-pane-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

const paneEditorText = async (
  tauri: TauriFixtures["tauri"],
  paneIndex: number,
): Promise<string> =>
  String(
    await tauri.evalJs(
      `(() => { const root = document.querySelector('[data-pane-index="${paneIndex}"]'); const cm = root ? root.querySelector('.cm-content') : null; return cm ? (cm.textContent || '') : ''; })()`,
    ),
  );

describe("bugbash Split-11/Split-12 split tab activation", () => {
  test(
    "first click on pane 2's guide tab (after focusing pane 1) shows the guide in pane 2",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "Split-12 app defect: handleActivateTab resolves the pane via activePane() (app.tsx:3308) instead of the tab's owning pane, so a click landing before the mousedown flip activates in pane 1 and no-ops (first click dead)",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").tap();
      await screen.getByRole("button", /split editor/i).tap();
      await nav.getByText("guide.adoc").tap();
      await screen.getByRole("tab", "Edit").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();

      // Focus pane 1 via its tab, then click pane 2's guide tab ONCE.
      await screen.getByRole("button", "notes.md").first().tap();
      await screen.getByRole("button", /^guide\.adoc/).tap();

      expect(await paneEditorText(tauri, 1)).toContain("AsciiDoc file used by the desktop E2E harness");
    },
  );

  test(
    "clicking pane 1's notes tab does not swap pane 2's editor away from the guide",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "Split-11 app defect: same wrong-pane activation (app.tsx:3308) — clicking pane 1's tab while pane 2 is active activates pane 2's same-path notes twin and swaps its editor content",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").tap();
      await screen.getByRole("button", /split editor/i).tap();
      // Guide lands in pane 2; a tree click on notes.md then adds
      // a notes tab beside it in pane 2.
      await nav.getByText("guide.adoc").tap();
      await screen.getByRole("tab", "Edit").tap();
      await nav.getByText("notes.md").tap();
      // Pane 2 back to its guide tab (already active-pane).
      await screen.getByRole("button", /^guide\.adoc/).tap();
      await screen.getByRole("tab", "Edit").tap();
      expect(await paneEditorText(tauri, 1)).toContain("AsciiDoc file used");

      // Now click pane 1's own notes.md tab (the first in
      // document order) and re-read pane 2.
      await screen.getByRole("button", "notes.md").first().tap();

      expect(await paneEditorText(tauri, 1)).toContain("AsciiDoc file used");
    },
  );
});
