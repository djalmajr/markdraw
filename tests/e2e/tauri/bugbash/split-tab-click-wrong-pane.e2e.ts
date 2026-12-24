// Bugbash Split-11 + Split-12 (split-panes explore triage,
// 2026-12-16, phase 1 static; trigger corrected by the batch-e
// review, F4): the first click on pane 2's tab after focusing
// pane 1 was ignored (Split-12), and clicking pane 1's tab
// swapped pane 2's editor to pane 1's document (Split-11).
// Cause (holds): tab activation never learns WHICH pane the tab
// belongs to — TabBar calls onActivateTab(tabId) only
// (packages/ui/src/components/tab-bar.tsx wiring), and the host
// resolves the pane from global active state at click time via
// paneManager.activePane() (apps/desktop/src/app.tsx, handleActivateTab).
// The pointer case fails the same way: its tap does fire a mousedown
// (e2e-tauri 0.4.0 sends pointerdown, mousedown, click) and the
// pane's own mousedown handler does call setActivePane
// (packages/ui/src/components/pane-view.tsx), but the click still
// leaves README in pane 2. Activation without a mousedown — keyboard
// Enter/Space on the tab (tab-bar.tsx onKeyDown calls onActivate
// with no pane flip) — resolves the wrong pane: an id the wrong pane
// lacks no-ops (Split-12), a same-path twin there swaps its editor
// (Split-11). Space shares the same onKeyDown handler as Enter.
// Setup precondition (review round 2, F1): pane 2 must hold
// guide.adoc INACTIVE (a second tab, README.md, active there)
// before either Split-12 activation — with guide already active
// in pane 2, a wrong-pane no-op would leave guide on screen and
// the assert would pass for the wrong reason. The precondition
// is asserted from pane 2's editor text before acting.
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { Screen, TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { fileTabs } from "../support/locators.ts";
import { settled } from "../support/settled.ts";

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

const GUIDE_TEXT = "AsciiDoc file used by the desktop E2E harness";
const README_TEXT = "Sample workspace";

/**
 * Pane 2 setup for the Split-12 cases: notes in pane 1, split,
 * guide PINNED in pane 2, then README tapped into pane 2 (adds a
 * tab, becomes pane 2's active tab — the pinned guide survives
 * because there is no preview slot left to recycle). Pane 2 is
 * put in Edit & Preview and the precondition is asserted from
 * pane 2's editor text: README shown, guide NOT shown. Each
 * document is on screen before the next one is opened: opened in
 * a row, the last one sometimes never loaded and the mode tabs
 * stayed disabled.
 */
async function setupGuideInactiveInPane2(
  screen: Screen,
  tauri: TauriFixtures["tauri"],
): Promise<void> {
  const nav = screen.getByRole("navigation");
  await nav.getByText("notes.md").tap();
  await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();
  await screen.getByRole("button", /split editor/i).tap();
  await nav.getByText("guide.adoc").doubleTap();
  await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();
  // Editor mode is per tab: store Edit & Preview on the guide tab so a
  // later activation of it mounts an editor (point check F1).
  await expect(screen.getByRole("tab", "Edit & Preview")).toBeEnabled();
  await screen.getByRole("tab", "Edit & Preview").tap();
  await expect.poll(() => paneEditorText(tauri, 1)).toContain(GUIDE_TEXT);
  await nav.getByText("README.md").tap();
  await expect(
    screen.getByRole("heading", "Sample workspace"),
  ).toBeVisible();
  await expect(screen.getByRole("tab", "Edit & Preview")).toBeEnabled();
  await screen.getByRole("tab", "Edit & Preview").tap();
  await expect.poll(() => paneEditorText(tauri, 1)).toContain(README_TEXT);
  const pane2 = await paneEditorText(tauri, 1);
  expect(pane2).not.toContain(GUIDE_TEXT);
}

describe("bugbash Split-11/Split-12 split tab activation", () => {
  test(
    "pointer tap on pane 2's guide tab (after focusing pane 1) shows the guide on the first click",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "Split-12 app defect (pointer trigger): first tap on pane 2's inactive guide tab after focusing pane 1 leaves README in pane 2 — activation resolves via activePane() before any flip takes effect (phase 2: the review-F4 mousedown-flip assumption does not hold for the engine tap path)",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      // Guide present but INACTIVE in pane 2 (README active there);
      // precondition asserted inside the setup helper.
      await setupGuideInactiveInPane2(screen, tauri);

      // Pointer path: review F4 expected the tap's mousedown to
      // flip the active pane to pane 2 before the click resolves
      // it, making the first click work (a pin). Phase 2 answered
      // no: the first tap leaves README in pane 2 (assertion at
      // the end fails by design now) — under this precondition a
      // no-op leaves README on screen, so the case discriminates
      // the flip either way. Split-12 therefore covers the
      // pointer trigger too, not only the keyboard one below.
      await fileTabs(screen, "notes.md").first().tap();
      await fileTabs(screen, "guide.adoc").tap();

      await expect.poll(() => paneEditorText(tauri, 1)).toContain(GUIDE_TEXT);
    },
  );

  test(
    "keyboard Enter on pane 2's guide tab (after focusing pane 1) shows the guide on the first activation",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "Split-12 app defect (keyboard trigger): handleActivateTab (app.tsx) resolves the pane via activePane(); keyboard activation never flips it (tab-bar onKeyDown), so Enter on pane 2's tab activates in pane 1 and no-ops",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await setupGuideInactiveInPane2(screen, tauri);

      // Focus pane 1 (pointer tap on its tab), then activate
      // pane 2's INACTIVE guide tab BY KEYBOARD: engine press
      // focuses the tab and dispatches Enter with no mousedown,
      // so no pane flip happens before the activation resolves
      // pane 1 — on current code it no-ops there (guide tab
      // absent in pane 1) and pane 2 keeps showing README.
      await fileTabs(screen, "notes.md").first().tap();
      await fileTabs(screen, "guide.adoc").press("Enter");

      // Correct routing (owner pane): pane 2 switches to guide.
      // Current code leaves README → this fails by design (fail).
      await expect.poll(() => paneEditorText(tauri, 1)).toContain(GUIDE_TEXT);
    },
  );

  test(
    "keyboard Enter on pane 1's notes tab does not swap pane 2's editor away from the guide",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "Split-11 app defect (keyboard trigger): same wrong-pane activation (app.tsx, handleActivateTab) — Enter on pane 1's tab while pane 2 is active activates pane 2's same-path notes twin and swaps its editor content",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").tap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();
      await screen.getByRole("button", /split editor/i).tap();
      // Pin guide in pane 2 first (double-click) so the following
      // tree tap on notes ADDS a notes tab beside it instead of
      // recycling the pane-2 preview slot away (review sweep).
      await nav.getByText("guide.adoc").doubleTap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();
      await nav.getByText("notes.md").tap();
      await expect(
        screen.getByRole("heading", "Sample notes"),
      ).toHaveCount(2);
      // Pane 2 back to its guide tab (pointer is fine here: pane
      // 2 is already the active pane).
      await fileTabs(screen, "guide.adoc").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();
      await expect(screen.getByRole("tab", "Edit & Preview")).toBeEnabled();
      await screen.getByRole("tab", "Edit & Preview").tap();
      await expect.poll(() => paneEditorText(tauri, 1)).toContain(GUIDE_TEXT);

      // Keyboard-activate pane 1's notes tab (first in document
      // order) with NO mousedown flip: pane 2 stays active.
      await fileTabs(screen, "notes.md").first().press("Enter");

      expect(await settled(() => paneEditorText(tauri, 1))).toContain(
        GUIDE_TEXT,
      );
    },
  );
});
