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
// HI7 duplicate. "Archived" stays on screen for about 200 ms after
// the item is clicked, until the click that reached the row closes
// the popover, so each case reads the history after opening it again.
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
import type { Screen, TestAPI, TestFixtures, WorkerFixtures } from "e2e";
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

/** The groups the history popover shows, each with its number of chats. */
async function readHistory(
  tauri: TauriFixtures["tauri"],
): Promise<Record<string, number>> {
  return JSON.parse(
    String(
      await tauri.evalJs(
        `(() => { const groups = {}; let label = ''; for (const el of document.querySelectorAll('.rp-history .rp-history-group-label, .rp-history .rp-history-row')) { if (el.classList.contains('rp-history-row')) groups[label]++; else { label = el.textContent.trim(); groups[label] = 0; } } return JSON.stringify(groups); })()`,
      ),
    ),
  ) as Record<string, number>;
}

/** Opens the menu of the first chat of a group in the history popover. */
async function openHistoryRowMenu(
  tauri: TauriFixtures["tauri"],
  group: string,
): Promise<void> {
  await tauri.evalJs(
    `(() => { const label = Array.from(document.querySelectorAll('.rp-history .rp-history-group-label')).find((el) => el.textContent.trim() === ${JSON.stringify(group)}); const button = label?.nextElementSibling?.querySelector('.rp-history-row-menu'); if (!(button instanceof HTMLElement)) throw new Error('no chat menu under ' + ${JSON.stringify(group)}); button.click(); })()`,
  );
}

/**
 * Closes the history and opens it again. A menu item leaves the popover as it
 * was for about 200 ms, "Archived" included, before the click that reached the
 * row closes it: only a new one shows what the app ended with.
 */
async function reopenHistory(
  screen: Screen,
  tauri: TauriFixtures["tauri"],
): Promise<void> {
  await expect(screen.getByRole("menuitem")).toHaveCount(0);
  const isOpen = () =>
    tauri.evalJs(`document.querySelector('.rp-history') !== null`);
  if (await settled(isOpen)) await tauri.press("Escape");
  await expect.poll(isOpen).toBe(false);
  await screen.getByRole("button", /chat history/i).tap();
  await expect.poll(isOpen).toBe(true);
}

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
      await expect.poll(() => readHistory(tauri)).toEqual({ Today: 1 });
      await openHistoryRowMenu(tauri, "Today");
      await screen.getByRole("menuitem", /^Archive$/i).tap();

      await reopenHistory(screen, tauri);
      expect(await settled(() => readHistory(tauri))).toMatchObject({
        Archived: 1,
      });
      await openHistoryRowMenu(tauri, "Archived");
      await expect(screen.getByRole("menuitem", /restore/i)).toBeVisible();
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
      await expect
        .poll(() => readHistory(tauri))
        .toEqual({ Today: 1, Archived: 1 });
      await openHistoryRowMenu(tauri, "Archived");
      await screen.getByRole("menuitem", /duplicate chat/i).tap();

      // The copy joins Today; the original stays archived.
      await reopenHistory(screen, tauri);
      expect(await settled(() => readHistory(tauri))).toEqual({
        Today: 2,
        Archived: 1,
      });
    },
  );
});
