// Bugbash AI-0 + AI-8 (ai-model-and-mode-selection explore triage,
// 2026-12-16, phase 1 static): dismissing the mode picker ("Chat
// mode") or the model picker ("Select…") with an outside click left
// focus on a DIV, so Enter could not reopen the picker; dismissing
// with Escape kept focus on the trigger and Enter reopened it.
// Verdict: NOT a defect (ui-sdk by design). Both pickers are ui-sdk
// Popovers (packages/ui/src/components/pill-picker.tsx:39,
// packages/ui/src/components/model-picker.tsx:137); the ui-sdk popup
// rules state that when a popup closes while focus is inside it,
// focus returns to the trigger, but "Closing because focus moved
// away never moves it back, and neither does pressing something
// focusable outside a non-modal popup"
// (packages/ui/node_modules/@ui-sdk/solid/docs/popups.md:108). An
// outside press on the chat heading moves focus to its nearest
// focusable ancestor (the engine tap emulates the native mousedown
// default, tools/e2e-engine-tauri/src/perform.ts:692, used at
// :722), so no return is designed there; the keyboard path (Escape)
// does return focus, which is the accessibility-critical route.
// This test pins the Escape path. Phase 2: the activeElement read
// is the proof (a locator press would refocus the button itself and
// pass by accident); adjust the trigger locators if names drift.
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
      `trie-picker-focus-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash AI-0/AI-8 picker Escape returns focus", () => {
  test(
    "Escape closes the mode picker with focus back on the Chat mode button",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("guide.adoc").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();

      const trigger = screen.getByRole("button", { name: /chat mode/i });
      await trigger.tap();
      const build = screen.getByRole("button", { name: /^Build$/ });
      await expect(build).toBeVisible();

      await build.press("Escape");
      await expect(build).toBeHidden();

      // The popup closed with focus inside it, so focus returns to
      // the trigger (ui-sdk popups.md:108) — read directly, since a
      // locator press would focus the button on its own.
      const focused = String(
        await tauri.evalJs(
          `(() => { const a = document.activeElement; return a && a !== document.body ? (a.getAttribute('aria-label') || a.textContent || '').trim() : ''; })()`,
        ),
      );
      expect(focused).toContain("Chat mode");

      // And the keyboard route reopens from there.
      await trigger.press("Enter");
      await expect(screen.getByRole("button", { name: /^Plan$/ })).toBeVisible();
    },
  );
});
