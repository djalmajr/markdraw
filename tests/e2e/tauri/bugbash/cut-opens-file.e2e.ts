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

describe("bugbash F3 Cut menu item", () => {
  test(
    "Cut stages the file without opening it or adding chat context",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "F3 app defect: Cut menu-item click bubbles to the row onClick and opens the file (tab + chat-context chip)",
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      // Filter so only the README.md row's menu button is visible.
      await screen
        .getByRole("textbox", /filtrar|filter/i)
        .fill("README");
      await screen
        .getByRole("navigation")
        .getByRole("button", /more options/i)
        .tap();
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
