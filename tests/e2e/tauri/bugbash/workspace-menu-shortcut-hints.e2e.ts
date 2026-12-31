// Bugbash F15 (edit-save-document explore triage, 2026-12-16, phase 1
// static): the root "Workspace actions" menu showed plain labels while
// the file-level "More options" menu showed shortcut hints for the same
// actions ("New FileCtrl+N", "Copy pathAlt+Shift+C", …). Verdict: app
// defect (low, consistency) — fixed under MRK-83: the root menu items
// now carry the same `<kbd class="menu-shortcut-kbd">` hints, from the
// same label constants the row menu renders (packages/ui/src/components/
// file-tree-item.tsx), so a hint can never say a key the tree does not
// answer. The expected failure (`fail`) is gone; the checks stay.
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { openWorkspaceMenu } from "../support/workspace-menu.ts";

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
      `esd-f15-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash F15 Workspace actions shortcut hints", () => {
  test(
    "the root menu shows the same shortcut hints as the file menu",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await openWorkspaceMenu(screen, tauri);

      await expect(screen.getByRole("menuitem", /new file/i)).toContainText(
        "Ctrl+N",
      );
      await expect(screen.getByRole("menuitem", /new folder/i)).toContainText(
        "Ctrl+Shift+N",
      );
      await expect(screen.getByRole("menuitem", /copy path/i)).toContainText(
        "Alt+Shift+C",
      );
    },
  );
});
