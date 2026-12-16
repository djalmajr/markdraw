// Bugbash F2 (edit-save-document explore triage, 2026-12-16, phase 1
// static): after typing made Undo available, cycling Edit → Preview →
// Edit & Preview kept the edit but Undo/Redo came back disabled.
// Verdict: app defect. The editor only mounts outside Preview
// (packages/ui/src/components/pane-view.tsx, `editorMode() !==
// "preview"`), and each mount creates a fresh CodeMirror history
// (packages/ui/src/components/editor.tsx, `history(...)` extension;
// canUndo from `undoDepth(state) > 0`), so a Preview round-trip resets
// the undo stack while the text survives in the pane buffer.
// Expected failure until history survives the mode switch.
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts and adjusts locators).
// Phase 2 (2026-12-16): does NOT reproduce — Undo stays available
// across the Edit → Preview → Edit round-trip on the app
// (UNEXPECTED_PASS with the old fail mark), so this draft is now
// a plain pin. Whatever preserves/restores history across the
// Preview unmount on current code, the explore symptom is gone.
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
      `esd-f2-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash F2 undo history across mode switch", () => {
  test(
    "Undo stays available after an Edit → Preview → Edit round-trip",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").tap();
      // Mode tabs stay disabled while the file converts; poll until enabled.
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
      await screen.getByRole("tab", "Edit").tap();

      const editor = screen
        .getByRole("textbox")
        .filter({ hasText: "Sample notes" });
      await editor.pressSequentially("q");
      await expect(screen.getByRole("button", /undo/i)).toBeEnabled();

      await screen.getByRole("tab", "Preview").tap();
      await screen.getByRole("tab", "Edit & Preview").tap();

      // Correct behaviour: the edit is still there and still undoable.
      await expect(screen.getByRole("button", /undo/i)).toBeEnabled();
    },
  );
});
