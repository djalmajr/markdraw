// Bugbash AE10 (ai-empty-states explore triage, 2026-12-16,
// phase 1 static): activating an empty-state suggestion replaced
// text the user had already typed into the composer, silently
// discarding the unsent draft. Verdict: app defect (low).
// fillComposer (packages/ui/src/components/ai-panel.tsx:255)
// unconditionally setInput(text) — designed to load a suggestion
// into an empty composer ("fills the composer from an
// empty-state suggestion without sending", ai-panel.vtest.tsx),
// with no guard for a non-empty draft: an unrelated typed draft
// is overwritten with no confirmation and no way back. The
// assertion is preservation, not a specific remedy: appending,
// completing-at-caret, or asking first all keep the user's text
// in the composer value.
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts and adjusts locators. Note:
// suggestions render only in the provider-ready empty state
// (AiEmptyState, ai-panel.tsx); phase 2 confirms that state in
// the spawn instance, where the explore run had a real endpoint).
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
      `tg-ae10-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

const READ_COMPOSER_VALUE =
  `(() => { const t = document.querySelector('.ai-composer-input'); return t ? t.value : ''; })()`;

describe("bugbash AE10 suggestion activation vs an unsent draft", () => {
  test(
    "activating a suggestion does not discard an unrelated typed draft",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "AE10 app defect: fillComposer unconditionally replaces the composer input (ai-panel.tsx:255), discarding a non-empty draft when a suggestion is activated",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("guide.adoc").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();

      const composer = screen.getByPlaceholder("Ask about this document…");
      await composer.fill("my own question draft");
      await expect(composer).toHaveValue("my own question draft");

      await screen
        .getByRole("button", { name: "Outline the main sections" })
        .tap();

      // The user's text must survive in some form (appended,
      // completed around, or left for confirmation) — read the
      // DOM value because the remedy's exact shape is the fixer's.
      await expect
        .poll(async () => String(await tauri.evalJs(READ_COMPOSER_VALUE)), {
          timeout: 10_000,
        })
        .toContain("my own question draft");
    },
  );
});
