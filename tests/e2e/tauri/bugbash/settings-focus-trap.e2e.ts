// Bugbash AB3 (about-and-updates explore triage, 2026-12-16,
// phase 1 static): repeated Tab inside the modal Settings dialog
// moved focus out to background toolbar buttons (eventually a
// disabled Go back). Verdict: engine artifact, with the app side
// designed correctly. ui-sdk's alert dialog is modal
// (packages/ui/node_modules/@ui-sdk/solid/docs/popups.md: "modal
// decides whether Tab can leave... Tab and Shift+Tab wrap inside
// the content"; the modal layer also inert-outs the page), so a
// real user's Tab cycles inside the dialog. The engine of the time
// moved the focus by itself even when the dialog had already
// handled the Tab, which took it out. e2e-tauri 0.4.0 leaves the
// focus alone when the page prevents the keydown or moves the focus
// itself, and otherwise looks for the next element after the
// keydown: this test is a plain regression. Tab goes to the focused
// element (`tauri.press`), not to a locator: a locator needs a name,
// and the window, the dialog and the chat tab each have a "Close".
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
      `bd-ab3-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash AB3 settings focus trap", () => {
  test(
    "Tab cycles inside the modal Settings dialog and never reaches the background",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("button", "Menu").tap();
      await screen.getByRole("menuitem", /settings/i).tap();
      await expect(screen.getByRole("alertdialog")).toBeVisible();

      // More Tabs than the dialog has controls: a trapping dialog
      // wraps; a non-trapping (or trap-overriding) Tab ends up on
      // background toolbar buttons. The focused element is read after
      // each Tab: its place among the elements of the dialog, or -1.
      const places = new Set<number>();
      for (let i = 0; i < 25; i++) {
        await tauri.press("Tab");
        const place = Number(
          await tauri.evalJs(
            `(() => { const d = document.querySelector('[role="alertdialog"]'); return d ? Array.prototype.indexOf.call(d.querySelectorAll('*'), document.activeElement) : -1; })()`,
          ),
        );
        expect(place).toBeGreaterThanOrEqual(0);
        places.add(place);
      }
      // The Tab did move the focus.
      expect(places.size).toBeGreaterThan(2);
    },
  );
});
