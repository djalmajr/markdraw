// Bugbash Split-7 + Split-10 + Split-15 (split-panes explore
// triage, 2026-12-16, phase 1 static): Show invisibles (Split-7),
// Wrap text / Show line numbers / Indent settings (Split-10) and
// Sync scroll / Auto-refresh / font size / font family
// (Split-15) are shared between split panes — toggling one in a
// pane flips the other pane's button (and, for indent, its
// label). Verdict: NOT a defect (global user settings by
// design). All of these are single app-state signals seeded from
// persisted preferences: showLineNumbers/showInvisibles/wrapText/
// syncScroll in packages/ui/src/composables/create-app-state.ts:355-362,
// autoRefresh :310, fontPrefs :326 (the Settings-level font
// preference); both panes' toolbars read the same signals
// (packages/ui/src/components/pane-view.tsx:538 area editor
// toolbar, ContentToolbar likewise). The deliberate contrast is
// Wrap wide tables, documented per-pane in pane-view.tsx
// ("Per-pane: flip THIS pane's signal only") and confirmed
// per-pane by the run itself. Per-pane editor settings are a
// feature request, not a malfunction: both panes' buttons always
// agree with the one setting. This draft pins the shared Wrap
// text behavior; phase 2 adjusts locators (nth buttons per pane).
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
      `trie-shared-settings-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash Split-7/10/15 shared editor settings", () => {
  test(
    "Wrap text is one global setting: toggling it in pane 2 flips pane 1's button too",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").tap();
      // Edit & Preview (not pure Edit): the heading asserts live
      // in the preview panel, unmounted in pure Edit (review F5);
      // the editor toolbar is mounted in both modes.
      await expect(screen.getByRole("tab", "Edit & Preview")).toBeEnabled();
      await screen.getByRole("tab", "Edit & Preview").tap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();

      await screen.getByRole("button", /split editor/i).tap();
      // Guide lands in the new active pane 2; put it in Edit &
      // Preview too (banner tabs follow the active pane).
      await nav.getByText("guide.adoc").tap();
      await expect(screen.getByRole("tab", "Edit & Preview")).toBeEnabled();
      await screen.getByRole("tab", "Edit & Preview").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();

      const wraps = screen.getByRole("button", { name: /wrap text/i });
      await expect(wraps).toHaveCount(2);
      // aria-pressed lives in the reader's state map, not its
      // attribute map, so read the DOM per pane instead.
      const wrapPressed = async (pane: number): Promise<string> =>
        String(
          await tauri.evalJs(
            `(() => { const root = document.querySelector('[data-pane-index="${pane}"]'); const btns = root ? Array.prototype.slice.call(root.querySelectorAll('button')) : []; const b = btns.find(function (x) { return (x.getAttribute('aria-label') || x.textContent || '').trim() === 'Wrap text'; }); return b ? (b.getAttribute('aria-pressed') || 'absent') : 'none'; })()`,
          ),
        );
      const before = await wrapPressed(0);
      await wraps.nth(1).tap();
      // Both panes read the single wrapText signal: pane 1's
      // button flips with pane 2's (by design — contrast the
      // documented per-pane Wrap wide tables).
      const flipped = before === "true" ? "false" : "true";
      await expect.poll(() => wrapPressed(0), { timeout: 10_000 }).toBe(flipped);
      await expect.poll(() => wrapPressed(1), { timeout: 10_000 }).toBe(flipped);
    },
  );
});
