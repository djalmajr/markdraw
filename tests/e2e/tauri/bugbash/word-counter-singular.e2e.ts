// Bugbash F13 (edit-save-document explore triage, 2026-12-16, phase 1
// static): a one-word document's status bar read "1 words". Verdict:
// app defect (low). The counter label is hard-coded plural in
// packages/ui/src/components/app-shell.tsx (`{words} words`, status
// bar) with no singular branch. Expected failure until "1 word" is
// rendered for a count of one.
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
      `esd-f13-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash F13 one-word counter", () => {
  test(
    "a one-word document reads '1 word', not '1 words'",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "F13 app defect (low): status-bar counter hard-codes the plural ('1 words')",
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("partials").doubleTap();
      await nav.getByText("intro.adoc").tap();
      // Mode tabs stay disabled while the file converts; poll until enabled.
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
      await screen.getByRole("tab", "Edit").tap();

      await screen
        .getByRole("textbox")
        .filter({ hasText: "included" })
        .fill("hello");

      await expect(screen.getByText(/^\d+ words?$/)).toHaveText("1 word");
    },
  );
});
