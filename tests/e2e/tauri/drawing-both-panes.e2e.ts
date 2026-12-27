// MRK-351 — the real page of the drawing, twice, in the real app: the same drawing in both
// panes stays one. What one pane draws shows in the other, and the file has the strokes of
// both. The orders of the strokes, the deletes, the undo and the notice are in
// packages/ui/src/composables/desktop-drawing-files.vtest.ts and in
// packages/ui-races/tests/drawing-both-panes.tear.ts, with no real clock.
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { drawRectangle, elementIds, withFrameIn } from "./support/drawing.ts";
import { fileTabs } from "./support/locators.ts";
import { settled } from "./support/settled.ts";

type Tauri = TauriFixtures["tauri"];
type Pane = 0 | 1;
const base = baseTest as unknown as TestAPI<TestFixtures & TauriFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "drawing-both-panes");

const drawing = (id: string) => JSON.stringify({
  type: "excalidraw", version: 2, source: "somebody else", appState: { viewBackgroundColor: "#ffffff" }, files: {},
  elements: [{
    id, type: "rectangle", x: 20, y: 20, width: 60, height: 40, angle: 0,
    strokeColor: "#1e1e1e", backgroundColor: "transparent", fillStyle: "solid",
    strokeWidth: 2, strokeStyle: "solid", roughness: 1, opacity: 100, groupIds: [],
    frameId: null, index: "a0", roundness: null, seed: 1, version: 1, versionNonce: 1,
    isDeleted: false, boundElements: [], updated: 1, link: null, locked: false,
  }],
});

/** Page code: the element of a pane. */
const paneAt = (pane: Pane) => `(document.querySelector('[data-pane-index="${pane}"]') ?? document.createElement('div'))`;

/** The shapes on the canvas of a pane, and where the person looks. */
const board = (tauri: Tauri, pane: Pane) =>
  tauri.evalJs(`(async () => { ${withFrameIn(paneAt(pane))}
    const host = frame?.closest('z-frame') ?? frame?.getRootNode().host;
    const scene = await host?.getScene?.().catch(() => null);
    const { scrollX, scrollY, zoom } = scene?.appState ?? {};
    return { ids: (scene?.elements ?? []).map(({ id }) => id), view: [scrollX, scrollY, zoom?.value] };
  })()`) as Promise<{ ids: string[]; view: number[] }>;

const draw = (tauri: Tauri, pane: Pane) => drawRectangle(tauri, "", undefined, paneAt(pane));

const test = base.extend<{ sketch: string }>({
  sketch: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    try {
      const path = join(root, "sketch.excalidraw");
      writeFileSync(path, drawing("original"));
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      const row = screen.getByRole("navigation").getByText("sketch.excalidraw");
      await expect(row).toBeVisible();
      await row.doubleTap();
      await expect.poll(async () => (await board(tauri, 0)).ids, { timeout: 30_000 }).toEqual(["original"]);
      // The new pane is the active one, and gets the same drawing.
      await screen.getByRole("button", /split editor/i).tap();
      await row.doubleTap();
      await expect(fileTabs(screen, "sketch.excalidraw")).toHaveCount(2);
      await expect.poll(async () => (await board(tauri, 1)).ids, { timeout: 30_000 }).toEqual(["original"]);
      await use(path);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

/** The file and both boards have the same `count` shapes, in the same order. */
async function expectOne(tauri: Tauri, sketch: string, count: number): Promise<string[]> {
  await expect.poll(async () => {
    const [left, right] = [await board(tauri, 0), await board(tauri, 1)];
    const ids = elementIds(sketch);
    return [ids.length, left.ids.join() === ids.join(), right.ids.join() === ids.join()];
  }, { timeout: 15_000 }).toEqual([count, true, true]);
  return elementIds(sketch);
}

describe("open-media-and-diagram-files: the same drawing in both panes (MRK-351)", () => {
  test(
    "open-media-and-diagram-files: a stroke of one pane shows in the other, whose view stays, and the file has the strokes of both",
    { platforms: ["tauri"] },
    async ({ screen, tauri, sketch }) => {
      const { view } = await board(tauri, 1);
      await draw(tauri, 0);
      const first = await expectOne(tauri, sketch, 2);
      expect((await board(tauri, 1)).view).toEqual(view);

      await draw(tauri, 1);
      const second = await expectOne(tauri, sketch, 3);
      expect(second.slice(0, 2)).toEqual(first);

      // One right after the other, before the first one is saved.
      await draw(tauri, 0);
      await draw(tauri, 1);
      const last = await expectOne(tauri, sketch, 5);
      expect(last).toEqual(expect.arrayContaining(second));

      // The boards do not answer each other: nobody writes the file again.
      const { mtimeMs } = statSync(sketch);
      expect(await settled(async () => statSync(sketch).mtimeMs, { quietMs: 4_000 })).toBe(mtimeMs);
      await expect(screen.getByRole("button", "Keep mine")).toHaveCount(0);
    },
  );

  test(
    "open-media-and-diagram-files: another program changes the file under a stroke: both panes show the stroke, and Keep mine settles both",
    { platforms: ["tauri"] },
    async ({ screen, tauri, sketch }) => {
      await draw(tauri, 0);
      writeFileSync(sketch, drawing("theirs"));
      await expect(screen.getByRole("button", "Keep mine")).toHaveCount(2, { timeout: 15_000 });
      await expect.poll(async () => (await board(tauri, 1)).ids.length, { timeout: 15_000 }).toBe(2);
      expect((await board(tauri, 1)).ids).toEqual((await board(tauri, 0)).ids);
      expect(elementIds(sketch)).toEqual(["theirs"]);

      await screen.getByRole("button", "Keep mine").nth(1).tap();
      const ids = await expectOne(tauri, sketch, 2);
      expect(ids[0]).toBe("original");
      await expect(screen.getByRole("button", "Keep mine")).toHaveCount(0);
    },
  );
});
