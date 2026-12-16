// Bugbash OF8 (open-file-from-tree explore triage, 2026-12-16,
// phase 1 static): walking the tree with arrow keys opened
// files on Enter, but no row ever showed a focused/selected
// state, and Home/End/typing a letter produced nothing visible.
// Verdict: app defect (low, accessibility). The keyboard model
// exists: the <nav tabindex="0"> handler moves a focusedPath
// signal with arrows AND Home/End (packages/ui/src/components/
// file-tree.tsx:869) and applies a `focused` class to the row
// (packages/ui/src/components/file-tree-item.tsx:688) — but the
// class renders nothing: `.tree-item.focused { outline: none }`
// (packages/ui/src/styles/index.css:1216) with no background,
// and the row div carries no role/aria-selected/tabindex to
// expose the state otherwise. A keyboard user therefore cannot
// tell which row Enter will open unless it is also the open
// (selected) file. Two sub-claims downgrade to phase 2: the run
// may have lost nav DOM focus after Enter (file clicks do not
// focusNav the way folder clicks do, file-tree-item.tsx:346),
// and letter type-ahead is simply not implemented in the
// handler's switch (default: return). This draft asserts the
// settled part: after ArrowDown a focused row exists (setup,
// passes today) and is VISUALLY distinct from an unfocused row
// (fails until the focused style or an aria state lands).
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
      `tg-of8-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

// 'none' = no .tree-item.focused row; 'plain' = the focused row's
// computed outline/background match an unfocused, unselected row;
// 'visible' = they differ (or the row gained an aria state).
const READ_FOCUS_STYLE =
  `(() => { const focused = document.querySelector('.tree-item.focused'); if (!focused) return 'none'; const other = Array.prototype.find.call(document.querySelectorAll('.tree-item'), (el) => !el.classList.contains('focused') && !el.classList.contains('selected')); if (!other) return 'none'; const a = getComputedStyle(focused); const b = getComputedStyle(other); const distinct = a.outlineStyle !== b.outlineStyle || a.outlineWidth !== b.outlineWidth || a.backgroundColor !== b.backgroundColor || focused.getAttribute('aria-selected') === 'true'; return distinct ? 'visible' : 'plain'; })()`;

describe("bugbash OF8 tree keyboard focus visibility", () => {
  test(
    "the focused tree row is visually distinct from unfocused rows",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "OF8 app defect: .tree-item.focused renders outline:none with no background or aria state (index.css:1216, file-tree-item.tsx:688), so the keyboard-focused row is indistinguishable",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.press("ArrowDown");

      // Setup half: the handler did move focus to a row.
      await expect
        .poll(async () => String(await tauri.evalJs(READ_FOCUS_STYLE)), {
          timeout: 10_000,
        })
        .not.toBe("none");

      // Defect half: that row must LOOK focused.
      await expect
        .poll(async () => String(await tauri.evalJs(READ_FOCUS_STYLE)), {
          timeout: 10_000,
        })
        .toBe("visible");
    },
  );
});
