// Bugbash Split-11 + Split-12 (split-panes explore triage,
// 2026-12-16, phase 1 static; trigger corrected by the batch-e
// review, F4): the first click on pane 2's tab after focusing
// pane 1 was ignored (Split-12), and clicking pane 1's tab
// swapped pane 2's editor to pane 1's document (Split-11).
// Cause: tab activation did not say WHICH pane the tab belongs to, and
// the host used the active one. Fixed by MRK-74: the tab bar passes its
// own pane index with the activation and with New Tab, and the host
// (apps/desktop/src/app.tsx, handleActivateTab and handleNewTab) acts
// on that pane and makes it active.
// The pointer case failed too: the engine's tap sends pointerdown,
// mousedown and click in one task, and the activation the mousedown
// asks for is not published yet when the click arrives.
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

/** The tab names of each pane, in order. */
const paneTabs = async (tauri: TauriFixtures["tauri"]): Promise<string[][]> =>
  JSON.parse(
    String(
      await tauri.evalJs(
        `(() => JSON.stringify(Array.from(document.querySelectorAll('[data-pane-index]')).map((pane) => Array.from(pane.querySelectorAll('.tab-bar-item-name')).map((name) => (name.textContent || '').trim()))))()`,
      ),
    ),
  ) as string[][];

const activePane = async (tauri: TauriFixtures["tauri"]): Promise<string> =>
  String(
    await tauri.evalJs(
      `(() => { const pane = document.querySelector('.pane-view-active'); return pane ? pane.getAttribute('data-pane-index') : ''; })()`,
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
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      // Guide present but INACTIVE in pane 2 (README active there);
      // precondition asserted inside the setup helper.
      await setupGuideInactiveInPane2(screen, tauri);

      // Pointer path: under this precondition a no-op leaves
      // README on screen, so the case tells the two apart.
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
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await setupGuideInactiveInPane2(screen, tauri);

      // Focus pane 1 (pointer tap on its tab), then activate
      // pane 2's INACTIVE guide tab BY KEYBOARD: engine press
      // focuses the tab and dispatches Enter with no mousedown,
      // so only the bar can tell which pane the tab is in.
      await fileTabs(screen, "notes.md").first().tap();
      await fileTabs(screen, "guide.adoc").press("Enter");

      await expect.poll(() => paneEditorText(tauri, 1)).toContain(GUIDE_TEXT);
    },
  );

  test(
    "keyboard Enter on pane 1's notes tab does not swap pane 2's editor away from the guide",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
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
      // order) with no mousedown: pane 2 is still the active pane.
      await fileTabs(screen, "notes.md").first().press("Enter");

      expect(await settled(() => paneEditorText(tauri, 1))).toContain(
        GUIDE_TEXT,
      );
    },
  );

  test(
    "New Tab of the empty pane 1 (after focusing pane 2) opens the tab in pane 1",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").tap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();
      await screen.getByRole("button", /split editor/i).tap();
      await nav.getByText("guide.adoc").doubleTap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();

      // MRK-207 left a notes.md copy in pane 2; empty pane 1 (its tab
      // is the first of the two), then give the focus back to pane 2.
      await fileTabs(screen, "notes.md")
        .first()
        .getByRole("button", "Close Tab")
        .tap();
      await expect.poll(() => paneTabs(tauri)).toEqual([[], ["notes.md", "guide.adoc"]]);
      await fileTabs(screen, "guide.adoc").tap();
      await expect.poll(() => activePane(tauri)).toBe("1");

      // Each pane has its own New Tab button; pane 1's comes first.
      await screen.getByRole("button", { name: "New Tab" }).first().tap();

      await expect
        .poll(() => paneTabs(tauri))
        .toEqual([["New Tab"], ["notes.md", "guide.adoc"]]);
      expect(await settled(() => paneTabs(tauri))).toEqual([
        ["New Tab"],
        ["notes.md", "guide.adoc"],
      ]);
      await expect.poll(() => activePane(tauri)).toBe("0");
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();
    },
  );
});
