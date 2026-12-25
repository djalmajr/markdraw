// Bugbash F11 (edit-save-document explore triage, 2026-12-16), MRK-79: a tap on
// the switch next to "Show Hidden" / "Show All Folders" in Tree options did
// nothing; only the row label toggled. Since MRK-270 the item is the control (a
// menuitemcheckbox) and the switch is only drawn, hidden from screen readers, so
// this spec clicks what the page has at the middle of the drawing
// (packages/ui/src/components/file-tree.tsx, TreeOption).
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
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
      `esd-f11-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

/** Clicks what is under the pointer at the middle of the switch drawn in an option. */
const clickDrawing = (label: string) =>
  `(() => { const item = Array.from(document.querySelectorAll('[role="menuitemcheckbox"]')).find((el) => el.textContent.trim() === ${JSON.stringify(label)}); const box = item.querySelector('.file-tree-switch').getBoundingClientRect(); const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2); if (!item.contains(hit)) throw new Error('the switch is covered'); hit.click(); return 'clicked'; })()`;

describe("bugbash F11 Tree options switches", () => {
  test(
    "the switches themselves toggle their setting (Show Hidden, Show All Folders)",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("button", /tree options/i).tap();

      for (const label of ["Show Hidden", "Show All Folders"]) {
        const option = screen.getByRole("menuitemcheckbox", { name: label });
        await expect(option).toBeChecked({ checked: true });
        await tauri.evalJs(clickDrawing(label));
        await expect(option).toBeChecked({ checked: false });
        // Once: a second change would put it back.
        expect(await settled(() => option.isChecked())).toBe(false);
        // The label puts it back for the next row.
        await option.tap();
        await expect(option).toBeChecked({ checked: true });
      }
    },
  );
});
