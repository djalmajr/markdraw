// MRK-199 — a drawing that the disk refuses, in the real app, with a read-only file.
//
// The strokes stay until the disk takes them or the person gives them up: another tab,
// the close of the tab and "Save and close" keep them, and only "Discard" drops them.
// The mounted tests (packages/ui/src/composables/desktop-tab-actions.vtest.ts) have the
// other states and gestures, over a disk that they make up.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { Screen, TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { drawRectangle, elementIds, WITH_FRAME } from "./support/drawing.ts";
import { fileTabs } from "./support/locators.ts";
import { settled } from "./support/settled.ts";

const base = baseTest as unknown as TestAPI<TestFixtures & TauriFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "drawing-not-saved");
const NAME = "sketch.excalidraw";
const DRAWING = JSON.stringify({ type: "excalidraw", version: 2, source: "https://excalidraw.com", elements: [], appState: { viewBackgroundColor: "#ffffff" }, files: {} });
/** The app tries again every 5 seconds. */
const NEXT_TRY = { timeout: 15_000 };

const shapes = (tauri: TauriFixtures["tauri"]) => tauri.evalJs(`(async () => { ${WITH_FRAME}
  const host = frame?.closest('z-frame') ?? frame?.getRootNode().host;
  return (await host?.getScene?.())?.elements.filter((shape) => !shape.isDeleted).length ?? -1;
})()`);

/** A drawing that is open, with one stroke that the disk refused. `unlock` lets it write. */
const test = base.extend<{ refused: { path: string; unlock: () => void } }>({
  refused: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    const path = join(root, NAME);
    const unlock = () => { chmodSync(root, 0o755); chmodSync(path, 0o644); };
    try {
      writeFileSync(path, DRAWING);
      writeFileSync(join(root, "notes.md"), "# Notes\n");
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await screen.getByRole("navigation").getByText(NAME).doubleTap();
      await expect(fileTabs(screen, NAME)).toHaveCount(1);
      await expect.poll(() => shapes(tauri), { timeout: 30_000 }).toBe(0);
      chmodSync(path, 0o444);
      chmodSync(root, 0o555);
      await drawRectangle(tauri);
      const message = screen.getByRole("alertdialog");
      await expect(message).toContainText("The drawing could not be saved");
      await message.getByRole("button", "OK").tap();
      await expect(message).toBeHidden();
      await use({ path, unlock });
    } finally {
      unlock();
      rmSync(root, { recursive: true, force: true });
    }
  },
});

/** Closes the tab of the drawing, up to the question, which names it. */
async function askToClose(screen: Screen) {
  await fileTabs(screen, NAME).getByRole("button", "Close Tab").tap();
  const question = screen.getByRole("alertdialog");
  await expect(question).toContainText(NAME);
  return question;
}

describe("open-media-and-diagram-files: a drawing that the disk refuses (MRK-199)", () => {
  test(
    "open-media-and-diagram-files: another tab, Cancel and Save and close keep the strokes, and they are saved once the disk takes them",
    { platforms: ["tauri"] },
    async ({ screen, tauri, refused }) => {
      const tree = screen.getByRole("navigation");
      await tree.getByText("notes.md").doubleTap();
      await expect(fileTabs(screen, "notes.md")).toHaveCount(1);
      // The canvas went away.
      await expect.poll(() => shapes(tauri), { timeout: 10_000 }).toBe(-1);
      await fileTabs(screen, NAME).tap();
      await expect.poll(() => shapes(tauri), { timeout: 30_000 }).toBe(1);

      let question = await askToClose(screen);
      await question.getByRole("button", "Cancel").tap();
      await expect(question).toBeHidden();
      await expect(fileTabs(screen, NAME)).toHaveCount(1);

      question = await askToClose(screen);
      await question.getByRole("button", "Save and close").tap();
      await expect(screen.getByText(`Could not save ${NAME} — the tab stayed open.`)).toBeVisible();
      await expect(screen.getByText(/^The file or its folder is read-only/)).toBeVisible();
      await expect(fileTabs(screen, NAME)).toHaveCount(1);
      expect(await shapes(tauri)).toBe(1);
      expect(readFileSync(refused.path, "utf8")).toBe(DRAWING);

      // No other gesture: the next try writes it.
      refused.unlock();
      await expect.poll(() => elementIds(refused.path).length, NEXT_TRY).toBe(1);
      await fileTabs(screen, NAME).getByRole("button", "Close Tab").tap();
      await expect(fileTabs(screen, NAME)).toHaveCount(0);
      await expect(screen.getByRole("alertdialog")).toBeHidden();
    },
  );

  test(
    "open-media-and-diagram-files: Discard closes the tab, and nothing is written later",
    { platforms: ["tauri"] },
    async ({ screen, refused }) => {
      const question = await askToClose(screen);
      await question.getByRole("button", "Discard").tap();
      await expect(fileTabs(screen, NAME)).toHaveCount(0);
      refused.unlock();
      // Longer than the time to the next try.
      expect(await settled(async () => readFileSync(refused.path, "utf8"), { quietMs: 7_000 })).toBe(DRAWING);
    },
  );
});
