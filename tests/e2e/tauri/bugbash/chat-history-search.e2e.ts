// Bugbash HI2/AT11 (ai-history-threads + ai-attachments-and-
// context explore triage, 2026-12-16, phase 1 static): (1) typing
// a chat's displayed title ("New chat") into "Search chats…"
// removed every row; (2) a no-match query showed "No chats yet"
// although chats exist. Verdict: app defect, one cause each.
// (1) Rows display `s.title || defaultTitle` (ChatHistoryMenu
// label, packages/ui/src/components/chat-history-menu.tsx), but
// searchChatSessions (packages/core/src/ai-chat-sessions.ts)
// matches only the stored title — untitled chats store "" and
// render the localized default, so their visible name is
// unsearchable. (2) The popover's isEmpty() is true for any
// empty grouping — zero chats and zero matches render the same
// ai_history_empty text ("No chats yet",
// chat-history-menu.tsx), conflating the two states. Expected
// failures until search matches the displayed label and the
// no-match state reads differently from the no-chats state
// (exact wording is the fixer's choice; case 2 pins only that
// "No chats yet" does not appear when chats exist).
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
      `tf-hi2-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

// The displayed "New chat" label exists as tab, history row and
// elsewhere, so text locators on it are ambiguous; read the
// history list's DOM text instead (same pattern as the untitled
// sibling draft).
const HISTORY_TEXT_JS = `(() => { const el = document.querySelector('.rp-history-list'); return el ? (el.textContent || '') : ''; })()`;

describe("bugbash HI2 chat history search", () => {
  test(
    "searching a chat's displayed title keeps its row",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "HI2 app defect: searchChatSessions matches the stored title only, so the displayed default title of an untitled chat is unsearchable",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("button", /chat history/i).tap();
      expect(String(await tauri.evalJs(HISTORY_TEXT_JS))).toContain("New chat");
      await screen.getByPlaceholder("Search chats…").fill("New chat");
      expect(String(await tauri.evalJs(HISTORY_TEXT_JS))).toContain("New chat");
    },
  );

  test(
    "a no-match search does not claim 'No chats yet' while chats exist",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "AT11 app defect: the filtered-empty state reuses the no-chats-yet text, conflating no matches with no chats at all",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("button", /chat history/i).tap();
      expect(String(await tauri.evalJs(HISTORY_TEXT_JS))).toContain("New chat");
      await screen.getByPlaceholder("Search chats…").fill("zzqx");
      await expect(screen.getByText("No chats yet")).toHaveCount(0);
    },
  );
});
