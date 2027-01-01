// MRK-106 — the file tree's free-area context menu. Right-click outside
// every row and root header (the list fills the sidebar below the rows, so
// there is always free area to hit) opens Open Folder… and — with at least
// one workspace open — Close All Workspaces. Confirming the dialog closes
// every root through the same path as each root's "Close Workspace", so the
// tree ends empty and the persisted open-roots inventory is the empty list.
//
// Structure follows shell.e2e.ts (fixtures, __DEV__.openFolder) and the
// bugbash tests (wsRoot-style temp workspace, `contextmenu` dispatched via
// tauri.evalJs — happy-dom/native positioning is not what this proves; the
// menu items and the close flow are).
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const test = baseTest as unknown as TestAPI<
  TauriTestFixtures,
  WorkerFixtures
>;

const PROJECT_ROOT = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "..",
  "..",
  "..",
);
const SAMPLE = join(
  PROJECT_ROOT,
  "apps/desktop/e2e/fixtures/sample-workspace",
);

async function openFolder(
  tauri: TauriFixtures["tauri"],
  root: string,
): Promise<void> {
  await tauri.evalJs(
    `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
  );
}

/** Polls the live DOM until `body` holds true (closing roots is async). */
async function waitForDom(
  tauri: TauriFixtures["tauri"],
  body: string,
  what: string,
): Promise<void> {
  await tauri.evalJs(
    `(async () => { for (let i = 0; i < 100; i++) { if (${body}) return 'ok'; await new Promise((r) => setTimeout(r, 100)); } throw new Error(${JSON.stringify(`timed out waiting: ${what}`)}); })()`,
  );
}

describe("file-tree free-area context menu (MRK-106)", () => {
  for (const from of ["the free area", "the command palette"]) test(
    `Close All Workspaces from ${from}, with confirm, and the tree is empty`,
    { platforms: ["tauri"] },
    async ({ app, screen, tauri }) => {
      // A second workspace root next to the sample, so "Close All" really
      // closes all of them (and the dialog counts two). Copied into the
      // project's .tmp (brief: temporaries live there), removed in finally.
      const secondRoot = join(
        PROJECT_ROOT,
        ".tmp",
        "tree-menu",
        `e2e-second-root-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
      );
      cpSync(SAMPLE, secondRoot, { recursive: true });
      try {
        await app.clearState();
        await openFolder(tauri, SAMPLE);
        await openFolder(tauri, secondRoot);
        await waitForDom(
          tauri,
          `document.querySelectorAll('.workspace-root-header').length >= 2`,
          "both workspace roots open",
        );

        if (from === "the command palette") {
          await screen.getByRole("navigation").press("Control+Shift+p");
          await screen.getByRole("option", /^Close All Workspaces/).tap();
        } else {
          // Right-click the free area: the list element itself (below any
          // row — rows and root headers keep their own right-click
          // behaviour, packages/ui file-tree.tsx handleListContextMenu).
          await tauri.evalJs(
            `(() => { const list = document.querySelector('.file-tree-list'); if (!list) throw new Error('.file-tree-list not found'); list.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); return 'menu'; })()`,
          );
          await expect(
            screen.getByRole("menuitem", /open folder/i),
          ).toBeVisible();
          await expect(
            screen.getByRole("menuitem", /close all workspaces/i),
          ).toBeVisible();

          await screen
            .getByRole("menuitem", /close all workspaces/i)
            .tap();
        }

        // The confirmation dialog counts the workspaces about to close.
        const dialog = screen.getByRole("alertdialog");
        await expect(dialog).toBeVisible();
        await expect(
          screen.getByText(/2 workspaces will be closed/i),
        ).toBeVisible();

        // Destructive confirm: closes every root through the per-root path.
        await dialog.getByRole("button", /close all/i).tap();

        // The dialog is gone and every root closed: no root headers, no
        // rows, and the persisted open-roots inventory is the empty list
        // ("nothing open" written, not the key removed — folder.ts
        // persistOpenRoots contract, folder.test.ts).
        await waitForDom(
          tauri,
          `!document.querySelector('.workspace-root-header') && !document.querySelector('.tree-item')`,
          "the tree empty after closing all roots",
        );
        await waitForDom(
          tauri,
          `localStorage.getItem('markdraw-open-roots-v1') === '[]'`,
          "the persisted open-roots inventory empty",
        );
        // The dialog leaves with a 200 ms exit transition (alert-dialog.tsx),
        // so wait for it to go rather than reading the DOM once.
        await waitForDom(
          tauri,
          `!document.querySelector('[role="alertdialog"]')`,
          "the confirmation dialog closed",
        );
      } finally {
        rmSync(secondRoot, { recursive: true, force: true });
      }
    },
  );
});