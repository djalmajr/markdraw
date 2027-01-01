// Bugbash IN0 (ai-inline-selection-actions explore triage,
// 2026-12-16, phase 1 static; reclassified in fix round 1,
// review F1; tightened in the decisions round): Ctrl+I on a
// selection in the notes.md editor attached "@notes.md:1-2"
// to the chat instead of opening an inline AI overlay. The
// verdict was "undecidable — product decision" because the
// sources in this repo conflict: AiInlineOverlay documented
// itself as the ⌘I widget (DJA-13, packages/ui/src/components/
// ai-inline-overlay.tsx) with INLINE_ACTIONS (Fix grammar /
// Rewrite / Translate / Summarize, Accept/Reject) while
// nothing rendered it; the palette title was "Add Selection
// to Chat" (apps/desktop/src/app.tsx, command_add_selection_
// to_chat) and the shortcut handler comment stated "⌘I
// attaches the current selection to the chat as a chip".
// DECISION (IN0/Q2, owner, 2026-12-16): attach-to-chat is the
// documented behaviour — the shortcut catalog label, the
// overlay docstring, the charter and the flow were reconciled
// with it, and the overlay stays unmounted (tracked by MRK-3).
// This probe was a plain "either behaviour passes" recorder
// (fix round 1); it now expects 'attach-to-chat': pressing
// Ctrl+I on a selection must attach it to the chat composer
// (the "@notes.md" token), and an inline overlay must NOT
// appear. It double-taps the editor to select a word (the
// engine's doubleTap is two clicks plus dblclick, which
// CodeMirror answers with a word selection) and polls the DOM.
// No model call: it stops before choosing any action.
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts and adjusts locators, notably
// how the editor selection is made in the contenteditable).
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { settled } from "../support/settled.ts";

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

// Which Ctrl+I behaviour the DOM shows after the keypress:
// 'attach-to-chat' (the selection token landed in the chat
// composer — the documented behaviour the probe expects),
// 'overlay' (an inline action button exists — would mean the
// unmounted component leaked into the DOM: a defect against
// the IN0/Q2 decision) or 'neither' (selection step failed,
// or a third behaviour). Read in the DOM so the probe reports
// which branch failed.
const CTRL_I_BEHAVIOUR =
  `(() => { const overlay = Array.prototype.some.call(document.querySelectorAll('button'), (b) => /fix grammar|rewrite/i.test(b.textContent || '')); if (overlay) return 'overlay'; const composer = document.querySelector('textarea[placeholder="Ask about this document…"]'); return composer && composer.value.includes('@notes.md') ? 'attach-to-chat' : 'neither'; })()`;

describe("bugbash IN0 Ctrl+I decision probe", () => {
  test(
    "Ctrl+I on an editor selection attaches it to the chat (documented behaviour, IN0/Q2)",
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
      // The lines of a new editor move for some 100 ms. The taps go to a line with
      // words: the middle of the editor is an empty one in some sizes of the window.
      await settled(() => tauri.evalJs(`document.querySelector('.cm-content').getBoundingClientRect().height`));
      await editor.getByText(/A short markdown file/).doubleTap();
      await expect.poll(() => tauri.evalJs(`String(getSelection())`)).not.toBe("");
      await editor.press("Control+i");

      await expect
        .poll(async () => String(await tauri.evalJs(CTRL_I_BEHAVIOUR)), {
          timeout: 10_000,
        })
        .toBe("attach-to-chat");
    },
  );
});
