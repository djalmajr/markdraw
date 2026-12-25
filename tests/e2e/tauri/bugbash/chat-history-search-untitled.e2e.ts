// Bugbash CP-13 + CP-14 (command-palette-run explore triage, 2026-12-16), fixed
// in MRK-58 and MRK-59: "new" in "Search chats…" hid the listed "New chat"
// entries, and a search without a match said "No chats yet". The history list
// is read by the DOM because the tab of the chat has the same name.
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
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
      expect(await settled(async () => String(await tauri.evalJs(HISTORY_TEXT_JS)))).toContain("New chat");
    },
  );

  test(
    "a no-match query says that no chat matches, not 'No chats yet'",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("button", { name: /chat history/i }).tap();
      const search = screen.getByPlaceholder("Search chats…");
      await expect(search).toBeVisible();

      await search.fill("zzz-none");
      await expect(screen.getByText("No chat matches your search.")).toBeVisible();
    },
  );
});
