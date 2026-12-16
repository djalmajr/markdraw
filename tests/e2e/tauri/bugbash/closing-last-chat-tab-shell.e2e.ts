// Bugbash Close-14 (close-and-reopen-tab explore triage,
// 2026-12-16, phase 1 static): closing the only chat tab via its
// Close button left an empty panel shell — an empty tablist plus
// orphan New chat / Chat history / More options buttons, no tab
// and no panel content. Verdict: app defect. Boot guarantees a
// usable chat ("the right panel always boots onto a usable
// chat", packages/ui/src/composables/create-app-state.ts:1029
// area), but the close path does not preserve the invariant:
// closeChat -> closeSession + reconcileActiveTab
// (create-app-state.ts:1165) falls back to "no active tab" when
// neither chats nor specials remain, and the panel shell renders
// its strip/header around nothing. Expected failure until
// closing the last chat either fronts a fresh chat (the boot
// invariant, asserted here) or closes the panel entirely —
// phase 2/the product decides which; an empty shell with orphan
// buttons is the one wrong outcome either way.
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
      `trie-chat-shell-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash Close-14 closing the last chat tab", () => {
  test(
    "after closing the only chat tab a usable chat tab fronts (no empty shell)",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "Close-14 app defect: closeChat/reconcileActiveTab (create-app-state.ts:1165) can leave the panel with no active tab — strip and header buttons around empty content, breaking the boot invariant (:1029)",
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("guide.adoc").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();
      await expect(
        screen.getByRole("tab", { name: /new chat/i }),
      ).toBeVisible();

      // Scope to the chat tab: the window also has a "Close" button.
      await screen
        .getByRole("tab", { name: /new chat/i })
        .getByRole("button", { name: "Close" })
        .tap();

      // Correct behaviour per the boot invariant: a fresh usable
      // chat tab fronts (closing the whole panel cleanly would
      // also be coherent — phase 2 decides; the empty shell with
      // orphan buttons is not).
      await expect(
        screen.getByRole("tab", { name: /new chat/i }),
      ).toBeVisible();
      await expect(
        screen.getByPlaceholder("Ask about this document…"),
      ).toBeVisible();
    },
  );
});
