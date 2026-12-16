// Bugbash CP-6 + CP-19 (command-palette-run explore triage,
// 2026-12-16, phase 1 static): the chat panel claims "this
// document" ("Ask anything about this document", "Chat about the
// document you're editing…", placeholder "Ask about this
// document…") even when the editor shows "Select a file" with the
// Edit tabs disabled (CP-6), and stays singular with several
// documents in context (CP-19). Verdict: app defect (low, copy —
// one cause). All three strings are unconditional: the empty
// title/body render whenever a provider is ready regardless of
// selected file or context count
// (packages/ui/src/components/ai-panel.tsx:1592 area) and the
// placeholder is a static i18n string (:1376;
// packages/i18n/messages/en.json:248, :249, :256). Expected
// failure until the copy reflects state (no document / several
// documents). The replacement wording is a product decision for
// the fix; this draft asserts the discriminating property for
// the no-document state only (same static-string cause covers
// CP-19's multi-document state — phase 2 confirms the fix
// wording covers both).
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts and adjusts locators).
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
      `trie-chat-copy-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash CP-6/CP-19 chat copy vs document state", () => {
  test(
    "with no document open the composer placeholder does not claim a document",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "CP-6/CP-19 app defect (copy, low): placeholder/empty-state strings are unconditional (ai-panel.tsx:1376, :1592; en.json:248-256) and say 'this document' with no file open or several in context",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      // No document is open: the editor shows its empty state.
      await expect(screen.getByText("Select a file")).toBeVisible();

      const placeholder = String(
        await tauri.evalJs(
          `(() => { const tas = Array.prototype.slice.call(document.querySelectorAll('textarea')); const hit = tas.find(function (t) { return (t.getAttribute('placeholder') || '').indexOf('document') >= 0; }); return hit ? hit.getAttribute('placeholder') : 'NONE'; })()`,
        ),
      );
      // Correct behaviour: with nothing open the placeholder must
      // not promise a document (any state-aware wording passes;
      // the exact replacement copy is the fix's decision).
      expect(placeholder).not.toBe("Ask about this document…");
    },
  );
});
