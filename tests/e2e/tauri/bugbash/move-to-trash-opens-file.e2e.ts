// Bugbash F7 (stage C2 triage): "Move to Trash" in a file row menu
// opened the file in an editor tab and added it to the chat context
// behind the confirmation dialog. Verdict: app defect, same
// mechanism as F3 — the popover menu content is a DOM descendant of
// the row and the menu item's click bubbles to the row's onClick
// (probe run 2: the chat-context chip appears behind the dialog).
// Expected failure until the app stops the bubble; tagged `bugbash`.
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
      `f7-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash F7 Move to Trash menu item", () => {
  test(
    "Move to Trash opens only the confirmation dialog, not the file",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "F7 app defect: Move to Trash menu-item click bubbles to the row onClick and opens the file behind the dialog",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await screen
        .getByRole("textbox", /filtrar|filter/i)
        .fill("guide");
      await openRowMenu(tauri, "guide.adoc");
      await expect(screen.getByRole("menuitem", /move to trash/i)).toBeVisible();

      await screen.getByRole("menuitem", /move to trash/i).tap();

      await expect(screen.getByRole("alertdialog")).toBeVisible();
      // Correct behaviour: choosing Move to Trash must not open the
      // file, so no chat-context chip appears behind the dialog.
      await expect(
        screen.getByRole("button", /remove from context/i),
      ).toBeHidden();
    },
  );
});
