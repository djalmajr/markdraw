// MRK-170 — Save must not touch a file that has no text in the app.
//
// An image, a PDF and a drawing have a tab but an empty text buffer, and Save
// used to write that buffer: one Ctrl+S left the file with 0 bytes. The tests
// compare the bytes on disk. Every other way to the same write (a failed read, a
// rename, "Save and close") is in apps/desktop/src/lib/folder.test.ts.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { drawRectangle, elementIds, WITH_FRAME } from "./support/drawing.ts";
import { fileTabs } from "./support/locators.ts";
import { settled } from "./support/settled.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const SAMPLE = join(PROJECT_ROOT, "apps/desktop/e2e/fixtures/sample-workspace");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "save-leaves-media");

const SCENE = JSON.stringify({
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

const test = base.extend<{ folder: string }>({
  folder: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    try {
      cpSync(join(SAMPLE, "media/sample.png"), join(root, "photo.png"));
      cpSync(join(SAMPLE, "media/sample.pdf"), join(root, "paper.pdf"));
      writeFileSync(join(root, "sketch.excalidraw"), SCENE);
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByRole("navigation").getByText("photo.png")).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

/** Presses the Save shortcut. The app cancels the event of a shortcut it
 *  handles, so `saveTaken` says whether Save really ran. */
const PRESS_SAVE = `(() => {
  const mac = navigator.platform.startsWith('Mac');
  const event = new KeyboardEvent('keydown', { key: 's', code: 'KeyS', ctrlKey: !mac, metaKey: mac, bubbles: true, cancelable: true });
  window.__saveTaken = !document.body.dispatchEvent(event);
})();`;
const saveTaken = async (tauri: Tauri) => String(await tauri.evalJs(`String(window.__saveTaken === true)`));

/** What each viewer shows once the file is really open. */
const VIEWERS = [
  { file: "photo.png", shown: `(() => (document.querySelector('.media-stage-image img')?.naturalWidth ?? 0) > 0)()` },
  { file: "paper.pdf", shown: `(() => document.querySelectorAll('canvas.media-pdf-page').length > 0)()` },
  { file: "sketch.excalidraw", shown: `(() => { ${WITH_FRAME} return !!frame?.contentDocument.querySelector('canvas.interactive'); })()` },
] as const;

const open = async (screen: TestFixtures["screen"], tauri: Tauri, { file, shown }: (typeof VIEWERS)[number]) => {
  await screen.getByRole("navigation").getByText(file).doubleTap();
  await expect(fileTabs(screen, file)).toHaveCount(1);
  await expect.poll(() => tauri.evalJs(shown), { timeout: 30_000 }).toBe(true);
};

describe("Save leaves a file without text as it is (MRK-170)", () => {
  for (const viewer of VIEWERS) {
    test(
      `open-media-and-diagram-files: Save with ${viewer.file} open leaves its bytes as they are`,
      { platforms: ["tauri"] },
      async ({ screen, tauri, folder }) => {
        const path = join(folder, viewer.file);
        const original = readFileSync(path).toString("base64");
        await open(screen, tauri, viewer);

        await tauri.evalJs(`(() => { ${PRESS_SAVE} return 'pressed'; })()`);
        expect(await saveTaken(tauri)).toBe("true");

        // Longer than the 400 ms after which the drawing editor writes.
        const bytes = async () => readFileSync(path).toString("base64");
        expect(await settled(bytes, { quietMs: 2_000 })).toBe(original);
      },
    );
  }

  test(
    "open-media-and-diagram-files: Save right after drawing keeps the new shape and the ones already there",
    { platforms: ["tauri"] },
    async ({ screen, tauri, folder }) => {
      const path = join(folder, "sketch.excalidraw");
      await open(screen, tauri, VIEWERS[2]);

      await drawRectangle(tauri, PRESS_SAVE);
      expect(await saveTaken(tauri)).toBe("true");

      const ids = () => {
        try {
          return elementIds(path).map((id) => (id === "original" ? id : "drawn"));
        } catch {
          return ["file being written"];
        }
      };
      await expect.poll(ids, { timeout: 10_000 }).toEqual(["original", "drawn"]);
      expect(await settled(async () => ids(), { quietMs: 2_000 })).toEqual(["original", "drawn"]);
    },
  );
});
