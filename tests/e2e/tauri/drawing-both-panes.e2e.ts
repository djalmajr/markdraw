// MRK-351 — the real page of the drawing, twice, in the real app: the same drawing in both
// panes stays one. What one pane draws shows in the other, and the file has the strokes of
// both. The orders of the strokes, the deletes, the undo and the notice are in
// packages/ui/src/composables/desktop-drawing-files.vtest.ts and in
// packages/ui-races/tests/drawing-both-panes.tear.ts, with no real clock.
// MRK-372 — a press in a drawing is a press in its pane.
// MRK-363 — the same drawing by two names, and the canvas that Ctrl+I acts on. A drawing
// with no file is never in both panes: desktop-drawing-panes.vtest.ts, in that folder.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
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
    "open-media-and-diagram-files: a press in a drawing makes its pane the active one (MRK-372)",
    { platforms: ["tauri"] },
    async ({ sketch, tauri }) => {
      const active = () => tauri.evalJs(`document.querySelector('.pane-view-active')?.dataset.paneIndex`);
      expect(await active()).toBe("1");
      await draw(tauri, 0);
      await expect.poll(active).toBe("0");
      await expectOne(tauri, sketch, 2);
      await draw(tauri, 1);
      await expect.poll(active).toBe("1");
    },
  );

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

  test(
    "open-media-and-diagram-files: one of the two panes closes the drawing: Ctrl+I still takes the selection of the other one",
    { platforms: ["tauri"] },
    async ({ screen, tauri, sketch }) => {
      // The canvas that opened last is the one of pane 2. The new shape is selected.
      await draw(tauri, 0);
      await expectOne(tauri, sketch, 2);
      await screen.getByRole("button", /split editor/i).tap();
      await expect(fileTabs(screen, "sketch.excalidraw")).toHaveCount(1);
      await expect.poll(async () => (await board(tauri, 0)).ids.length, { timeout: 15_000 }).toBe(2);
      await draw(tauri, 0);
      await expect.poll(() => elementIds(sketch).length, { timeout: 15_000 }).toBe(3);
      await tauri.evalJs(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'i', code: 'KeyI', ctrlKey: true, bubbles: true, cancelable: true })); 'sent'`);
      await expect.poll(
        () => tauri.evalJs(`(() => document.querySelector('.ai-composer-input')?.value ?? '')()`),
        { timeout: 15_000 },
      ).toContain("@sketch.excalidraw:sel");
    },
  );
});

/** The same drawing in each pane, by the folder and by a link to it. */
const linked = base.extend<{ sketch: string }>({
  sketch: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const top = realpathSync(mkdtempSync(join(TMP_BASE, "ws-")));
    try {
      const [folder, link] = [join(top, "folder"), join(top, "link")];
      mkdirSync(folder);
      const path = join(folder, "sketch.excalidraw");
      writeFileSync(path, drawing("original"));
      symlinkSync(folder, link, "dir");
      await app.clearState();
      const rows = screen.getByRole("navigation").getByText("sketch.excalidraw");
      for (const [pane, root] of [folder, link].entries()) {
        if (pane === 1) await screen.getByRole("button", /split editor/i).tap();
        await tauri.evalJs(`(async () => { await window.__DEV__.openFolder(${JSON.stringify(root)}); return 'opened'; })()`);
        await expect(rows).toHaveCount(pane + 1);
        await rows.nth(pane).doubleTap();
        await expect.poll(async () => (await board(tauri, pane as Pane)).ids, { timeout: 30_000 }).toEqual(["original"]);
      }
      await use(path);
    } finally {
      rmSync(top, { recursive: true, force: true });
    }
  },
});

describe("open-media-and-diagram-files: the same drawing by two names (MRK-363)", () => {
  linked(
    "open-media-and-diagram-files: by a folder and by a link to it, a stroke of each pane is in the file, with no question",
    { platforms: ["tauri"] },
    async ({ screen, tauri, sketch }) => {
      const ids = async (pane: Pane) => (await board(tauri, pane)).ids;
      const strokes: string[] = [];
      for (const pane of [0, 1] as const) {
        const before = await ids(pane);
        await draw(tauri, pane);
        // The other stroke can come to this board too, before its own one.
        strokes.push((await ids(pane)).filter((id) => !before.includes(id) && !strokes.includes(id)).at(-1)!);
      }
      expect(new Set(strokes).size).toBe(2);
      // Both strokes land in the one file, joined, and nobody is asked.
      await expect.poll(async () => elementIds(sketch), { timeout: 15_000 }).toEqual(expect.arrayContaining(["original", ...strokes]));
      await settled(async () => elementIds(sketch).join(), { quietMs: 4_000 });
      expect(elementIds(sketch)).toEqual(expect.arrayContaining(["original", ...strokes]));
      await expect(screen.getByRole("button", "Keep mine")).toHaveCount(0);
      // Both boards show both strokes.
      await expect.poll(async () => (await board(tauri, 0)).ids, { timeout: 15_000 }).toEqual(expect.arrayContaining(["original", ...strokes]));
      await expect.poll(async () => (await board(tauri, 1)).ids, { timeout: 15_000 }).toEqual(expect.arrayContaining(["original", ...strokes]));
    },
  );
});
