// MRK-187, MRK-294 and MRK-295 — the real page of the drawing in the real app, with the disk.
//
// A stroke in the first moment after the file opens gets to the file, and a file that
// is only opened stays as it was. One Ctrl+Z takes away the diagram of the assistant
// and nothing else. The guest is the one that the app was built with: to try another
// one, `FRAME_LOCAL_DIR`. The call of the assistant comes from the scripted mock
// (packages/ai/src/mock-provider.ts).
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "drawing-first-stroke-and-undo");

// The arrow is of an older version: the canvas completes it when it opens.
const DRAWING = JSON.stringify({
  type: "excalidraw",
  version: 2,
  source: "https://excalidraw.com",
  elements: [
    {
      id: "original", type: "rectangle", x: 20, y: 20, width: 60, height: 40, angle: 0,
      strokeColor: "#1e1e1e", backgroundColor: "transparent", fillStyle: "solid",
      strokeWidth: 2, strokeStyle: "solid", roughness: 1, opacity: 100, groupIds: [],
      frameId: null, index: "a0", roundness: null, seed: 1, version: 1, versionNonce: 1,
      isDeleted: false, boundElements: [], updated: 1, link: null, locked: false,
    },
    { id: "arrow", type: "arrow", x: 100, y: 20, width: 80, height: 60, points: [[0, 0], [80, 60]], elbowed: true },
  ],
  appState: { viewBackgroundColor: "#ffffff" },
  files: {},
});

const test = base.extend<{ sketch: string }>({
  sketch: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    try {
      const path = join(root, "sketch.excalidraw");
      writeFileSync(path, DRAWING);
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByRole("navigation").getByText("sketch.excalidraw")).toBeVisible();
      await use(path);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

/** How many shapes the canvas has. */
const SHAPES_ON_SCREEN = `(async () => { ${WITH_FRAME}
  const host = frame?.closest('z-frame') ?? frame?.getRootNode().host;
  return (await host?.getScene?.())?.elements.length ?? 0;
})()`;

/** Ctrl+Z, Ctrl+Shift+Z, or Ctrl+' (the grid), with the canvas focused. */
const press = (tauri: TauriFixtures["tauri"], key: "z" | "Z" | "'") =>
  tauri.evalJs(`(() => { ${WITH_FRAME}
    const win = frame.contentWindow;
    frame.contentDocument.querySelector('.excalidraw-container').dispatchEvent(new win.KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, code: ${JSON.stringify(key === "'" ? "Quote" : "KeyZ")}, ctrlKey: true, shiftKey: ${key === "Z"}, bubbles: true, cancelable: true }));
    return 'pressed';
  })()`);

describe("open-media-and-diagram-files: the page of the drawing", () => {
  test(
    "open-media-and-diagram-files: a stroke in the first moment after the drawing opens is saved (MRK-187)",
    { platforms: ["tauri"] },
    async ({ screen, tauri, sketch }) => {
      await screen.getByRole("navigation").getByText("sketch.excalidraw").doubleTap();
      await expect(fileTabs(screen, "sketch.excalidraw")).toHaveCount(1);
      await drawRectangle(tauri, "", 2);
      await expect.poll(() => elementIds(sketch).length, { timeout: 10_000 }).toBe(3);
      const ids = await settled(async () => elementIds(sketch), { quietMs: 2_000 });
      expect(ids).toHaveLength(3);
      expect(ids.slice(0, 2)).toEqual(["original", "arrow"]);
    },
  );

  test(
    "open-media-and-diagram-files: a drawing that is only opened stays on the disk as it was (MRK-187)",
    { platforms: ["tauri"] },
    async ({ screen, tauri, sketch }) => {
      await screen.getByRole("navigation").getByText("sketch.excalidraw").doubleTap();
      await expect(fileTabs(screen, "sketch.excalidraw")).toHaveCount(1);
      await expect.poll(() => tauri.evalJs(SHAPES_ON_SCREEN), { timeout: 30_000 }).toBe(2);
      // Longer than the delay of the page and of the write.
      expect(await settled(async () => readFileSync(sketch, "utf8"), { quietMs: 3_000 })).toBe(DRAWING);
    },
  );

  test(
    "open-media-and-diagram-files: a stroke keeps the grid, the theme and the fields of another program (MRK-294)",
    { platforms: ["tauri"] },
    async ({ screen, tauri, sketch }) => {
      const { elements, ...rest } = JSON.parse(DRAWING);
      const appState = { gridSize: 20, gridStep: 5, gridModeEnabled: true, theme: "dark", viewBackgroundColor: "#fff9db", "x-other": { a: 1 } };
      writeFileSync(sketch, `${JSON.stringify({ ...rest, elements, appState, "x-program": ["kept", 1] }, null, 2)}\n`);
      await screen.getByRole("navigation").getByText("sketch.excalidraw").doubleTap();
      await expect(fileTabs(screen, "sketch.excalidraw")).toHaveCount(1);
      await drawRectangle(tauri, "", 2);
      await expect.poll(() => elementIds(sketch).length, { timeout: 30_000 }).toBe(3);
      const text = await settled(async () => readFileSync(sketch, "utf8"), { quietMs: 2_000 });
      const saved = JSON.parse(text);
      expect(saved.appState).toEqual(appState);
      expect(saved["x-program"]).toEqual(["kept", 1]);
      expect(saved.elements).toHaveLength(3);
      expect(text).toMatch(/^\{\n {2}"type": "excalidraw"[^]*\}\n$/);
    },
  );

  test(
    "open-media-and-diagram-files: the grid turned on with nothing drawn is in the file, and when it opens again (MRK-309)",
    { platforms: ["tauri"] },
    async ({ screen, tauri, sketch }) => {
      const open = async () => {
        await screen.getByRole("navigation").getByText("sketch.excalidraw").doubleTap();
        await expect(fileTabs(screen, "sketch.excalidraw")).toHaveCount(1);
        await expect.poll(() => tauri.evalJs(SHAPES_ON_SCREEN), { timeout: 30_000 }).toBe(2);
      };
      const isGridOn = () => tauri.evalJs(`(async () => { ${WITH_FRAME}
        const host = frame?.closest('z-frame') ?? frame?.getRootNode().host;
        return String((await host?.getScene?.())?.appState.gridModeEnabled);
      })()`);
      await open();
      expect(await isGridOn()).toBe("false");
      await press(tauri, "'");
      const saved = () => JSON.parse(readFileSync(sketch, "utf8"));
      await expect.poll(() => saved().appState.gridModeEnabled, { timeout: 10_000 }).toBe(true);
      expect(saved().appState).toEqual({ viewBackgroundColor: "#ffffff", gridSize: 20, gridStep: 5, gridModeEnabled: true });
      expect(elementIds(sketch)).toEqual(["original", "arrow"]);
      await tauri.evalJs("setTimeout(() => location.reload(), 0); 'reloading'");
      await expect.poll(isGridOn, { timeout: 30_000 }).toBe("true");
      await press(tauri, "'");
      await expect.poll(() => saved().appState.gridModeEnabled, { timeout: 10_000 }).toBe(false);
    },
  );

  test(
    "ai-tool-activity-and-approval: one Ctrl+Z takes away only the diagram of the assistant, and Ctrl+Shift+Z brings it back (MRK-295)",
    { platforms: ["tauri"] },
    async ({ screen, tauri, sketch }) => {
      await screen.getByRole("navigation").getByText("sketch.excalidraw").doubleTap();
      await expect(fileTabs(screen, "sketch.excalidraw")).toHaveCount(1);
      await drawRectangle(tauri, "", 2);
      await expect.poll(() => elementIds(sketch).length, { timeout: 30_000 }).toBe(3);
      const before = await settled(async () => elementIds(sketch), { quietMs: 1_000 });

      const composer = screen.getByPlaceholder(/ask about|ask anything/i);
      const spec = { nodes: [{ id: "a", lane: "left", title: "Generated" }], edges: [] };
      await composer.fill(`#mock-tool app__excalidraw_generate ${JSON.stringify({ spec, path: "sketch.excalidraw", mode: "append" })}`);
      await composer.press("Enter");
      await expect.poll(() => elementIds(sketch).length, { timeout: 30_000 }).toBeGreaterThan(3);
      const after = elementIds(sketch);
      await expect.poll(() => tauri.evalJs(SHAPES_ON_SCREEN), { timeout: 30_000 }).toBe(after.length);

      // On the disk too: the stroke from before the diagram stays.
      await press(tauri, "z");
      await expect.poll(() => tauri.evalJs(SHAPES_ON_SCREEN), { timeout: 10_000 }).toBe(3);
      // First the write, which a busy computer can delay, then that nothing changes it.
      await expect.poll(() => elementIds(sketch), { timeout: 10_000 }).toEqual(before);
      expect(await settled(async () => elementIds(sketch), { quietMs: 2_000 })).toEqual(before);
      await press(tauri, "Z");
      await expect.poll(() => tauri.evalJs(SHAPES_ON_SCREEN), { timeout: 10_000 }).toBe(after.length);
      await expect.poll(() => elementIds(sketch), { timeout: 10_000 }).toEqual(after);
      expect(await settled(async () => elementIds(sketch), { quietMs: 2_000 })).toEqual(after);
    },
  );
});
