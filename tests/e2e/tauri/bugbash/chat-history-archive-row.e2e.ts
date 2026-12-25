// Bugbash HI3/HI7/HI8 (ai-history-threads explore triage, 2026-12-16), fixed
// in MRK-57: "Archive" in the menu of a history row left no Archived group and
// no Restore item (HI3), opened a chat that had no tab (HI8), and "Duplicate
// chat" on an archived one took the original out of Archived (HI7). The menu
// was inside the row (packages/ui/src/components/chat-history-menu.tsx), so
// the click on an item also opened the chat of the row. Each case reads the
// history after opening it again: only a new one shows what the app ended with.
// The menu of a row is opened by a DOM click scoped to the history popover.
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

/** Closes the history and opens it again, to read what the app ended with. */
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
