// MRK-153 — files opened in a row: the last one shows its own content.
//
// Seen twice in the real app: a double click on a file of the tree and then a
// click on another left the last file empty, with the mode buttons disabled,
// until its tab was activated again. The taps below go one after the other with
// no wait between them, so each open lands while the previous file still loads.
// The model test of the same gestures, with every order of the answers, is
// packages/ui-races/tests/open-files-in-a-row.tear.ts.
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { fileTabs } from "./support/locators.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const SAMPLE = join(PROJECT_ROOT, "apps/desktop/e2e/fixtures/sample-workspace");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "open-files-in-a-row");

/** Each file and the title that only its own preview shows. */
const FILES = [
  { name: "notes.md", title: "Sample notes" },
  { name: "guide.adoc", title: "Sample guide" },
  { name: "README.md", title: "Sample workspace" },
] as const;
const ROUNDS = 6;

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    try {
      cpSync(SAMPLE, root, { recursive: true });
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByRole("navigation").getByText("notes.md")).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

describe("open-file-from-tree: files opened in a row", () => {
  test(
    "open-file-from-tree: files opened with no wait right after the folder opens leave the last one loaded",
    { platforms: ["tauri"] },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const tree = screen.getByRole("navigation");
      await tree.getByText("guide.adoc").tap();
      await tree.getByText("README.md").doubleTap();
      await tree.getByText("guide.adoc").tap();

      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();
      await expect(fileTabs(screen, "guide.adoc")).toHaveCount(1);
      await expect(fileTabs(screen, "README.md")).toHaveCount(1);
      await expect(screen.getByRole("tab", "Edit & Preview")).toBeEnabled();
    },
  );

  test(
    "open-file-from-tree: a double click and then quick clicks on other files leave the last one loaded",
    { platforms: ["tauri"] },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const tree = screen.getByRole("navigation");
      for (let round = 0; round < ROUNDS; round += 1) {
        // The last file changes on every round, so each one gets its turn.
        const [pinned, passing, last] = [0, 1, 2].map((i) => FILES[(round + i) % FILES.length]!);
        await tree.getByText(pinned!.name).doubleTap();
        await tree.getByText(passing!.name).tap();
        await tree.getByText(last!.name).tap();

        await expect(fileTabs(screen, last!.name)).toHaveCount(1);
        await expect(screen.getByRole("heading", last!.title)).toBeVisible();
        await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
        await expect(screen.getByRole("tab", "Edit & Preview")).toBeEnabled();
        await expect(screen.getByRole("tab", "Preview")).toBeEnabled();
      }
    },
  );

  test(
    "open-file-from-tree: a folder opened while a file loads does not leave that file empty",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      // Long enough to still be loading when the folder opens.
      const parts = Array.from({ length: 3000 }, (_, i) => `== Part ${i}\n\nSome *text* of part ${i}.\n`);
      writeFileSync(join(wsRoot, "big.adoc"), `= Big document\n\n${parts.join("\n")}`);
      const tree = screen.getByRole("navigation");
      await tree.getByText("big.adoc").tap();
      await tauri.evalJs(`await window.__DEV__.openFolder(${JSON.stringify(join(wsRoot, "partials"))}); 'opened'`);

      await expect(tree.getByText("intro.adoc")).toBeVisible();
      await expect(screen.getByRole("tab", "Edit & Preview")).toBeEnabled({ timeout: 15_000 });
      await expect(screen.getByRole("heading", "Big document")).toBeVisible({ timeout: 15_000 });
    },
  );
});
