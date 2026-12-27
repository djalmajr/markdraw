// MRK-311 — a stroke made while the assistant works on the drawing is saved when the
// assistant fails, with the real page of the drawing, its timer and the disk.
//
// The assistant is the scripted mock (packages/ai/src/mock-provider.ts). It reads the
// file before it writes. Here that read, and no other one, does not answer: the assistant
// gives up after two seconds, and the answer that comes later changes nothing. The page
// holds the call back: the app refuses at once what is not a usual file, as a pipe. The
// mock says "succeeded" also when the assistant wrote nothing. The other cases (a write
// that fails or stops in the middle, the close of the tab while the assistant writes,
// two panes, another tab, a save that never ends) are over a disk in memory, in the
// mounted tests of packages/ui.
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
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "drawing-after-failed-diagram");
const NAME = "sketch.excalidraw";
const DRAWING = JSON.stringify({ type: "excalidraw", version: 2, source: "https://excalidraw.com", elements: [], appState: { viewBackgroundColor: "#ffffff" }, files: {} });

const shapes = (tauri: TauriFixtures["tauri"]) => tauri.evalJs(`(async () => { ${WITH_FRAME}
  const host = frame?.closest('z-frame') ?? frame?.getRootNode().host;
  return (await host?.getScene?.())?.elements.filter((shape) => !shape.isDeleted).length ?? -1;
})()`);

interface Sketch {
  path: string;
  /** The next read of the file by the assistant waits. */
  holdRead: () => Promise<unknown>;
  /** Whether it waits. */
  isRead: () => Promise<boolean>;
  /** Ends it, with `text`. */
  answer: (text: string) => Promise<unknown>;
}

const test = base.extend<{ sketch: Sketch }>({
  sketch: async ({ app, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    const path = join(root, NAME);
    try {
      writeFileSync(path, DRAWING);
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await use({
        path,
        holdRead: () => tauri.evalJs(`(() => {
          const original = window.fetch;
          window.fetch = (input, init) => {
            if (!String(input?.url ?? input).endsWith('/read_file_relative')) return original.call(window, input, init);
            window.fetch = original;
            return new Promise((resolve) => {
              window.__heldRead = (text) => resolve(new Response(text, { headers: { 'content-type': 'text/plain', 'Tauri-Response': 'ok' } }));
            });
          };
          return 'held';
        })()`),
        isRead: async () => await tauri.evalJs("typeof window.__heldRead === 'function'") === true,
        answer: (text) => tauri.evalJs(`window.__heldRead(${JSON.stringify(text)}); 'answered'`),
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

describe("ai-tool-activity-and-approval: a diagram that fails in an open drawing (MRK-311)", () => {
  test(
    "ai-tool-activity-and-approval: a stroke made while the assistant works is saved without another gesture when it fails",
    { platforms: ["tauri"] },
    async ({ screen, tauri, sketch }) => {
      await screen.getByRole("navigation").getByText(NAME).doubleTap();
      await expect(fileTabs(screen, NAME)).toHaveCount(1);
      await expect.poll(() => shapes(tauri), { timeout: 30_000 }).toBe(0);

      await sketch.holdRead();
      const composer = screen.getByPlaceholder(/ask about|ask anything/i);
      const spec = { nodes: [{ id: "a", lane: "left", title: "Generated" }], edges: [] };
      await composer.fill(`#mock-tool app__excalidraw_generate ${JSON.stringify({ spec, path: NAME, mode: "append" })}`);
      await composer.press("Enter");
      await expect.poll(() => sketch.isRead(), { timeout: 30_000 }).toBe(true);

      await drawRectangle(tauri);
      await expect.poll(() => shapes(tauri), { timeout: 10_000 }).toBe(1);
      // The person is told, and the stroke is saved. No gesture after it.
      await expect(screen.getByText("The disk did not answer.").first()).toBeVisible({ timeout: 10_000 });
      await expect.poll(async () => readFileSync(sketch.path, "utf8") !== DRAWING, { timeout: 10_000 }).toBe(true);

      // The read ends now, too late: a diagram would have more shapes than the stroke.
      await sketch.answer(DRAWING);
      expect(await settled(async () => elementIds(sketch.path).length, { quietMs: 2_000 })).toBe(1);
      expect(await shapes(tauri)).toBe(1);

      await fileTabs(screen, NAME).getByRole("button", "Close Tab").tap();
      await expect(fileTabs(screen, NAME)).toHaveCount(0);
      await expect(screen.getByRole("alertdialog")).toBeHidden();
    },
  );
});
