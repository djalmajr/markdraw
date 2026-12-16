// Bugbash F10 (stage C2 triage): with guide.adoc open, "Split
// editor" added an empty "Select a file" pane, disabled the view
// tabs and dropped the footer breadcrumb/word count and chat chip.
// Verdict: NOT a defect — intended behaviour. `splitFromActive`
// (packages/ui/src/composables/create-pane-manager.ts) deliberately
// opens a NEW EMPTY pane and makes it active "so subsequent
// file-tree clicks land there, matching VS Code's split-and-focus
// behavior"; the toolbar/footer/chat chip render the ACTIVE pane,
// which is the empty one until a file is picked. Probe run 1: after
// the split, clicking notes.md lands it in pane 2 while guide.adoc
// stays in pane 1. This test pins the intended behaviour.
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
      `f10-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash F10 split editor", () => {
  test(
    "Split editor opens an empty active pane that takes the next tree click",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");

      await nav.getByText("guide.adoc").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();

      await screen.getByRole("button", /split editor/i).tap();

      // Pane 1 keeps guide.adoc; pane 2 is the new empty pane.
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();
      await expect(screen.getByText("Select a file")).toBeVisible();

      // The next tree click lands in the new pane (split-and-focus).
      await nav.getByText("notes.md").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();
    },
  );
});
