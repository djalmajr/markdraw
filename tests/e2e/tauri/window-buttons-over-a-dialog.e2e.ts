// MRK-196, MRK-444 — the window buttons with a dialog of the app open. The
// app draws its own minimize/maximize/close buttons; while a modal dialog is
// open the library makes the page inert and its backdrop covers everything
// else, so the presses on those buttons must ride the persistent layer
// (apps/desktop/src/components/window-controls.tsx). What the top layer
// really does — the buttons painted above the backdrop, a real press landing
// on the button over the dialog, Tab staying inside the dialog, the keyboard
// back in the dialog after a minimize — is only true in the real app.
//
// Unit proof of the mechanism: packages/ui/src/components/
// window-controls-above-modals.vtest.tsx.
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { Screen, TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";

type TauriTestFixtures = TestFixtures & TauriFixtures;
type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..");
const SAMPLE = join(PROJECT_ROOT, "apps/desktop/e2e/fixtures/sample-workspace");

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    const root = join(
      PROJECT_ROOT,
      ".tmp",
      "e2e",
      `winbuttons-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
    );
    cpSync(SAMPLE, root, { recursive: true });
    try {
      await app.clearState();
      await tauri.evalJs(
        `const dev = window.__DEV__; if (!dev) throw new Error('__DEV__ not exposed'); await dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByRole("navigation").getByText("notes.md")).toBeVisible();
      // The buttons below are named by what they are about to do; a window
      // that the desktop session left maximized is restored first.
      if ((await tauri.invoke("window_is_maximized")) === true) {
        await tauri.invoke("toggle_maximize_instant");
      }
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

/** What sits under the center of each window button, and where they sit. The
 *  dialog is open: with the buttons under the backdrop the hit is the
 *  backdrop or the dialog, never the button. */
async function underTheButtons(
  tauri: Tauri,
): Promise<Record<string, { hit: string; top: number; fromRight: number; height: number } | null>> {
  return JSON.parse(
    String(
      await tauri.evalJs(`(() => {
        const out = {};
        for (const name of ["Minimize", "Maximize", "Close"]) {
          const btn = document.querySelector('.win-controls [aria-label="' + name + '"]');
          if (!btn) { out[name] = null; continue; }
          const r = btn.getBoundingClientRect();
          const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
          out[name] = {
            hit: hit && hit.closest('.win-controls') ? 'the button' : (hit ? String(hit.getAttribute('role') || hit.className || hit.tagName) : 'nothing'),
            top: Math.round(r.top),
            fromRight: Math.round(window.innerWidth - r.right),
            height: Math.round(r.height),
          };
        }
        return JSON.stringify(out);
      })()`),
    ),
  ) as Record<string, { hit: string; top: number; fromRight: number; height: number } | null>;
}

/** The dialog is open and on the screen. */
async function dialogOpen(tauri: Tauri): Promise<boolean> {
  return String(await tauri.evalJs(`!!document.querySelector('[role="alertdialog"]')`)) === "true";
}

/** Where the keyboard is: the name of what has the focus. */
async function focusWhere(tauri: Tauri): Promise<string> {
  return String(
    await tauri.evalJs(`(() => {
      const el = document.activeElement;
      if (!el || el === document.body) return 'the page';
      if (el.closest('[role="alertdialog"]')) return 'the dialog';
      if (el.closest('.win-controls')) return 'a window button';
      return String(el.getAttribute('aria-label') || el.className || el.tagName).slice(0, 60);
    })()`),
  );
}

async function windowState(tauri: Tauri): Promise<{ minimized: boolean; maximized: boolean }> {
  return {
    minimized: (await tauri.invoke("plugin:window|is_minimized", { label: "main" })) === true,
    maximized: (await tauri.invoke("window_is_maximized")) === true,
  };
}

/** Tabs again and again, checking each time that the keyboard stayed inside
 *  the dialog — never on a window button, never on the inert page. */
async function pressTabInside(tauri: Tauri, times: number): Promise<void> {
  for (let press = 0; press < times; press += 1) {
    await tauri.press("Tab");
    expect(await focusWhere(tauri), `Tab ${press + 1} stayed inside the dialog`).toBe("the dialog");
  }
}

describe("the window buttons over a dialog (MRK-196, MRK-444)", () => {
  test(
    "with Settings open: painted above the backdrop, Tab stays inside, and every real press works",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      // The buttons are a named group, so the dialog's own "Close" never
      // competes with the window's when naming one below.
      const controls = () => screen.getByRole("group", "Window");

      // B2 before any dialog: the buttons sit where they always sat, and the
      // hit on each one is the button.
      // The app shows only what the desktop can do: some have no minimize.
      const can = (await tauri.invoke("window_capabilities")) as { minimize: boolean; maximize: boolean };
      const names = [...(can.minimize ? ["Minimize"] : []), ...(can.maximize ? ["Maximize"] : []), "Close"];
      console.log(`the buttons of this desktop: ${names.join(", ")}`);
      const before = await underTheButtons(tauri);
      expect(Object.keys(before).filter((name) => before[name])).toEqual(names);
      for (const name of names) expect(before[name]?.hit, name).toBe("the button");
      expect(before.Close?.top).toBe(0);

      await screen.getByRole("navigation").press("Control+,");
      await expect(screen.getByRole("alertdialog")).toBeVisible();

      // B2 with the dialog: the buttons paint above the backdrop, in the same
      // place, and what is under each one is the button itself.
      await expect
        .poll(async () => {
          const over = await underTheButtons(tauri);
          return JSON.stringify(over) === JSON.stringify(before);
        }, { timeout: 10_000 })
        .toBe(true);

      // B3: Tab stays inside the dialog, as it did while the page was inert.
      await pressTabInside(tauri, 6);

      // B1 minimize: a real press over the backdrop, the dialog neither
      // dismissed nor losing the keyboard; after coming back, the keyboard is
      // in the dialog and Tab cycles inside it again.
      if (can.minimize) {
        await controls().getByRole("button", "Minimize").tap();
        await expect
          .poll(() => windowState(tauri), { timeout: 10_000 })
          .toMatchObject({ minimized: true });
        await tauri.invoke("plugin:window|unminimize", { label: "main" });
        await tauri.invoke("plugin:window|show", { label: "main" });
        expect(await dialogOpen(tauri)).toBe(true);
        await expect.poll(() => focusWhere(tauri), { timeout: 10_000 }).toBe("the dialog");
        await pressTabInside(tauri, 3);
      }

      // B1 maximize: the same, with the app's own instant-maximize command.
      if (can.maximize) {
        await controls().getByRole("button", "Maximize").tap();
        await expect
          .poll(() => windowState(tauri), { timeout: 10_000 })
          .toMatchObject({ maximized: true });
        expect(await focusWhere(tauri), "after the press on Maximize").toBe("the dialog");
        expect(await dialogOpen(tauri)).toBe(true);
        await controls().getByRole("button", "Restore").tap();
        await expect
          .poll(() => windowState(tauri), { timeout: 10_000 })
          .toMatchObject({ maximized: false });
        expect(await dialogOpen(tauri)).toBe(true);
      }

      // B1 close: the press over the dialog asks for the close, once. The
      // request goes no further: a development build always quits on it, and
      // the files that come after this one would have no app.
      await tauri.evalJs(`(() => {
        const send = window.fetch;
        window.__closes = 0;
        window.fetch = (input, init) => {
          const url = decodeURIComponent(String(input && input.url ? input.url : input));
          if (!url.includes("plugin:window|close")) return send(input, init);
          window.__closes += 1;
          return Promise.resolve(new Response("null", {
            headers: { "content-type": "application/json", "Tauri-Response": "ok" },
          }));
        };
      })()`);
      await controls().getByRole("button", "Close").tap();
      await expect
        .poll(async () => Number(await tauri.evalJs("window.__closes")), { timeout: 10_000 })
        .toBe(1);
      expect(await dialogOpen(tauri)).toBe(true);
    },
  );
});
