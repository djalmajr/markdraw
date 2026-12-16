// Bugbash HI3/HI7/HI8 (ai-history-threads explore triage,
// 2026-12-16, phase 1 static): "Archive" on a history row left
// no Archived group and no Restore item (HI3); the same click on
// a chat with no open tab opened it instead (HI8); duplicating
// an archived chat dropped the Archived group (HI7). Verdict:
// app defect, one cause — the MRK-46 bubbling class on a new
// surface. Each history row is a div whose onClick activates the
// chat (packages/ui/src/components/chat-history-menu.tsx, Row);
// the row's DropdownMenu is a DOM descendant, the trigger stops
// propagation but the menu items do not, so an item click also
// activates the row: archiveSession then openFromHistory (which
// patches isArchived back to false,
// packages/ui/src/composables/create-ai-chat-sessions.ts)
// cancels the archive (HI3/HI8), and fork-then-activate
// un-archives the source row (HI7). The Archived group, Restore
// item and grouping logic all exist and are unit-tested
// (chat-history-menu.vtest.tsx); only the click path is broken.
// Expected failures until row-menu items stop propagation (or
// the row activates on the title only). Case 2 archives through
// the tab context menu (which does not bubble) to set up the
// HI7 duplicate.
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts and adjusts locators).
// Fix round 1 (review F3): the history row's "More options"
// trigger is opened by a DOM click scoped to the history
// popover (`.rp-history .rp-history-row-menu`, the trigger in
// chat-history-menu.tsx) — an unscoped accessible-name tap is
// ambiguous: the right-panel strip overflow carries the same
// name (right-panel-tabs.tsx, ai_more_options) as do tree-row
// buttons, and the engine's strict single-match tap would
// never flip green even after the bubbling fix. (Emptying the
// tree filter is no longer needed for scoping.)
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
      `tf-hi3-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash HI3/HI7/HI8 history row menu", () => {
  test(
    "Archive on a history row files the chat under Archived with a Restore item",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "HI3/HI8 app defect: the row-menu item click bubbles to the row's activate handler, which un-archives/reopens the chat just archived",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("button", /chat history/i).tap();
      // Sync on the history popover's own row (the chat tab shares the
      // "New chat" text, so a text locator would be ambiguous).
      await expect
        .poll(() => tauri.evalJs(`!!document.querySelector('.rp-history .rp-history-row-menu')`))
        .toBe(true);
      await tauri.evalJs(
        `(() => { const b = document.querySelector('.rp-history .rp-history-row-menu'); if (!(b instanceof HTMLElement)) throw new Error('history row menu button not found'); b.click(); return 'opened'; })()`,
      );
      await screen.getByRole("menuitem", /^Archive$/i).tap();

      // The menu closes above the still-open popover; a correct app
      // shows the Archived group there without reopening it.
      await expect(screen.getByText("Archived")).toBeVisible();
    },
  );

  test(
    "duplicating an archived chat keeps the Archived group",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "HI7 app defect: same bubbling — Duplicate's click also activates the archived row, un-archiving the original",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      // Archive the only chat through its tab context menu (no row
      // click involved), which files it correctly.
      await screen.getByRole("tab", /new chat/i).secondaryTap();
      await screen.getByRole("menuitem", /^Archive$/i).tap();

      await screen.getByRole("button", /chat history/i).tap();
      await expect(screen.getByText("Archived")).toBeVisible();
      await tauri.evalJs(
        `(() => { const b = document.querySelector('.rp-history .rp-history-row-menu'); if (!(b instanceof HTMLElement)) throw new Error('history row menu button not found'); b.click(); return 'opened'; })()`,
      );
      await screen.getByRole("menuitem", /duplicate chat/i).tap();

      // The menu closes above the still-open popover; a correct app
      // shows the Archived group there without reopening it.
      await expect(screen.getByText("Archived")).toBeVisible();
    },
  );
});
