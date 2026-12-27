// MRK-311 — a stroke made while the assistant works on the drawing is saved when the
// assistant fails, with the real page of the drawing, its timer and the disk.
//
// The assistant is the scripted mock (packages/ai/src/mock-provider.ts). It reads the
// file before it writes. Here that read is a named pipe, which does not answer: the
// assistant gives up after two seconds, and the answer that comes later changes nothing.
// A pipe with this behaviour exists on Linux and macOS only. The other cases (a write
// that fails or stops in the middle, the close of the tab while the assistant writes,
// two panes, another tab, a save that never ends) are over a disk in memory, in the
// mounted tests of packages/ui.
import { execFileSync } from "node:child_process";
import { closeSync, constants, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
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
  /** Puts a pipe in the place of the file: the next read of it waits. */
  holdRead: () => void;
  /** Whether somebody waits for the pipe. From then on the file is in its place again. */
  isRead: () => boolean;
  /** Ends the read that waits, with `text`. */
  answer: (text: string) => void;
}

const test = base.extend<{ sketch: Sketch }>({
  sketch: async ({ app, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    // On the same disk, and out of the folder that the app watches.
    const aside = mkdtempSync(join(TMP_BASE, "aside-"));
    const path = join(root, NAME);
    let pipe: number | undefined;
    const answer = (text: string) => {
      if (pipe === undefined) return;
      const end = pipe;
      pipe = undefined;
      try {
        writeSync(end, text);
      } finally {
        closeSync(end);
      }
    };
    try {
      writeFileSync(path, DRAWING);
      writeFileSync(join(aside, "file"), DRAWING);
      execFileSync("mkfifo", [join(aside, "pipe")]);
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await use({
        path,
        holdRead: () => renameSync(join(aside, "pipe"), path),
        isRead: () => {
          try {
            // Refused while nobody reads.
            pipe = openSync(path, constants.O_WRONLY | constants.O_NONBLOCK);
          } catch {
            return false;
          }
          renameSync(join(aside, "file"), path);
          return true;
        },
        answer,
      });
    } finally {
      answer("");
      rmSync(root, { recursive: true, force: true });
      rmSync(aside, { recursive: true, force: true });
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

      sketch.holdRead();
      const composer = screen.getByPlaceholder(/ask about|ask anything/i);
      const spec = { nodes: [{ id: "a", lane: "left", title: "Generated" }], edges: [] };
      await composer.fill(`#mock-tool app__excalidraw_generate ${JSON.stringify({ spec, path: NAME, mode: "append" })}`);
      await composer.press("Enter");
      await expect.poll(async () => sketch.isRead(), { timeout: 30_000 }).toBe(true);

      await drawRectangle(tauri);
      await expect.poll(() => shapes(tauri), { timeout: 10_000 }).toBe(1);
      // The person is told, and the stroke is saved. No gesture after it.
      await expect(screen.getByText("The disk did not answer.").first()).toBeVisible({ timeout: 10_000 });
      await expect.poll(async () => readFileSync(sketch.path, "utf8") !== DRAWING, { timeout: 10_000 }).toBe(true);

      // The read ends now, too late: a diagram would have more shapes than the stroke.
      sketch.answer(DRAWING);
      expect(await settled(async () => elementIds(sketch.path).length, { quietMs: 2_000 })).toBe(1);
      expect(await shapes(tauri)).toBe(1);

      await fileTabs(screen, NAME).getByRole("button", "Close Tab").tap();
      await expect(fileTabs(screen, NAME)).toHaveCount(0);
      await expect(screen.getByRole("alertdialog")).toBeHidden();
    },
  );
});
