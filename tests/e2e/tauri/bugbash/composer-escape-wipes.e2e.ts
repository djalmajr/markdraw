// Bugbash AT5 (ai-attachments-and-context explore triage,
// 2026-12-16, phase 1 static): Escape after typing an unmatched
// "/zz" cleared the whole composer. Verdict: app defect. The
// slash/skill/mention Escape branches in onKeyDown
// (packages/ui/src/components/ai-panel.tsx) only fire while the
// list has matches (`slashQuery() !== null &&
// slashMatches().length`); with zero matches the key falls
// through to the catch-all Escape branch, which calls
// cancelEditing() — designed to abandon an edit-and-resend —
// and that empties the input even when nothing is being edited.
// The matching-list case is pinned correctly by the unit test
// "Escape closes the list without touching the composer text"
// (ai-panel.vtest.tsx); the zero-match case is the gap.
// Expected failure until Escape outside an edit preserves a
// plain draft.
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
      `tf-at5-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash AT5 composer Escape", () => {
  test(
    "Escape with an unmatched '/' query keeps the composer text",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "AT5 app defect: zero-match Escape falls through to cancelEditing, which empties a plain composer draft",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const composer = screen.getByPlaceholder("Ask about this document…");
      await composer.fill("/zz");
      await composer.press("Escape");

      const value = String(
        await tauri.evalJs(
          `(() => { const t = document.querySelector('textarea.ai-composer-input'); return t ? t.value : ''; })()`,
        ),
      );
      expect(value).toBe("/zz");
    },
  );
});
