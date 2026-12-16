// Bugbash F1 (edit-save-document explore triage, 2026-12-16, phase 1
// static): after typing in notes.md no unsaved-changes indicator was
// visible anywhere. Verdict: NOT a defect — the app autosaves 1s after
// the last edit (apps/desktop/src/lib/file-autosave.ts, 1000ms debounce)
// and the dirty signals that exist (tab dot in
// packages/ui/src/components/tab-bar.tsx, tree "*" in
// packages/ui/src/components/file-tree-item.tsx) are transient by
// design: by the time a model-or-human-paced observer looks again, the
// save already landed and the marker is already gone. This test pins
// the intended model: typing persists to disk on its own.
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts and adjusts locators, notably the
// editor textbox, whose CodeMirror content has no accessible name).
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
      `esd-f1-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash F1 autosave model", () => {
  test(
    "a typed edit persists to disk without any explicit save step",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").tap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();

      await screen.getByRole("tab", "Edit").tap();
      const editor = screen
        .getByRole("textbox")
        .filter({ hasText: "Sample notes" });
      await editor.pressSequentially("z");

      // The autosave (1s debounce) writes the buffer by itself; poll
      // the real file through the backend until the marker lands.
      const path = `${wsRoot}/notes.md`;
      let saved = "";
      for (let i = 0; i < 20; i++) {
        saved = (await tauri.invoke("read_file", { path })) as string;
        if (saved.startsWith("z")) break;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      expect(saved.startsWith("z")).toBe(true);
    },
  );
});
