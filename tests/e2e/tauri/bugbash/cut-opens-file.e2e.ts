// Bugbash F3 (stage C2 triage): "Cut" in a file row's "More options"
// menu opened the file in a Preview tab and added it to the chat
// context. Verdict: app defect. The menu content is a native popover
// that stays a DOM descendant of the row (menu item →
// popover div[popover] → div.tree-item), and ui-sdk MenuItem never
// stops click propagation, so the item's click bubbles to the row's
// onClick (FileTreeItem.handleClick → onSelect). Reproduced with a
// plain element `.click()` too (probe run 2), so a real user's click
// bubbles identically — not an engine artifact. Expected failure
// until the app stops the bubble (or guards handleClick); tagged
// `bugbash` per node_modules/e2e/docs/explore.mdx.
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
      `f3-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash F3 Cut menu item", () => {
  test(
    "Cut stages the file without opening it or adding chat context",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "F3 app defect: Cut menu-item click bubbles to the row onClick and opens the file (tab + chat-context chip)",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      // Filter so only the README.md row's menu button is visible.
      await screen
        .getByRole("textbox", /filtrar|filter/i)
        .fill("README");
      await openRowMenu(tauri, "README.md");
      await expect(screen.getByRole("menuitem", /cut/i)).toBeVisible();

      await screen.getByRole("menuitem", /cut/i).tap();

      // Correct behaviour: Cut only arms the move clipboard; the file
      // is not opened, so no chat-context chip appears for it.
      await expect(
        screen.getByRole("button", /remove from context/i),
      ).toBeHidden();
    },
  );
});
