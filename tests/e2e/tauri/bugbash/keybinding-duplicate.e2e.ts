// Bugbash ST3 (settings-sections-tour explore triage,
// 2026-12-16, phase 1 static): recording Ctrl+L (already bound
// to "Open AI chat") on the "Show keyboard shortcuts" row was
// silently accepted — two rows showed Ctrl+L, no warning.
// Verdict: app defect. The recorder in KeybindingsSection
// (packages/ui/src/components/settings-dialog.tsx) writes the
// override via setStoredKeybinding with no conflict check
// anywhere on the path, and the dispatcher takes the first
// catalog match (apps/desktop/src/app.tsx shortcut loop), so
// the second binding is silently dead. Expected failure until
// recording an already-used combination refuses or warns
// (this draft pins the warning: some visible conflict text;
// exact wording is the fixer's choice).
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts and adjusts locators, notably
// the row's shortcut button, identified here by the name of the
// row and its current keys).
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";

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
      `tf-st3-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash ST3 duplicate keybinding", () => {
  test(
    "recording an already-used combination warns instead of silently duplicating it",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "ST3 app defect: the keybinding recorder stores overrides with no conflict check, leaving a silently dead duplicate binding",
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("button", "Menu").tap();
      await screen.getByRole("menuitem", /settings/i).tap();
      await screen.getByRole("tab", /keybindings/i).tap();

      const rowButton = screen.getByRole("button", "Show keyboard shortcuts Ctrl+/");
      await rowButton.tap();
      // Tapping enters recording and the button renames itself to
      // "Press a key…", so the press must re-locate by that label
      // (run-2 screen: #n136 "Press a key…" [focused]).
      await screen
        .getByRole("button", { name: /press a key/i })
        .press("Control+l");

      await expect(
        screen.getByText(/already|conflict|duplicate|in use/i),
      ).toBeVisible();
    },
  );
});
