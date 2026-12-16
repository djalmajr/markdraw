// Bugbash Close-6 (close-and-reopen-tab explore triage, 2026-12-16,
// phase 1 static): "No in-app command to reopen a closed tab" —
// the run searched the banner Menu, Tree options and Workspace
// actions and found nothing, so the only recovery seemed to be
// re-clicking the file in the tree. Verdict: NOT a defect (model
// misreading — the command exists and is shortcut-first). Ctrl+
// Shift+T is catalogued as tab.reopen
// (packages/core/src/keyboard-shortcuts.ts:58), handled with
// preventDefault at apps/desktop/src/app.tsx:3445, and backed by
// a real closed-tab stack with per-tab restore
// (reopenClosedTab in packages/ui/src/composables/create-tab-store.ts:450).
// The menus the run inventoried are menu-first surfaces and
// never carried tab commands. This draft pins the shortcut flow
// (engine dispatches claimed Ctrl combos, perform.ts:521).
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
      `trie-reopen-tab-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash Close-6 reopen closed tab", () => {
  test(
    "Ctrl+Shift+T reopens the just-closed tab",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").tap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();

      await tauri.evalJs(
        `const btn = document.querySelector('.tab-bar-item-close'); if (!(btn instanceof HTMLElement)) throw new Error('close button not found'); btn.click(); 'closed'`,
      );
      await expect(screen.getByText("Select a file")).toBeVisible();

      await nav.press("Control+Shift+t");

      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();
      const names = JSON.parse(
        String(
          await tauri.evalJs(
            `JSON.stringify(Array.prototype.slice.call(document.querySelectorAll('.tab-bar-item-name')).map(function (n) { return (n.textContent || '').trim(); }))`,
          ),
        ),
      ) as string[];
      expect(names).toContain("notes.md");
    },
  );
});
