// MRK-249 — the real page of the drawing in the real app: another program changes the
// file of a drawing that is open with nothing unsaved, and the board shows it.
//
// The view stays, and so does a grid that the person chose, which is never saved; an undo
// brings nothing of the older file back, and a file that is only half written changes
// nothing. The orders of a stroke and a change of the file
// are in packages/ui/src/composables/desktop-drawing-files.vtest.ts, with no real clock.
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { drawRectangle, elementIds, WITH_FRAME } from "./support/drawing.ts";
import { fileTabs } from "./support/locators.ts";
import { settled } from "./support/settled.ts";

type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TestFixtures & TauriFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "drawing-follows-disk");

const drawing = (id: string, appState: Record<string, unknown> = {}) => JSON.stringify({
  type: "excalidraw", version: 2, source: "somebody else", appState: { viewBackgroundColor: "#ffffff", ...appState }, files: {},
  elements: [{
    id, type: "rectangle", x: 20, y: 20, width: 60, height: 40, angle: 0,
    strokeColor: "#1e1e1e", backgroundColor: "transparent", fillStyle: "solid",
    strokeWidth: 2, strokeStyle: "solid", roughness: 1, opacity: 100, groupIds: [],
    frameId: null, index: "a0", roundness: null, seed: 1, version: 1, versionNonce: 1,
    isDeleted: false, boundElements: [], updated: 1, link: null, locked: false,
  }],
});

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
      await expect(fileTabs(screen, "sketch.excalidraw")).toHaveCount(1);
      await expect.poll(async () => (await board(tauri)).ids, { timeout: 30_000 }).toEqual(["original"]);
      await use(path);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

interface Board { ids: string[]; view: number[] }

/** The background and the grid of the canvas. */
const settings = (tauri: Tauri) =>
  tauri.evalJs(`(async () => { ${WITH_FRAME}
    const host = frame?.closest('z-frame') ?? frame?.getRootNode().host;
    const { viewBackgroundColor, gridModeEnabled } = (await host?.getScene?.().catch(() => null))?.appState ?? {};
    return [viewBackgroundColor, gridModeEnabled];
  })()`) as Promise<[string, boolean]>;

/** Picks the last of the backgrounds in the menu of the canvas, and turns the grid on. */
const chooseSettings = (tauri: Tauri) =>
  tauri.evalJs(`(async () => { ${WITH_FRAME}
    const doc = frame.contentDocument, win = frame.contentWindow;
    const until = async (find) => { for (let i = 0; i < 200; i += 1) { const found = find(); if (found) return found; await new Promise((resolve) => setTimeout(resolve, 20)); } throw new Error('not in the menu'); };
    const menu = () => doc.querySelector('[data-testid="main-menu-trigger"]');
    menu().click();
    (await until(() => [...doc.querySelectorAll('[data-testid^="color-top-pick-"]')].at(-1))).click();
    menu().click();
    await until(() => !doc.querySelector('[data-testid^="color-top-pick-"]'));
    doc.querySelector('.excalidraw-container').dispatchEvent(new win.KeyboardEvent('keydown', { key: "'", code: 'Quote', ctrlKey: true, bubbles: true, cancelable: true }));
    return 'chosen';
  })()`);

/** The shapes on the canvas, and where the person looks. */
const board = (tauri: Tauri) =>
  tauri.evalJs(`(async () => { ${WITH_FRAME}
    const host = frame?.closest('z-frame') ?? frame?.getRootNode().host;
    const scene = await host?.getScene?.().catch(() => null);
    const { scrollX, scrollY, zoom } = scene?.appState ?? {};
    return { ids: (scene?.elements ?? []).map(({ id }) => id), view: [scrollX, scrollY, zoom?.value] };
  })()`) as Promise<Board>;

/** Moves the view with the wheel, over the middle of the canvas. */
const scroll = (tauri: Tauri) =>
  tauri.evalJs(`(() => { ${WITH_FRAME}
    const win = frame.contentWindow, canvas = frame.contentDocument.querySelector('canvas.interactive');
    const box = canvas.getBoundingClientRect();
    canvas.dispatchEvent(new win.WheelEvent('wheel', { deltaX: 70, deltaY: 50, clientX: box.left + box.width / 2, clientY: box.top + box.height / 2, bubbles: true, cancelable: true, view: win }));
    return 'scrolled';
  })()`);

/** Ctrl+Z with the canvas focused. */
const undo = (tauri: Tauri) =>
  tauri.evalJs(`(() => { ${WITH_FRAME}
    const win = frame.contentWindow;
    frame.contentDocument.querySelector('.excalidraw-container').dispatchEvent(new win.KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', ctrlKey: true, bubbles: true, cancelable: true }));
    return 'pressed';
  })()`);

describe("open-media-and-diagram-files: another program changes an open drawing (MRK-249)", () => {
  test(
    "open-media-and-diagram-files: the board shows the file, the view stays, and an undo brings nothing back",
    { platforms: ["tauri"] },
    async ({ screen, tauri, sketch }) => {
      // A step for the undo, which is saved.
      await drawRectangle(tauri);
      await expect.poll(() => elementIds(sketch).length, { timeout: 10_000 }).toBe(2);
      const first = (await board(tauri)).view;
      await scroll(tauri);
      await expect.poll(async () => (await board(tauri)).view, { timeout: 10_000 }).not.toEqual(first);
      const { view } = await settled(() => board(tauri), { quietMs: 1_500 });

      // The file has a view of its own, which is not for this person.
      const theirs = drawing("theirs", { scrollX: 900, scrollY: 900, zoom: { value: 3 } });
      writeFileSync(sketch, theirs);
      await expect.poll(() => board(tauri), { timeout: 15_000 }).toEqual({ ids: ["theirs"], view });

      await undo(tauri);
      expect(await settled(() => board(tauri), { quietMs: 2_000 })).toEqual({ ids: ["theirs"], view });
      expect(readFileSync(sketch, "utf8")).toBe(theirs);

      // The next stroke goes on top of the new file, with no question.
      await drawRectangle(tauri);
      await expect.poll(() => elementIds(sketch).length, { timeout: 10_000 }).toBe(2);
      expect(elementIds(sketch)[0]).toBe("theirs");
      await expect(screen.getByRole("button", "Keep mine")).toHaveCount(0);
    },
  );

  test(
    "open-media-and-diagram-files: the background and the grid that the person chose get to the file with no stroke, and the ones that another program writes get to the board (MRK-302, MRK-309)",
    { platforms: ["tauri"] },
    async ({ screen, tauri, sketch }) => {
      const onDisk = () => {
        const text = readFileSync(sketch, "utf8");
        if (text === "") return undefined;
        const { viewBackgroundColor, gridModeEnabled } = (JSON.parse(text) as { appState: Record<string, unknown> }).appState;
        return [viewBackgroundColor, gridModeEnabled];
      };
      expect(await settings(tauri)).toEqual(["#ffffff", false]);
      await chooseSettings(tauri);
      await expect.poll(async () => (await settings(tauri))[1], { timeout: 10_000 }).toBe(true);
      const [chosen] = await settings(tauri);
      expect(chosen).not.toBe("#ffffff");
      await expect.poll(onDisk, { timeout: 10_000 }).toEqual([chosen, true]);
      // Later than one more write, if there was one.
      expect(await settled(async () => [onDisk(), elementIds(sketch)], { quietMs: 2_000 })).toEqual([[chosen, true], ["original"]]);

      // The two are in the file, so the ones of the other program are newer.
      const theirs = drawing("theirs", { viewBackgroundColor: "#ffc9c9", gridModeEnabled: false });
      writeFileSync(sketch, theirs);
      await expect.poll(async () => (await board(tauri)).ids, { timeout: 15_000 }).toEqual(["theirs"]);
      expect(await settled(() => settings(tauri), { quietMs: 2_000 })).toEqual(["#ffc9c9", false]);
      expect(readFileSync(sketch, "utf8")).toBe(theirs);
      await expect(screen.getByRole("button", "Keep mine")).toHaveCount(0);
    },
  );

  test(
    "open-media-and-diagram-files: half of a file changes nothing on the board, and the whole one, put in its place, does",
    { platforms: ["tauri"] },
    async ({ tauri, sketch }) => {
      const half = drawing("half").slice(0, 60);
      writeFileSync(sketch, half);
      // Longer than the watchers and the question to the page.
      expect((await settled(() => board(tauri), { quietMs: 3_000 })).ids).toEqual(["original"]);
      expect(readFileSync(sketch, "utf8")).toBe(half);

      const other = join(sketch, "..", "next.tmp");
      writeFileSync(other, drawing("whole"));
      renameSync(other, sketch);
      await expect.poll(async () => (await board(tauri)).ids, { timeout: 15_000 }).toEqual(["whole"]);
    },
  );

  test(
    "open-media-and-diagram-files: a diagram written by another program, in the form of the generator, is no undo step",
    { platforms: ["tauri"] },
    async ({ tauri, sketch }) => {
      // A step for the undo, which is saved.
      await drawRectangle(tauri);
      await expect.poll(() => elementIds(sketch).length, { timeout: 10_000 }).toBe(2);
      const shape = (id: string, x: number, versionNonce: number) => JSON.parse(drawing(id)).elements[0] as Record<string, unknown>;
      const generated = JSON.stringify({
        type: "excalidraw", version: 2, source: "somebody else", appState: { viewBackgroundColor: "#ffffff" }, files: {},
        elements: [
          { ...shape("el-1", 20, 1), x: 20, index: undefined, version: 1, versionNonce: 1 },
          { ...shape("el-2", 20, 2), x: 200, index: undefined, version: 1, versionNonce: 2 },
        ],
      });
      writeFileSync(sketch, generated);
      await expect.poll(async () => (await board(tauri)).ids, { timeout: 15_000 }).toEqual(["el-1", "el-2"]);
      await undo(tauri);
      expect((await settled(() => board(tauri), { quietMs: 2_000 })).ids).toEqual(["el-1", "el-2"]);
      expect(readFileSync(sketch, "utf8")).toBe(generated);
    },
  );
});
