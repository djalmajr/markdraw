// Bugbash PV-15 + PV-17 (preview-modes-and-find explore triage,
// 2026-12-16, phase 1 static): PV-15 — "Undo" enabled (Redo
// disabled) on the never-edited README.md tab after switching to
// it. PV-17 — "Go back" navigation re-enabled "Undo" on guide.adoc,
// also never edited. Verdict: app defect (one cause). The editor's
// content-swap dispatch on a file change (packages/ui/src/
// components/editor.tsx, the props.content effect) replaces the
// whole document tagged only with the custom `externalContentSwap`
// annotation — which suppresses onChange — but without
// `Transaction.addToHistory.of(false)`. CodeMirror's history field
// (@codemirror/commands historyField) skips only
// addToHistory === false, so every file/tab/navigation swap is
// recorded as an undoable edit: canUndo (undoDepth > 0, editor.tsx
// emitHistoryState) turns true on a pristine document, and Undo
// would restore the previous file's text into this buffer.
// (Freshly opened first file: view created from content, depth 0 —
// Undo correctly disabled, matching the run's baselines.)
// Phase 2 (2026-12-16) split the pair: PV-15 (tab switch)
// reproduced with its fail mark; PV-17 (Go back) does NOT
// reproduce — Undo stays correctly disabled (UNEXPECTED_PASS
// with the old mark) — so PV-17 is a plain pin.
// MRK-75 has two parts: whole-document swaps stay out of history via
// Transaction.addToHistory.of(false), and Preview hides rather than
// unmounts the Editor so an Edit -> Preview -> Edit round-trip retains
// the same CodeMirror history. The fail mark is removed and both tests
// assert normally.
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
      `tric-pv15-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash PV-15/PV-17 phantom Undo after switch", () => {
  test(
    "Undo stays disabled on a never-edited file after switching to its tab (PV-15)",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");

      await nav.getByText("guide.adoc").tap();
      // Mode tabs stay disabled while the file converts; poll until enabled.
      await expect(screen.getByRole("tab", "Edit & Preview")).toBeEnabled();
      await screen.getByRole("tab", "Edit & Preview").tap();
      // Control: a freshly opened, never-edited file starts clean.
      await expect(screen.getByRole("button", "Undo")).toBeDisabled();

      // Pin notes.md as a second tab, then switch back and forth
      // between the two loaded tabs without editing either.
      await nav.getByText("notes.md").doubleTap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();
      await nav.getByText("guide.adoc").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();
      // The tab, not the tree row of the same name: only the tab button
      // holds a "Close Tab" button.
      await screen
        .getByRole("button", "notes.md")
        .filter({ has: screen.getByRole("button", "Close Tab") })
        .tap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();

      // Correct behaviour: no edit happened, so nothing to undo.
      await expect(screen.getByRole("button", "Undo")).toBeDisabled();
      await expect(screen.getByRole("button", "Redo")).toBeDisabled();
    },
  );

  test(
    "Undo stays disabled on a never-edited file after Go back returns to it (PV-17)",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");

      await nav.getByText("guide.adoc").tap();
      // Mode tabs stay disabled while the file converts; poll until enabled.
      await expect(screen.getByRole("tab", "Edit & Preview")).toBeEnabled();
      await screen.getByRole("tab", "Edit & Preview").tap();
      await nav.getByText("notes.md").tap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();

      await screen.getByRole("button", /go back/i).tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();

      await expect(screen.getByRole("button", "Undo")).toBeDisabled();
      await expect(screen.getByRole("button", "Redo")).toBeDisabled();
    },
  );
});
