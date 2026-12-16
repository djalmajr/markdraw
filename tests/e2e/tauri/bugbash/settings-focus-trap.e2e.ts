// Bugbash AB3 (about-and-updates explore triage, 2026-12-16,
// phase 1 static): repeated Tab inside the modal Settings dialog
// moved focus out to background toolbar buttons (eventually a
// disabled Go back). Verdict: engine artifact, with the app side
// designed correctly. ui-sdk's alert dialog is modal
// (packages/ui/node_modules/@ui-sdk/solid/docs/popups.md: "modal
// decides whether Tab can leave... Tab and Shift+Tab wrap inside
// the content"; the modal layer also inert-outs the page), so a
// real user's Tab cycles inside the dialog. The engine's Tab is
// not a native Tab: perform.ts computes the next tabbable from
// the pre-keydown list and then calls focus() on it
// unconditionally (tools/e2e-engine-tauri/src/perform.ts,
// execPress Tab branch) — it never checks whether the keydown it
// dispatched was preventDefaulted by the dialog's trap, and it
// does not re-evaluate the list after the keydown. A trap that
// wraps focus itself therefore gets overridden. Needed engine
// change, for the engine batch: honor keydownPrevented on Tab
// (skip the synthetic focus move) and re-derive the target
// after dispatch. This draft presses Tab on the currently
// focused element each round (read back through evalJs, since
// the test Screen has no global keyboard); it is expected to
// fail until the engine honors the trap (fail-marked: a pass
// after the engine fix signals the mark can be dropped).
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
      fail: "AB3 engine artifact: perform.ts Tab focuses its precomputed next tabbable unconditionally, ignoring a trap keydown's preventDefault, so synthetic Tab escapes a modal dialog that traps a real user's Tab",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("button", "Menu").tap();
      await screen.getByRole("menuitem", /settings/i).tap();
      await expect(screen.getByRole("alertdialog")).toBeVisible();

      // More Tabs than the dialog has controls: a trapping dialog
      // wraps; a non-trapping (or trap-overriding) Tab ends up on
      // background toolbar buttons. Each round re-reads the
      // focused element (role|name) and presses Tab on it, the
      // way a user's sequential Tab follows focus.
      for (let i = 0; i < 25; i++) {
        const descriptor = String(
          await tauri.evalJs(
            `(() => { const a = document.activeElement; if (!a || a === document.body) return ''; const role = a.getAttribute('role') || (a.tagName === 'BUTTON' ? 'button' : a.tagName === 'INPUT' ? 'checkbox' : ''); const name = (a.getAttribute('aria-label') || a.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 60); return role + '|' + name; })()`,
          ),
        );
        const sep = descriptor.indexOf("|");
        if (sep <= 0) break;
        const role = descriptor.slice(0, sep);
        const name = descriptor.slice(sep + 1);
        await screen.getByRole(role as never, name).press("Tab");
      }

      const inside = await tauri.evalJs(
        `(() => { const a = document.activeElement; const d = document.querySelector('div[role="alertdialog"], [role="alertdialog"]'); return a && d ? d.contains(a) : false; })()`,
      );
      expect(inside).toBe(true);
    },
  );
});
