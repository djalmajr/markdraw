// Bugbash F5 (MRK-47): a file moved to the Trash left its tab in the pane that
// was not active, and that tab showed the raw error of the file system. Only the
// tabs of the active pane closed. The explore run had the split open, so the
// case needs it too.
//
// Every tab of what left closes now, in the two panes. The other cases (a folder,
// a file still loading, text not saved, a Trash that fails) are in
// packages/ui/src/composables/desktop-tab-actions.vtest.ts, and the text not
// saved, with the real Trash, in ../typing-after-the-trash.e2e.ts.
import { cpSync, existsSync, rmSync } from "node:fs";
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

describe("bugbash F5 trash with split editor", () => {
  test(
    "trashing a file closes its tab in the inactive pane too",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
    },
    async ({ screen, tauri, wsRoot }) => {
      // Create tab-b.md; it opens in pane 1.
      await openWorkspaceMenu(screen, tauri);
      await expect(screen.getByRole("menuitem", /new file/i)).toBeVisible();
      await screen.getByRole("menuitem", /new file/i).tap();
      const input = screen.getByPlaceholder("name.md");
      await input.fill("tab-b.md");
      await input.press("Enter");

      const readTabNames = async () =>
        JSON.parse(
          String(
            await tauri.evalJs(
              `JSON.stringify(Array.from(document.querySelectorAll('.tab-bar-item-name'), (n) => (n.textContent || '').trim()))`,
            ),
          ),
        ) as string[];
      await expect.poll(readTabNames).toEqual(["tab-b.md"]);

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

      await expect
        .poll(() => existsSync(join(wsRoot, "tab-b.md")))
        .toBe(false);

      // No tab anywhere points at the file that left, and no pane shows its error.
      await expect.poll(readTabNames).toEqual([]);
      expect(
        await tauri.evalJs(
          `(() => /os error|Error converting/.test(document.querySelector('[data-pane-index="0"]').textContent))()`,
        ),
      ).toBe(false);
    },
  );
});
