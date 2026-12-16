// Bugbash TB5 (toolbar-menu-and-native-menu explore triage, 2026-12-16,
// phase 1 static): Undo stayed enabled in notes.md after a
// README.md round-trip with no edits made (Redo correctly
// disabled). Verdict: app defect, mechanism proven against the
// bundled CodeMirror history source. The editor swaps in loaded
// content with a whole-document dispatch tagged only with the
// app's own externalContentSwap annotation (content effect in
// packages/ui/src/components/editor.tsx, `externalContentSwap.of`). 
// That annotation suppresses onChange, but CodeMirror's history
// field records every change unless it carries
// Transaction.addToHistory === false
// (packages/ui/node_modules/@codemirror/commands/dist/index.js,
// history update: `tr.annotation(Transaction.addToHistory) ===
// false` early-return) — the swap does not set it. So the load
// swap itself becomes an undoable event: canUndo (undoDepth > 0,
// emitHistoryState in editor.tsx) is true after any file switch
// whose content differs, and Undo would revert the editor to the
// pre-load document. Expected failure until the swap is excluded
// from history. (Sibling of the F2 undo-lost-on-mode-switch
// draft: same history lifecycle, opposite symptom.)
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts and adjusts locators).
// Phase 2 (2026-12-16): this exact path (Edit mounted, tree
// round-trip) does NOT reproduce — Undo correctly stays disabled
// (UNEXPECTED_PASS with the old fail mark), so the draft is now a
// plain pin. The swap-recording mechanism still reproduces via
// the tab-switch path (PV-15, undo-enabled-after-switch.e2e.ts),
// which keeps its fail mark; tree loads apparently recreate the
// editor/history cleanly where tab switches reuse it.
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
      `bd-tb5-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash TB5 Undo after load", () => {
  test(
    "Undo is disabled after a file round-trip with no edits",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      const editorText = async () =>
        String(
          await tauri.evalJs(
            `(() => { const cm = document.querySelector('.cm-content'); return cm ? cm.textContent : ''; })()`,
          ),
        );
      // Enter Edit first so the editor is mounted during the round-trip:
      // in Preview it is unmounted and no content swap ever reaches
      // CodeMirror (the state the explore run actually exercised).
      await nav.getByText("notes.md").tap();
      // Mode tabs stay disabled while the file converts; poll until enabled.
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
      await screen.getByRole("tab", "Edit").tap();
      await expect
        .poll(editorText, { timeout: 10_000 })
        .toContain("title: Sample notes");
      await nav.getByText("README.md").tap();
      await expect
        .poll(editorText, { timeout: 10_000 })
        .toContain("# Sample workspace");
      await nav.getByText("notes.md").tap();
      await expect
        .poll(editorText, { timeout: 10_000 })
        .toContain("title: Sample notes");

      await expect(screen.getByRole("button", /undo/i)).toBeDisabled();
    },
  );
});
