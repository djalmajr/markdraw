// Bugbash AT5 (MRK-61): Escape after an unmatched "/zz" cleared the whole
// composer. The Escape of the "/", "$" and "@" searches only ran while the
// list had an entry; without one the key reached the branch that abandons an
// edit, and that empties the text. Now Escape closes the search first, and
// only an edit in progress is abandoned with its text. Unit proof:
// packages/ui/src/components/ai-panel-conversation.vtest.tsx.
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";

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
  for (const text of ["/zz", "$zz-none", "see @zz-none"]) test(
    `Escape with the unmatched search ${text} keeps the composer text`,
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const composer = screen.getByPlaceholder(/ask about|ask anything/i);
      await composer.fill(text);
      await composer.press("Escape");

      const value = String(
        await tauri.evalJs(
          `(() => { const t = document.querySelector('textarea.ai-composer-input'); return t ? t.value : ''; })()`,
        ),
      );
      expect(value).toBe(text);
    },
  );
});
