// MRK-137: a middle-click on a tab of the inactive pane closes that tab in
// its own pane. The tab closes on the middle button's `mousedown`, before
// the pane root's `mousedown` activates the pane, so the host used to
// resolve the close in the OTHER pane: nothing closed, or — tab ids are
// unique only inside a pane — the same file's tab closed there.
// The same file is open in both panes and the test asserts that the two
// tab ids are equal: with different ids the wrong-tab case is not covered.
// The engine's tap has no middle button, so the test dispatches the real
// DOM event, `mousedown` with `button: 1`, on the tab through
// `tauri.evalJs`; it bubbles through the production handlers.
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";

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
      `mrk137-middle-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

interface PaneState {
  active: boolean;
  tabs: { id: string; name: string }[];
}

/** Every pane on screen, in order: its tabs and whether it is the active one. */
const readPanes = async (
  tauri: TauriFixtures["tauri"],
): Promise<PaneState[]> =>
  JSON.parse(
    String(
      await tauri.evalJs(
        `(() => JSON.stringify(Array.from(document.querySelectorAll('[data-pane-index]')).map((pane) => ({
          active: pane.classList.contains('pane-view-active'),
          tabs: Array.from(pane.querySelectorAll('[data-tab-id]')).map((tab) => ({
            id: tab.getAttribute('data-tab-id'),
            name: tab.getAttribute('aria-label'),
          })),
        }))))()`,
      ),
    ),
  ) as PaneState[];

const summary = async (tauri: TauriFixtures["tauri"]) =>
  (await readPanes(tauri)).map((pane) => ({
    active: pane.active,
    tabs: pane.tabs.map((tab) => tab.name),
  }));

async function middleClickTab(
  tauri: TauriFixtures["tauri"],
  paneIndex: number,
  name: string,
): Promise<void> {
  await tauri.evalJs(
    `(() => {
      const tab = document.querySelector('[data-pane-index="${paneIndex}"] .tab-bar-item[aria-label=${JSON.stringify(name)}]');
      if (!tab) throw new Error('tab ${name} not found in pane ${paneIndex}');
      tab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 1, buttons: 4 }));
      return 'pressed';
    })()`,
  );
}

describe("bugbash MRK-137 middle-click closes in its own pane", () => {
  test(
    "middle-click on the inactive pane's tab closes it there and keeps the same file in the other pane",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      // Pane 1 holds notes.md; pane 2 (active after the split) holds
      // README.md and the same notes.md. Double taps pin the tabs; the copy
      // that the split opens is a preview, and README.md takes its place.
      await nav.getByText("notes.md").doubleTap();
      await expect
        .poll(() => summary(tauri), { timeout: 10_000 })
        .toEqual([{ active: false, tabs: ["notes.md"] }]);
      await screen.getByRole("button", /split editor/i).tap();
      await nav.getByText("README.md").doubleTap();
      await nav.getByText("notes.md").doubleTap();
      await expect
        .poll(() => summary(tauri), { timeout: 10_000 })
        .toEqual([
          { active: false, tabs: ["notes.md"] },
          { active: true, tabs: ["README.md", "notes.md"] },
        ]);
      const [left, right] = await readPanes(tauri);
      expect(right!.tabs[1]!.id).toBe(left!.tabs[0]!.id);

      // Pane 1 is inactive: its only tab closes, the split stays, and the
      // clicked pane becomes the active one.
      await middleClickTab(tauri, 0, "notes.md");
      await expect
        .poll(() => summary(tauri), { timeout: 10_000 })
        .toEqual([
          { active: true, tabs: [] },
          { active: false, tabs: ["README.md", "notes.md"] },
        ]);

      // The other way round: notes.md again in pane 1, then the twin in the
      // now inactive pane 2.
      await nav.getByText("notes.md").doubleTap();
      await expect
        .poll(() => summary(tauri), { timeout: 10_000 })
        .toEqual([
          { active: true, tabs: ["notes.md"] },
          { active: false, tabs: ["README.md", "notes.md"] },
        ]);
      const [reopened, twin] = await readPanes(tauri);
      expect(reopened!.tabs[0]!.id).toBe(twin!.tabs[1]!.id);
      await middleClickTab(tauri, 1, "notes.md");
      await expect
        .poll(() => summary(tauri), { timeout: 10_000 })
        .toEqual([
          { active: false, tabs: ["notes.md"] },
          { active: true, tabs: ["README.md"] },
        ]);
      // No tab was dirty, so nothing asked.
      await expect(screen.getByRole("alertdialog")).toHaveCount(0);
    },
  );
});
