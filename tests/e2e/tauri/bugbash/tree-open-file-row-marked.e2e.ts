// Bugbash explore 2026-12-18 (open-file-from-tree), hypothesis 8:
// "The file tree never marks the open file's row or the
// keyboard-focused row." REPRODUCED: the selection logic works — the
// open-file sync effect drives focusedPath (packages/ui/src/components/
// file-tree.tsx -> selectNode), the row emits .selected/.focused
// (file-tree-item.tsx) — and the probes (reports/*.probe.h8*.json) show
// the notes.md row carrying "tree-item selected file focused", yet its
// computed background stayed rgba(0,0,0,0), identical to unselected rows.
// MRK-115 root cause: the mark rode the 0.1s `transition: background` on
// `.tree-item`; in the webview that transition stalls or restarts
// (throttled views, HMR re-injection), so the highlight never reaches full
// alpha — WebKitGTK 2.54 reproduces a stalled read (alpha ~0.02) while the
// rule itself parses fine and a fresh selection paints (local harness,
// .tmp/mrk115/webkit-repro2b.py). The fix cancels the transition on the
// state (`.tree-item.selected { transition: none }`) and gives the
// keyboard-focused row its own outline (`.tree-item.focused`).
// This test pins the user-observable contract: the open file's row carries
// a visible selected mark distinct from unselected rows.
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
      `oft-h8-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

const READ_ROW_MARK_JS = `(() => {
  const row = document.querySelector('.tree-item[data-path="notes.md"]');
  const other = document.querySelector('.tree-item[data-path="README.md"]');
  if (!row) return JSON.stringify({ found: false });
  const bg = getComputedStyle(row).backgroundColor;
  const obg = other ? getComputedStyle(other).backgroundColor : null;
  return JSON.stringify({
    found: true,
    cls: row.className,
    bg,
    otherBg: obg,
    differs: obg !== null && bg !== obg,
  });
})()`;

describe("bugbash open-file-from-tree open-file row marking", () => {
  test(
    "open-file-from-tree: the open file's tree row carries a visible selected mark",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await screen.getByText("notes.md").tap();
      await expect(
        screen.getByRole("heading", "Sample notes"),
      ).toBeVisible();
      const state = JSON.parse(String(await tauri.evalJs(READ_ROW_MARK_JS)));
      expect(state.found).toBe(true);
      expect(state.cls).toContain("selected");
      expect(state.differs).toBe(true);
    },
  );
});