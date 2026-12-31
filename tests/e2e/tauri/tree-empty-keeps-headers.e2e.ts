// MRK-418: when the tree shows nothing, the header of each open folder
// stays on the screen with its menu, and the sentence comes below it.
// (The vitest cases in packages/ui/src/components/file-tree.vtest.tsx
// cover the three empty states; this is the one case in the real window.)
// The defect: the empty state replaced the whole list, so the header —
// the way back to the folder's menu — left with it.
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { openWorkspaceMenu } from "./support/workspace-menu.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..");
const SAMPLE = join(PROJECT_ROOT, "apps/desktop/e2e/fixtures/sample-workspace");

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    const root = join(
      PROJECT_ROOT,
      ".tmp",
      "tree-empty",
      `ws-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("the empty tree keeps its header (MRK-418)", () => {
  test(
    "a filter that finds nothing keeps the header, and its menu still opens below the sentence",
    { platforms: ["tauri"], tags: ["tree"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const tree = screen.getByRole("navigation");
      await screen.getByRole("textbox", /filtrar|filter/i).fill("zzz");

      // The sentence says the filter found nothing (the text of one of the
      // three languages the app ships); the rows are off the screen.
      await expect(screen.getByText(/matches|coincide|corresponde/i)).toBeVisible();
      await expect(tree.getByText("notes.md")).toBeHidden();

      // The header stayed with the sentence: its menu is the one the person
      // needs when the filter hides the way — it opens from where it was.
      await openWorkspaceMenu(screen, tauri);
      await expect(screen.getByRole("menuitem", /new file/i)).toBeVisible();
      await expect(screen.getByRole("menuitem", /copy path/i)).toBeVisible();
    },
  );
});
