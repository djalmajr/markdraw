// Bugbash F5 (stage C2 triage): trashing a file left its editor tab
// open, showing the raw OS error "Error converting file: No such
// file or directory (os error 2)". Verdict: app defect, conditional
// on a second pane. The finding's steps as written (single pane)
// close the tab correctly (probe run 3, single-pane control); the
// explore run had a split pane open — the desktop onDelete handler
// (apps/desktop/src/app.tsx) only closes tabs in the ACTIVE pane
// (`state.paneManager.activePane()`), so a tab in the inactive pane
// survives. This repro therefore includes the split precondition
// the explore run actually had. Expected failure until fixed;
// tagged `bugbash`.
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
      `f5-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

// The row "..." button is hover-reveal only (resting opacity 0,
// .tree-item-more in index.css) and the reader excludes resting
// opacity-0 subtrees, so no locator can tap it (synthetic hover
// cannot trigger CSS :hover). Click the row's own button in the DOM
// instead — the same trigger a real user clicks (precedent:
// chat-history-archive-row.e2e.ts).
async function openRowMenu(
  tauri: TauriFixtures["tauri"],
  rowName: string,
): Promise<void> {
  await tauri.evalJs(
    `(() => { const items = Array.prototype.slice.call(document.querySelectorAll('.tree-item')); const row = items.find(function (el) { const n = el.querySelector('.tree-name'); return n && (n.textContent || '').trim() === ${JSON.stringify(rowName)}; }); if (!row) throw new Error('tree row not found: ' + ${JSON.stringify(rowName)}); const b = row.querySelector('button.tree-item-more'); if (!(b instanceof HTMLElement)) throw new Error('row menu button not found'); b.click(); return 'opened'; })()`,
  );
}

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

describe("bugbash F5 trash with split editor", () => {
  test(
    "trashing a file closes its tab in the inactive pane too",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "F5 app defect: onDelete closes only the active pane's tabs; the inactive pane keeps a tab pointing at the trashed file",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      // Create tab-b.md; it opens in pane 1.
      await openWorkspaceMenu(tauri);
      await expect(screen.getByRole("menuitem", /new file/i)).toBeVisible();
      await screen.getByRole("menuitem", /new file/i).tap();
      const input = screen.getByPlaceholder("name.md");
      await input.fill("tab-b.md");
      await input.press("Enter");

      // Split: a second, empty pane becomes active; tab-b.md's tab
      // stays behind in pane 1.
      await screen.getByRole("button", /split editor/i).tap();

      // Trash tab-b.md from the tree and confirm.
      await screen
        .getByRole("textbox", /filtrar|filter/i)
        .fill("tab-b");
      await openRowMenu(tauri, "tab-b.md");
      await expect(screen.getByRole("menuitem", /move to trash/i)).toBeVisible();
      await screen.getByRole("menuitem", /move to trash/i).tap();
      await expect(screen.getByRole("alertdialog")).toBeVisible();
      await screen
        .getByRole("alertdialog")
        .getByRole("button", /move to trash/i)
        .tap();

      await screen.getByRole("textbox", /filtrar|filter/i).fill("");
      const tabNames = JSON.parse(
        String(
          await tauri.evalJs(
            `JSON.stringify(Array.prototype.slice.call(document.querySelectorAll('.tab-bar-item-name')).map(function (n) { return (n.textContent || '').trim(); }))`,
          ),
        ),
      ) as string[];
      // Correct behaviour: no tab anywhere points at the trashed file.
      expect(tabNames).not.toContain("tab-b.md");
    },
  );
});
