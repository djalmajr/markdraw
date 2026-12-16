// Bugbash IN0 (ai-inline-selection-actions explore triage,
// 2026-12-16, phase 1 static): Ctrl+I on a selection in the
// notes.md editor attached "@notes.md:1-2" to the chat instead
// of opening the inline AI overlay the charter (and the
// catalog label "Inline AI on selection") promises. Verdict:
// app defect (missing wiring). The overlay and its store
// exist — AiInlineOverlay documents itself as "the floating
// widget anchored to the editor selection (DJA-13, ⌘I)" with
// INLINE_ACTIONS (Fix grammar / Rewrite / Translate /
// Summarize, Accept/Reject) in packages/ui/src/components/
// ai-inline-overlay.tsx, and create-app-state.ts builds the
// store (aiInline) — but nothing renders AiInlineOverlay and
// nothing opens it: the ai.inlineAction handler bound to
// Ctrl+I (ai.inlineAction, Ctrl+I in packages/core/src/
// keyboard-shortcuts.ts) instead calls attachSelectionToChat
// (apps/desktop/src/app.tsx), the "add selection to chat"
// path. This draft stops at the overlay menu appearing (no
// model call): it double-taps the editor to select a word
// (the engine's doubleTap is two clicks plus dblclick, which
// CodeMirror answers with a word selection), presses Ctrl+I,
// and expects an inline action. Expected failure until the
// overlay is mounted and Ctrl+I opens it (or the catalog and
// charter are reconciled the other way — see the batch-f
// report's open questions; either resolution makes this
// draft's expectation false-by-design and closable).
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts and adjusts locators, notably
// how the editor selection is made in the contenteditable).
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
      `tf-in0-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash IN0 Ctrl+I inline overlay", () => {
  test(
    "Ctrl+I on an editor selection opens the inline AI actions",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "IN0 app defect: AiInlineOverlay/store exist (DJA-13) but are never mounted or opened; Ctrl+I is wired to attach-selection-to-chat instead",
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("navigation").getByText("notes.md").tap();
      await screen.getByRole("tab", "Edit").tap();

      const editor = screen
        .getByRole("textbox")
        .filter({ hasText: "Sample notes" });
      await editor.doubleTap();
      await editor.press("Control+i");

      await expect(
        screen.getByRole("button", /fix grammar|rewrite/i),
      ).toBeVisible();
    },
  );
});
