// MRK-105: the empty-chat suggestions follow the open documents, like the
// empty-state title/body already do (MRK-56). Before the fix the three
// suggestions (packages/ui/src/components/ai-panel.tsx, AiEmptyState) were
// fixed strings shown even with no document open — and a selected
// suggestion is sent as the prompt text, so the wording is what the model
// receives. Decided behaviour: 0 documents → only the workspace TODO
// suggestion (none at all when no workspace is open either); 1 document →
// the three singular ones; 2+ → the plural document ones plus TODO.
// Unit proof: packages/ui/src/components/ai-panel.vtest.tsx ("AiPanel —
// context-aware suggestions (MRK-105)"). This draft proves the discriminating
// property on the app: with no document open the chat's empty state shows no
// "Summarize this document" suggestion (the workspace TODO one stays — the
// suppression is selective, not "no suggestions at all"); after opening one
// file the singular suggestion appears.
// Locators are scoped to the chat panel's empty state via evalJs
// (`.ai-panel [data-slot="empty"]`), the same scoped-DOM-query pattern as
// bugbash/chat-copy-no-document.e2e.ts; the spawn instance falls back to the
// mock provider in DEV (scripts/run-e2e.sh), so the provider-ready empty
// state — the only place suggestions render — is the state under test.
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "../../../tools/e2e-engine-tauri/src/index.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(
  fileURLToPath(new URL(".", import.meta.url)),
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
      "mrk105",
      `suggestions-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

// The suggestion button labels inside the chat panel's empty state, joined
// by newlines — "NONE" when the panel/empty state is not rendered, so a
// missing panel fails loudly instead of reading as "no suggestions".
const READ_SUGGESTIONS =
  `(() => { const p = document.querySelector('.ai-panel [data-slot="empty"]'); if (!p) return 'NONE'; return Array.prototype.slice.call(p.querySelectorAll('button')).map(function (b) { return (b.textContent || '').trim(); }).join('\\n'); })()`;

describe("MRK-105 empty-chat suggestions follow the document context", () => {
  test(
    "with no document open the document suggestions stay hidden; opening one shows them",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      // No document is open: the editor shows its empty state.
      await expect(screen.getByText("Select a file")).toBeVisible();

      // The workspace is open, so the TODO suggestion stays (the
      // suppression is selective); the document ones must not claim a
      // document that is not open.
      const before = String(await tauri.evalJs(READ_SUGGESTIONS));
      expect(before).not.toBe("NONE");
      expect(before).toContain("Find open TODOs in the workspace");
      expect(before).not.toContain("Summarize this document");
      expect(before).not.toContain("Outline the main sections");

      // Open one document: the singular suggestion appears (and the empty
      // state is still the empty state — no message was sent).
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").tap();
      await expect
        .poll(async () => String(await tauri.evalJs(READ_SUGGESTIONS)), {
          timeout: 10_000,
        })
        .toContain("Summarize this document");
      const after = String(await tauri.evalJs(READ_SUGGESTIONS));
      expect(after).toContain("Outline the main sections");
      expect(after).not.toContain("Summarize these documents");
    },
  );
});
