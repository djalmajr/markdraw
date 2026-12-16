// Bugbash F15 (edit-save-document explore triage, 2026-12-16, phase 1
// static): the root "Workspace actions" menu shows plain labels while
// the file-level "More options" menu shows shortcut hints for the same
// actions ("New FileCtrl+N", "Copy pathAlt+Shift+C", …). Verdict: app
// defect (low, consistency). The file menu renders a
// `<kbd class="menu-shortcut-kbd">` per entry
// (packages/ui/src/components/file-tree-item.tsx, shortcut labels at
// the top of the file); the root menu items are hand-written without
// hints (packages/ui/src/components/file-tree.tsx, Workspace actions
// DropdownMenuItems) although the same shortcuts work in the tree.
// Expected failure until the root menu carries the same hints.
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

// The workspace-actions button sits in a hover-reveal wrapper
// (resting opacity 0, .workspace-root-actions in index.css); see
// openRowMenu above for why a locator cannot tap it.
async function openWorkspaceMenu(
  tauri: TauriFixtures["tauri"],
): Promise<void> {
  await tauri.evalJs(
    `(() => { const b = document.querySelector('.workspace-root-btn'); if (!(b instanceof HTMLElement)) throw new Error('workspace actions button not found'); b.focus(); const seq = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']; for (const t of seq) { const Ctor = t.startsWith('pointer') ? PointerEvent : MouseEvent; b.dispatchEvent(new Ctor(t, { bubbles: true, cancelable: true })); } return 'opened'; })()`,
  );
}

describe("bugbash F15 Workspace actions shortcut hints", () => {
  test(
    "the root menu shows the same shortcut hints as the file menu",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "F15 app defect (low): Workspace actions menu omits the shortcut hints the file-level menu shows for the same actions",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await openWorkspaceMenu(tauri);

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
