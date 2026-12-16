// Bugbash F4 (edit-save-document explore triage, 2026-12-16, phase 1
// static): typing a marker in the README.md editor also deleted the
// document's first line ("# Sample workspace" vanished, word count
// 64 → 60) — the same class as F3 on a second file. Verdict: ENGINE
// ARTIFACT, same fix as F3 in tools/e2e-engine-tauri/src/perform.ts
// (this slice): no hand-deleted selection, no fake `input` event, no
// false success on a refused contenteditable insertion. This is the
// on-app proof for phase 2.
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
      `esd-f4-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash F4 typing keeps the first line (README.md)", () => {
  test(
    "typing a marker inserts it and leaves the first line intact",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("README.md").tap();
      // Mode tabs stay disabled while the file converts; poll until enabled.
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
      await screen.getByRole("tab", "Edit").tap();

      const editor = screen
        .getByRole("textbox")
        .filter({ hasText: "Sample workspace" });
      await editor.pressSequentially(" (edited by test2)");

      // The heading line survives; the marker landed without eating
      // it. No Preview heading assertion: a fresh editor's caret
      // sits at position 0, so the typed marker prefixes
      // "# Sample workspace" on the same line and that line is no
      // longer an ATX heading even though no text was lost. The two
      // editor assertions below are the first-line proof.
      // Poll the editor DOM: the textbox node's direct text is
      // empty (CodeMirror lines are child nodes), so a locator
      // text assertion on it can never see the typed marker.
      const editorText = async () =>
        String(
          await tauri.evalJs(
            `(() => { const cm = document.querySelector('.cm-content'); return cm ? cm.textContent : ''; })()`,
          ),
        );
      await expect
        .poll(editorText, { timeout: 10_000 })
        .toContain("# Sample workspace");
      await expect
        .poll(editorText, { timeout: 10_000 })
        .toContain("(edited by test2)");
    },
  );
});
