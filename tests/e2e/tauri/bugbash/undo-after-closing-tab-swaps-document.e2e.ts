// Bugbash Split-8 (split-panes explore triage, 2026-12-16,
// phase 1 static): after opening guide.adoc over notes.md and
// closing the guide tab, the pane showed notes.md again but its
// Undo button was enabled — and clicking Undo replaced the
// untouched notes.md buffer with the guide.adoc document (tab
// strip and breadcrumb still said notes.md). Verdict: app
// defect, the cross-document harm of the phantom-Undo cause
// already drafted for the switch path in
// undo-enabled-after-switch.e2e.ts (PV-15) and the load path in
// undo-enabled-after-load.e2e.ts (TB5): the content swap at
// editor.tsx:595 annotates only externalContentSwap (:56) and
// never sets Transaction.addToHistory false, so the previous
// document's text sits in the CodeMirror history as an undoable
// user edit (canUndo from undoDepth > 0). This draft covers the
// CLOSE path, which PV-15/TB5 do not: closeTabs restores the
// surviving tab (create-tab-store.ts closeTabs) into the same
// editor instance, and the phantom entry it inherits lets one
// Undo click swap another file's content into the buffer (the
// autosave then persists the cross-write). Asserted on the
// discriminating precondition (Undo disabled on the pristine
// survivor) so phase 2 never autosaves corrupted content even
// in its disposable copy.
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts and adjusts locators).
// Phase 2 (2026-12-16): reproduces on the close path once the
// editor is mounted (Edit & Preview on both tabs) before the
// close: the survivor is restored into the same CodeMirror and the
// swap leaves Undo enabled. An earlier phase-2 version closed the
// tab in Preview (editor unmounted) and passed vacuously (review
// F1). MRK-75 now hides the Editor in Preview instead of unmounting
// it, while whole-document swaps still use Transaction.addToHistory.of(false);
// the fail mark is removed and the test asserts normally.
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
      `trie-undo-close-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash Split-8 phantom undo after closing a tab", () => {
  test(
    "Undo stays disabled on the pristine notes.md survivor after closing the guide tab over it",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      // Pin notes.md FIRST (double-click from clean state), then
      // tap guide.adoc as a preview tab beside it — mirroring
      // undo-enabled-after-switch.e2e.ts. A single tap on notes
      // would leave only the preview slot, which the guide open
      // would recycle away, leaving no notes survivor (review F3).
      const editorText = async () =>
        String(
          await tauri.evalJs(
            `(() => { const cm = document.querySelector('.cm-content'); return cm ? cm.textContent : ''; })()`,
          ),
        );
      await nav.getByText("notes.md").doubleTap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();
      await expect(screen.getByRole("tab", "Edit & Preview")).toBeEnabled();
      await screen.getByRole("tab", "Edit & Preview").tap();
      await expect
        .poll(editorText, { timeout: 10_000 })
        .toContain("title: Sample notes");
      await nav.getByText("guide.adoc").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();
      await expect(screen.getByRole("tab", "Edit & Preview")).toBeEnabled();
      await screen.getByRole("tab", "Edit & Preview").tap();
      await expect
        .poll(editorText, { timeout: 10_000 })
        .toContain("title: Sample guide");

      // Close the guide tab (draft locator via DOM, as in PV-13):
      // the pane falls back to the untouched notes.md tab.
      await tauri.evalJs(
        `const items = Array.prototype.slice.call(document.querySelectorAll('.tab-bar-item')); const guide = items.find(function (el) { const name = el.querySelector('.tab-bar-item-name'); return name && (name.textContent || '').trim().indexOf('guide.adoc') === 0; }); if (!guide) throw new Error('guide tab not found'); const btn = guide.querySelector('.tab-bar-item-close'); if (!(btn instanceof HTMLElement)) throw new Error('close button not found'); btn.click(); 'closed'`,
      );
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();
      await expect
        .poll(editorText, { timeout: 10_000 })
        .toContain("title: Sample notes");

      // Correct behaviour: nothing was ever edited, so Undo is
      // disabled (aria-disabled on this toolbar button) — there
      // is no phantom swap to undo across documents.
      await expect(screen.getByRole("button", /undo/i)).toBeDisabled();
    },
  );
});
