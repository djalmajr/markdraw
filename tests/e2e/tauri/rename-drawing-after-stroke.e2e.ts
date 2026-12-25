// MRK-171 — a drawing renamed right after a stroke takes the stroke with it.
//
// The page of the drawing reports a stroke 80 ms after it, and the file is
// written 400 ms later. A rename in that time must leave one file, with the new
// name and the stroke. Only the real app has the page of the drawing, its timer
// and the disk; the moves, the delete and the slow answers are in
// packages/ui/src/composables/desktop-drawing-files.vtest.ts.
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { drawRectangle, elementIds, WITH_FRAME } from "./support/drawing.ts";
import { fileTabs } from "./support/locators.ts";
import { settled } from "./support/settled.ts";

const base = baseTest as unknown as TestAPI<TestFixtures & TauriFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "rename-drawing-after-stroke");

const DRAWING = JSON.stringify({
  type: "excalidraw",
  version: 2,
  source: "markdraw",
  appState: { viewBackgroundColor: "#ffffff" },
  elements: [
    {
      id: "original", type: "rectangle", x: 20, y: 20, width: 60, height: 40, angle: 0,
      strokeColor: "#1e1e1e", backgroundColor: "transparent", fillStyle: "solid",
      strokeWidth: 2, strokeStyle: "solid", roughness: 1, opacity: 100, groupIds: [],
      frameId: null, index: "a0", roundness: null, seed: 1, version: 1, versionNonce: 1,
      isDeleted: false, boundElements: [], updated: 1, link: null, locked: false,
    },
  ],
  files: {},
});

/** Page code that renames the open drawing in the tree with F2, a name and
 *  Enter, as soon as the row accepts each one. It runs right after the release
 *  of the pointer, and keeps how long that took: a round trip of the test for
 *  each key would take longer than the 400 ms. */
const renameAtOnce = (from: string, to: string) => `
  const released = performance.now();
  const label = [...document.querySelectorAll('.tree-item .tree-name')].find((el) => el.textContent.trim() === ${JSON.stringify(from)});
  if (!label) throw new Error('no row for the drawing');
  const press = (target, key) => target.dispatchEvent(new KeyboardEvent('keydown', { key, code: key, bubbles: true, cancelable: true }));
  press(label.closest('.tree-item'), 'F2');
  let name = null;
  for (let i = 0; i < 100 && !name; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1));
    if (document.activeElement?.matches('.tree-item [contenteditable]')) name = document.activeElement;
  }
  if (!name) throw new Error('F2 opened no name');
  name.textContent = ${JSON.stringify(to)};
  press(name, 'Enter');
  window.__renamedAfterMs = performance.now() - released;
`;

const test = base.extend<{ folder: string }>({
  folder: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    try {
      writeFileSync(join(root, "sketch.excalidraw"), DRAWING);
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByRole("navigation").getByText("sketch.excalidraw")).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

describe("create-rename-delete-in-tree: a drawing with a stroke just made (MRK-171)", () => {
  test(
    "create-rename-delete-in-tree: a rename right after a stroke leaves one file, with the new name and the stroke",
    { platforms: ["tauri"] },
    async ({ screen, tauri, folder }) => {
      const canvasReady = () =>
        expect
          .poll(() => tauri.evalJs(`(() => { ${WITH_FRAME} return !!frame?.contentDocument.querySelector('canvas.interactive'); })()`), { timeout: 30_000 })
          .toBe(true);
      await screen.getByRole("navigation").getByText("sketch.excalidraw").doubleTap();
      await expect(fileTabs(screen, "sketch.excalidraw")).toHaveCount(1);
      await canvasReady();

      await drawRectangle(tauri, renameAtOnce("sketch.excalidraw", "renamed.excalidraw"));
      // Otherwise the stroke was already on the disk, and this proves nothing.
      expect(Number(await tauri.evalJs("window.__renamedAfterMs"))).toBeLessThan(400);

      await expect(fileTabs(screen, "renamed.excalidraw")).toHaveCount(1);
      const onDisk = async () =>
        readdirSync(folder).map((name) => ({
          name,
          shapes: elementIds(join(folder, name)).map((id) => (id === "original" ? id : "drawn")),
        }));
      // Longer than the delay of the write and the one of the watcher.
      expect(await settled(onDisk, { quietMs: 2_000 })).toEqual([
        { name: "renamed.excalidraw", shapes: ["original", "drawn"] },
      ]);
      await expect(fileTabs(screen, "sketch.excalidraw")).toHaveCount(0);
      await canvasReady();
    },
  );
});
