// MRK-293 — a diagram that the assistant adds to a drawing leaves the rest of
// the file as it was: the pictures, the settings and the unknown fields.
//
// Here is the real page of the drawing, which must not write over the file
// after it shows the diagram. The other cases (closed, two panes, unsaved, changed
// by somebody else, `replace-all`) are in
// packages/ui/src/composables/desktop-tab-actions.vtest.ts. The call comes from
// the scripted mock (packages/ai/src/mock-provider.ts).
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { elementIds, WITH_FRAME } from "./support/drawing.ts";
import { fileTabs } from "./support/locators.ts";
import { settled } from "./support/settled.ts";

const base = baseTest as unknown as TestAPI<TestFixtures & TauriFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "generated-diagram-keeps-pictures");

const PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const picture = (id: string) => ({ id, mimeType: "image/png", dataURL: PNG, created: 1, lastRetrieved: 1 });
const image = (id: string, fileId: string, x: number) => ({
  id, type: "image", fileId, status: "saved", scale: [1, 1], crop: null, x, y: 20, width: 60, height: 40, angle: 0,
  strokeColor: "transparent", backgroundColor: "transparent", fillStyle: "solid",
  strokeWidth: 2, strokeStyle: "solid", roughness: 1, opacity: 100, groupIds: [],
  frameId: null, index: null, roundness: null, seed: 1, version: 1, versionNonce: 1,
  isDeleted: false, boundElements: [], updated: 1, link: null, locked: false,
});
const DRAWING = {
  type: "excalidraw",
  version: 2,
  source: "https://excalidraw.com",
  author: "somebody",
  elements: [image("one", "one", 20), image("two", "twice", 120), image("three", "twice", 220)],
  appState: { viewBackgroundColor: "#fff9db", gridSize: 40, gridModeEnabled: true, theme: "light" },
  files: { one: picture("one"), twice: picture("twice"), unused: picture("unused") },
};

const test = base.extend<{ sketch: string }>({
  sketch: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    try {
      const path = join(root, "sketch.excalidraw");
      writeFileSync(path, JSON.stringify(DRAWING));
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

describe("ai-tool-activity-and-approval: a diagram in a drawing that exists (MRK-293)", () => {
  test(
    "ai-tool-activity-and-approval: a diagram added to an open drawing keeps its pictures, settings and unknown fields on the disk",
    { platforms: ["tauri"] },
    async ({ screen, tauri, sketch }) => {
      await screen.getByRole("navigation").getByText("sketch.excalidraw").doubleTap();
      await expect(fileTabs(screen, "sketch.excalidraw")).toHaveCount(1);
      await expect
        .poll(() => tauri.evalJs(`(() => { ${WITH_FRAME} return !!frame?.contentDocument.querySelector('canvas.interactive'); })()`), { timeout: 30_000 })
        .toBe(true);

      await expect.poll(() => tauri.evalJs(SHAPES_ON_SCREEN), { timeout: 30_000 }).toBe(3);

      const composer = screen.getByPlaceholder(/ask about|ask anything/i);
      const spec = { nodes: [{ id: "a", lane: "left", title: "Generated" }], edges: [] };
      await composer.fill(`#mock-tool app__excalidraw_generate ${JSON.stringify({ spec, path: "sketch.excalidraw", mode: "append" })}`);
      await composer.press("Enter");
      await expect.poll(async () => elementIds(sketch).length, { timeout: 30_000 }).toBeGreaterThan(3);

      // The canvas has the diagram too: from here on it could write over the file.
      await expect.poll(() => tauri.evalJs(SHAPES_ON_SCREEN), { timeout: 30_000 }).toBeGreaterThan(3);
      // Longer than the delay of the page, of the write and of the watcher.
      const text = await settled(async () => readFileSync(sketch, "utf8"), { quietMs: 3_000 });
      const { elements, ...rest } = JSON.parse(text) as typeof DRAWING;
      expect(JSON.stringify(rest.files)).toBe(JSON.stringify(DRAWING.files));
      const { elements: before, ...kept } = DRAWING;
      expect(rest).toEqual({ ...kept, source: "markdraw" });
      expect(elements.slice(0, 3)).toEqual(before);
      expect(elements.length).toBeGreaterThan(3);
      for (const shape of elements.slice(3)) expect(shape.y).toBeGreaterThan(60);
    },
  );
});
