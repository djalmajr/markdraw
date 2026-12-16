// Bugbash CP-13 + CP-14 (command-palette-run explore triage,
// 2026-12-16, phase 1 static): CP-13 — Chat history search never
// matched: "new", "New", "new chat", "NEW CHAT" all hid the two
// listed "New chat" entries; CP-14 — a no-match query showed "No
// chats yet" although chats exist. Verdict: app defect (one
// dialog, two facets). CP-13: untitled sessions carry title ""
// (createSession in
// packages/ui/src/composables/create-ai-chat-sessions.ts:350;
// auto-title only after the first user message at :264), the menu
// displays them via the "New chat" fallback
// (packages/ui/src/components/chat-history-menu.tsx:63 `s.title ||
// props.defaultTitle`), but searchChatSessions filters the RAW
// title (packages/core/src/ai-chat-sessions.ts:390, filter at
// :396) — "" never contains "new", so displayed text is
// unsearchable. CP-14: the empty paragraph is unconditional on
// the filtered grouping (chat-history-menu.tsx:150-151), reusing
// the genuinely-empty "No chats yet" for no-match searches.
// Expected failure until search matches the displayed label
// (fallback title included) and no-match gets its own message.
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts and adjusts locators; the
// history list is read via DOM because the strip tab shares the
// "New chat" name).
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
      `trie-history-search-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

const HISTORY_TEXT_JS = `(() => { const el = document.querySelector('.rp-history-list'); return el ? (el.textContent || '') : ''; })()`;

describe("bugbash CP-13/CP-14 chat history search", () => {
  test(
    "searching 'new' keeps the listed untitled New chat entries",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "CP-13 app defect: searchChatSessions filters the raw persisted title ('' for untitled sessions, ai-chat-sessions.ts:396) while the menu displays the 'New chat' fallback (chat-history-menu.tsx:63), so displayed text never matches",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("button", { name: /chat history/i }).tap();
      const search = screen.getByPlaceholder("Search chats…");
      await expect(search).toBeVisible();

      // Control: the untitled boot chat is listed as "New chat".
      expect(String(await tauri.evalJs(HISTORY_TEXT_JS))).toContain("New chat");

      await search.fill("new");
      // Correct behaviour: the displayed label is searchable.
      expect(String(await tauri.evalJs(HISTORY_TEXT_JS))).toContain("New chat");
    },
  );

  test(
    "a no-match query says no matching chats, not 'No chats yet'",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "CP-14 app defect (copy, low): the filtered-empty state reuses ai_history_empty 'No chats yet' (chat-history-menu.tsx:150-151) even when chats exist but none match",
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("button", { name: /chat history/i }).tap();
      const search = screen.getByPlaceholder("Search chats…");
      await expect(search).toBeVisible();

      await search.fill("zzz-none");
      await expect(screen.getByText(/no matching/i)).toBeVisible();
    },
  );
});
