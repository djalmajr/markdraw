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
// keydown: this test is a plain regression. It presses Tab on the
// currently focused element each round (read back through evalJs;
// `tauri.press` could do it since e2e-tauri 0.4.0). The descriptor has a
// positional fallback for name-less controls (run 2 died on
// getByRole("checkbox", "") instead).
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
      // background toolbar buttons. Each round re-reads the
      // focused element (role|name) and presses Tab on it, the
      // way a user's sequential Tab follows focus.
      for (let i = 0; i < 25; i++) {
        const descriptor = String(
          await tauri.evalJs(
            `(() => { const a = document.activeElement; if (!a || a === document.body) return ''; function roleOf(el) { const r = (el.getAttribute('role') || '').trim().split(/\\s+/)[0]; if (r) return r; if (el.tagName === 'BUTTON') return 'button'; if (el.tagName === 'INPUT') { const t = (el.getAttribute('type') || 'text').toLowerCase(); if (t === 'checkbox') return 'checkbox'; if (t === 'radio') return 'radio'; if (t === 'button' || t === 'submit' || t === 'reset' || t === 'image') return 'button'; if (t === 'range') return 'slider'; if (t === 'number') return 'spinbutton'; return 'textbox'; } if (el.tagName === 'A' && el.hasAttribute('href')) return 'link'; return ''; } const role = roleOf(a); if (!role) return ''; const name = (a.getAttribute('aria-label') || a.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 60); const idx = Array.prototype.slice.call(document.querySelectorAll('*')).filter(function (el) { return roleOf(el) === role; }).indexOf(a); return role + '|' + name + '|' + idx; })()`,
          ),
        );
        const parts = descriptor.split("|");
        if (parts.length < 3 || !parts[0]) break;
        const [role, name, idxRaw] = parts as [string, string, string];
        // Name-less controls (settings switches/checkboxes) have no
        // accessible name to locate by; press by position instead.
        const target = name
          ? screen.getByRole(role as never, name)
          : screen.getByRole(role as never).nth(Number(idxRaw));
        await target.press("Tab");
      }

      const inside = await tauri.evalJs(
        `(() => { const a = document.activeElement; const d = document.querySelector('div[role="alertdialog"], [role="alertdialog"]'); return a && d ? d.contains(a) : false; })()`,
      );
      expect(inside).toBe(true);
    },
  );
});
