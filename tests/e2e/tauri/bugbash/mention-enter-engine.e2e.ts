// Bugbash AT0 (ai-attachments-and-context explore triage, 2026-12-16,
// phase 1 static): with the @-mention list open, ArrowDown + Enter
// inserted a newline ("@gu\n") instead of accepting the highlighted
// guide.adoc entry. Verdict: engine artifact, app side correct.
// The composer's onKeyDown (packages/ui/src/components/ai-panel.tsx,
// mention branch) preventDefaults Enter and calls selectMention —
// the same path pinned by the unit test "Enter on index 0 inserts
// the pinned root mention" (ai-panel.vtest.tsx). The engine of the
// time typed the newline of the textarea even though the app had
// prevented the key; e2e-tauri 0.4.0 does not, so this test is a
// plain regression.
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { mentionEntry } from "../support/locators.ts";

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
      `tf-at0-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash AT0 mention Enter acceptance", () => {
  test(
    "Enter with the mention list open accepts the entry instead of inserting a newline",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const composer = screen.getByPlaceholder(/ask about|ask anything/i);
      await composer.fill("@gu");
      await expect(mentionEntry(screen, "guide.adoc")).toBeVisible();
      await composer.press("ArrowDown");
      await composer.press("Enter");

      const value = String(
        await tauri.evalJs(
          `(() => { const t = document.querySelector('textarea.ai-composer-input'); return t ? t.value : ''; })()`,
        ),
      );
      expect(value).toContain("@guide.adoc");
      expect(value.endsWith("\n")).toBe(false);
    },
  );
});
