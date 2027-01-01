// MRK-428 — a tab of the right panel changes place with the mouse. The panel was
// made outside the provider of its drags, and no drag ever began.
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
      "e2e",
      `panel-drag-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

const TAB_IDS =
  `(() => Array.prototype.map.call(document.querySelectorAll('.rp-strip-tabs .rp-tab'), (el) => el.getAttribute('data-rp-tab') || '').join(','))()`;

/** Drags a tab of the strip onto another, at their real places on the screen. */
const drag = (from: number, to: number) => `(async () => {
  const [source, target] = [${from}, ${to}].map((at) => document.querySelectorAll('.rp-strip-tabs .rp-tab')[at]);
  const centre = (el) => { const r = el.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; };
  const fire = (el, type, [x, y], buttons) => el.dispatchEvent(new PointerEvent(type, {
    pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons, clientX: x, clientY: y, bubbles: true, cancelable: true,
  }));
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const [x, y] = centre(source);
  fire(source, 'pointerdown', [x, y], 1);
  await wait(300);
  fire(document, 'pointermove', [x + 8, y], 1);
  for (let i = 0; i < 40 && !document.querySelector('.rp-tab-drag-overlay'); i += 1) await wait(50);
  if (!document.querySelector('.rp-tab-drag-overlay')) throw new Error('the drag did not begin');
  fire(document, 'pointermove', centre(target), 1);
  await wait(300);
  fire(document, 'pointerup', centre(target), 0);
  return 'dropped';
})()`;

describe("the tabs of the right panel", () => {
  test(
    "a tab dragged onto another takes its place, and what is written in the chat stays",
    { platforms: ["tauri"], tags: ["ai"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("button", "New chat").tap();
      await expect(screen.getByRole("tab", /new chat/i)).toHaveCount(2);
      const field = screen.getByPlaceholder(/ask about|ask anything/i);
      await field.fill("not sent yet");
      const [first, second] = String(await tauri.evalJs(TAB_IDS)).split(",");

      expect(await tauri.evalJs(drag(0, 1))).toBe("dropped");
      await expect.poll(async () => String(await tauri.evalJs(TAB_IDS))).toBe(`${second},${first}`);
      await expect(field).toHaveValue("not sent yet");

      // A press with no move still shows the tab.
      await screen.getByRole("tab", /new chat/i).nth(1).tap();
      await expect
        .poll(() => tauri.evalJs(`document.querySelector('.rp-strip-tabs .rp-tab[aria-selected="true"]').getAttribute('data-rp-tab')`))
        .toBe(first);
    },
  );
});
