// Bugbash IN0 (ai-inline-selection-actions explore triage,
// 2026-12-16, phase 1 static; reclassified in fix round 1,
// review F1): Ctrl+I on a selection in the notes.md editor
// attached "@notes.md:1-2" to the chat instead of opening an
// inline AI overlay. Verdict: undecidable — product
// decision (the sources in this repo conflict). For the
// overlay: AiInlineOverlay documents itself as "the floating
// widget anchored to the editor selection (DJA-13, ⌘I)" with
// INLINE_ACTIONS (Fix grammar / Rewrite / Translate /
// Summarize, Accept/Reject) in packages/ui/src/components/
// ai-inline-overlay.tsx, create-app-state.ts builds the store
// (aiInline), and nothing renders AiInlineOverlay. Against
// it, user-facing by-design sources define the same command
// id ai.inlineAction (Ctrl+I in packages/core/src/
// keyboard-shortcuts.ts, label "Inline AI on selection" —
// ambiguous between the two) the other way: the palette
// title is "Add Selection to Chat" (apps/desktop/src/
// app.tsx, command_add_selection_to_chat) and the shortcut
// handler comment states "⌘I attaches the current selection
// to the chat as a chip" and calls attachSelectionToChat.
// Without a DJA-13 spec outside this repo, "overlay exists
// but unmounted" is not a proven defect. CHOICE (fix round
// 1): keep this as a plain probe (not removed, not
// fail-marked): it double-taps the editor to select a word
// (the engine's doubleTap is two clicks plus dblclick, which
// CodeMirror answers with a word selection), presses Ctrl+I,
// and records which documented behaviour exists — overlay
// action buttons in the DOM, or the "@notes.md" token in the
// chat composer — passing under either and failing only if
// neither appears (selection step or a third behaviour;
// phase 2 reads which branch from the DOM snapshot). No
// model call either way: it stops before choosing an action.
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

// Which documented Ctrl+I behaviour the DOM shows after the
// keypress: 'overlay' (an inline action button exists),
// 'attach-to-chat' (the selection token landed in the chat
// composer), or 'neither' (selection step failed, or a third
// behaviour). Read in the DOM because the probe must pass
// under either documented behaviour.
const CTRL_I_BEHAVIOUR =
  `(() => { const overlay = Array.prototype.some.call(document.querySelectorAll('button'), (b) => /fix grammar|rewrite/i.test(b.textContent || '')); if (overlay) return 'overlay'; const composer = document.querySelector('textarea[placeholder="Ask about this document…"]'); return composer && composer.value.includes('@notes.md') ? 'attach-to-chat' : 'neither'; })()`;

describe("bugbash IN0 Ctrl+I decision probe", () => {
  test(
    "Ctrl+I on an editor selection attaches to chat or opens the inline overlay (records which; product decision pending)",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("navigation").getByText("notes.md").tap();
      // Mode tabs stay disabled while the file converts; poll until enabled.
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
      await screen.getByRole("tab", "Edit").tap();

      const editor = screen
        .getByRole("textbox")
        .filter({ hasText: "Sample notes" });
      await editor.doubleTap();
      await editor.press("Control+i");

      await expect
        .poll(async () => String(await tauri.evalJs(CTRL_I_BEHAVIOUR)), {
          timeout: 10_000,
        })
        .not.toBe("neither");
    },
  );
});
