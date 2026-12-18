// Bugbash explore 2026-12-18 (open-file-from-tree), hypothesis 8:
// "The file tree never marks the open file's row or the
// keyboard-focused row." REPRODUCED, but not where the 2026-12-16
// OF8 triage looked: the selection logic works — the open-file sync
// effect drives focusedPath (packages/ui/src/components/
// file-tree.tsx:736-741 -> selectNode :185-188), the row emits
// .selected/.focused (file-tree-item.tsx:701) — and the probe dumps
// (reports/*.probe.h8*.json) show the notes.md row carrying
// "tree-item selected file focused". What fails is the CSS: the
// mark depends on `.tree-item.selected { background:
// hsl(var(--bg-selected)) }` (styles/index.css:1072-1075, inside
// @layer base :170), and in the running WebKitGTK webview that rule
// never reaches the row — the rule text is in the served <style>
// (probe h8css2) yet no tree-item rule exists in the live CSSOM
// (probe h8css4, 0 hits across all 7 sheets), while the same
// declaration computes correctly on a fresh element in the same
// document (probe h8css5) and base-layer rules that do not need it
// apply (font-size 13px, probe h8css3). Computed background of the
// selected row stays rgba(0,0,0,0) (probe h8/h8css): no visible
// mark for any user, so OF8's "reader blindness, not user blindness"
// verdict no longer holds at this baseline. The exact webview
// mechanism (parse drop vs cascade) is an open question; this test
// pins the user-observable contract: the open file's row carries a
// visible selected mark distinct from unselected rows.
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
      fail: "explore 2026-12-18 H8: the open file's row gets .selected but the mark never paints — the .tree-item.selected background rule is inert in the webview, so no row shows a visible selected state",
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