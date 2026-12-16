// Bugbash F2 (stage C2 triage): clicking a collapsed folder row
// ("diagramas") did not expand it, and clicking the expanded row did
// not collapse it. Verdict: NOT a defect — intended behaviour.
// FileTreeItem.handleClick (packages/ui/src/components/
// file-tree-item.tsx) selects/focuses a folder row WITHOUT expanding
// ("Expansion is the chevron's job (or a double-click), keeping select
// and expand separate"); the chevron span toggles (handleChevronClick)
// and handleDoubleClick toggles too. This test pins the intended
// behaviour so a future change has to update it deliberately.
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
      `f2-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash F2 folder row click", () => {
  test(
    "folder row click focuses without expanding; double-click expands",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      const child = nav.getByText("arquitetura");

      await expect(child).toBeHidden();
      await nav.getByText("diagramas").tap();
      // Intended: a single click selects/focuses the folder only.
      await expect(child).toBeHidden();

      await nav.getByText("diagramas").doubleTap();
      await expect(child).toBeVisible();
    },
  );
});
