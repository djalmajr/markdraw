// Bugbash ST4 (settings-sections-tour explore triage,
// 2026-12-16, phase 1 static): recording Space on a Keybindings
// row left the row button stuck on "Press a key…" (the
// recording label) even though a Reset button appeared, and
// Reset did not restore the label either. Verdict: engine
// artifact, app side correct for a real key event. Two engine
// gaps combine in execPress (tools/e2e-engine-tauri/src/
// perform.ts): (1) synthetic KeyboardEvents carry no `code`,
// so the recorder's keyToken (packages/ui/src/components/
// settings-dialog.tsx) misses its Space branch and stores a
// blank " " token instead of "Space"; (2) Space on a button
// activates (click after keyup) even when the keydown was
// defaultPrevented by the capture-phase recorder — the click
// re-enters startRecording, so the row is recording again
// ("Press a key…") after the value was stored. A real Space
// keydown carries code "Space" and its prevented default
// suppresses button activation. Needed engine changes, for
// the engine batch: dispatch a derived `code` for named/char
// keys, and honor keydownPrevented for Space/Enter activation
// (same class as AT0). Fail-marked until then.
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts and adjusts locators).
// Phase 2 (2026-12-16): passes on the current engine — recording
// Space lands on the row (UNEXPECTED_PASS with the old mark), so
// the derived-code / prevented-Space engine fixes have landed
// and this draft is now a plain pin.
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
      `tf-st4-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash ST4 Space keybinding recording", () => {
  test(
    "recording Space shows 'Space' on the row instead of sticking on the recording label",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("button", "Menu").tap();
      await screen.getByRole("menuitem", /settings/i).tap();
      await screen.getByRole("tab", /keybindings/i).tap();

      const rowButton = screen.getByRole("button", "Ctrl+/");
      await rowButton.tap();
      // Recording renames the button to "Press a key…"; press the
      // combination on that locator (see the duplicate sibling).
      await screen
        .getByRole("button", { name: /press a key/i })
        .press("Space");

      await expect(screen.getByRole("button", "Space")).toBeVisible();
    },
  );
});
