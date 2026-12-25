// Bugbash HI2/AT11 (ai-history-threads + ai-attachments-and-context explore
// triage, 2026-12-16), fixed in MRK-58 and MRK-59: "Search chats…" compared the
// stored title, which an untitled chat does not have, so its name on the screen
// ("New chat") was never found; and a search without a match said "No chats
// yet" although there were chats.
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
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("button", /chat history/i).tap();
      expect(String(await tauri.evalJs(HISTORY_TEXT_JS))).toContain("New chat");
      await screen.getByPlaceholder("Search chats…").fill("New chat");
      expect(await settled(async () => String(await tauri.evalJs(HISTORY_TEXT_JS)))).toContain("New chat");
    },
  );

  test(
    "a no-match search does not claim 'No chats yet' while chats exist",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("button", /chat history/i).tap();
      expect(String(await tauri.evalJs(HISTORY_TEXT_JS))).toContain("New chat");
      await screen.getByPlaceholder("Search chats…").fill("zzqx");
      await expect
        .poll(async () => String(await tauri.evalJs(HISTORY_TEXT_JS)))
        .toBe("No chat matches your search.");
    },
  );
});
