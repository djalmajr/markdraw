// MRK-130 #8: a 1/1 editor Find result must also produce exactly one
// CodeMirror `.cm-search-match` decoration with the queried text.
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
      `mrk130-find-highlight-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

const editorText = async (
  tauri: TauriFixtures["tauri"],
): Promise<string> =>
  String(
    await tauri.evalJs(
      `(() => { const cm = document.querySelector('.cm-content'); return cm ? cm.textContent : ''; })()`,
    ),
  );

const highlightedMatches = async (
  tauri: TauriFixtures["tauri"],
): Promise<string[]> =>
  JSON.parse(
    String(
      await tauri.evalJs(
        `JSON.stringify(Array.prototype.slice.call(document.querySelectorAll('.cm-content .cm-search-match')).map(function (match) { return (match.textContent || '').trim(); }))`,
      ),
    ),
  ) as string[];

describe("bugbash MRK-130 #8 editor Find highlight", () => {
  test(
    "MRK-130 #8: Find in editor Section A shows 1/1 and one highlighted match",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").tap();
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled({
        timeout: 10_000,
      });
      await screen.getByRole("tab", "Edit").tap();
      await expect(screen.getByRole("tab", "Edit")).toBeSelected({
        timeout: 10_000,
      });
      await expect
        .poll(() => editorText(tauri), { timeout: 10_000 })
        .toContain("Section A");

      await screen.getByRole("button", /find in editor/i).tap();
      await screen.getByPlaceholder("Find in editor...").fill("Section A");

      await expect
        .poll(
          async () =>
            String(
              await tauri.evalJs(
                `(() => { const count = document.querySelector('.editor-search-scope .search-count'); return count ? count.textContent.trim() : ''; })()`,
              ),
            ),
          { timeout: 10_000 },
        )
        .toBe("1/1");
      await expect
        .poll(() => highlightedMatches(tauri), { timeout: 10_000 })
        .toEqual(["Section A"]);
    },
  );
});
