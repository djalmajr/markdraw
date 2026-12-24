// MRK-185 — a drawing that cannot be opened is never replaced.
//
// A `.excalidraw` file whose content is not a drawing used to open as a blank
// canvas, and the first shape drawn there replaced the whole file. The test
// compares the bytes on disk. The other ways to lose a drawing (a late read, a
// rename, a delete, quitting) are in
// packages/ui/src/composables/desktop-drawing-files.vtest.ts.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { fileTabs } from "./support/locators.ts";
import { settled } from "./support/settled.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "unreadable-drawing");

const GOOD = JSON.stringify({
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
/** The same drawing, cut in the middle: what a sync conflict or a full disk leaves. */
const BROKEN = GOOD.slice(0, GOOD.length / 2);

const test = base.extend<{ folder: string }>({
  folder: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    try {
      writeFileSync(join(root, "broken.excalidraw"), BROKEN);
      writeFileSync(join(root, "good.excalidraw"), GOOD);
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByRole("navigation").getByText("broken.excalidraw")).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

// Copied from document-keeps-its-folder.e2e.ts, which another change is editing.
/** Finds the Excalidraw iframe through any shadow root, as `frame`. */
const WITH_FRAME = `const find = (root) => { for (const el of root.querySelectorAll('*')) { if (el.tagName === 'IFRAME' && el.contentDocument?.querySelector('.excalidraw')) return el; const inner = el.shadowRoot && find(el.shadowRoot); if (inner) return inner; } return null; }; const frame = find(document);`;

const canvasReady = (tauri: Tauri) =>
  tauri.evalJs(`(() => { ${WITH_FRAME} return !!frame?.contentDocument.querySelector('canvas.interactive'); })()`);

/** The notice of the pane: its text, and whether an editor is on screen too. */
const pane = async (tauri: Tauri): Promise<{ notice: string; editors: number }> =>
  JSON.parse(
    String(
      await tauri.evalJs(
        `(() => { const panel = document.querySelector('[data-pane-index="0"]'); return JSON.stringify({ notice: panel?.querySelector('.media-stage .media-message')?.textContent ?? '', editors: panel?.querySelectorAll('z-frame').length ?? -1 }); })()`,
      ),
    ),
  ) as { notice: string; editors: number };

/** Presses the Save shortcut; true when the app took it. */
const pressSave = (tauri: Tauri) =>
  tauri.evalJs(
    `(() => { const mac = navigator.platform.startsWith('Mac'); return !document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 's', code: 'KeyS', ctrlKey: !mac, metaKey: mac, bubbles: true, cancelable: true })); })()`,
  );

describe("a drawing that cannot be opened (MRK-185)", () => {
  test(
    "open-media-and-diagram-files: a broken drawing shows a notice and keeps its bytes, a good one opens, and the repaired one opens again",
    { platforms: ["tauri"] },
    async ({ screen, tauri, folder }) => {
      const broken = join(folder, "broken.excalidraw");
      const tree = screen.getByRole("navigation");

      await tree.getByText("broken.excalidraw").doubleTap();
      await expect(fileTabs(screen, "broken.excalidraw")).toHaveCount(1);
      await expect
        .poll(async () => (await pane(tauri)).notice, { timeout: 30_000 })
        .toMatch(/^Could not open this drawing\. No change was made to the file\. Reason: \S/);
      expect((await pane(tauri)).editors).toBe(0);
      expect(await pressSave(tauri)).toBe(true);
      // Longer than the 400 ms after which a drawing is written.
      expect(await settled(async () => readFileSync(broken, "utf8"), { quietMs: 2_000 })).toBe(BROKEN);

      await tree.getByText("good.excalidraw").doubleTap();
      await expect(fileTabs(screen, "good.excalidraw")).toHaveCount(1);
      await expect.poll(() => canvasReady(tauri), { timeout: 30_000 }).toBe(true);
      expect(await pane(tauri)).toEqual({ notice: "", editors: 1 });
      expect(readFileSync(broken, "utf8")).toBe(BROKEN);

      // The way back: the file is repaired outside the app and opened again.
      writeFileSync(broken, GOOD);
      await fileTabs(screen, "broken.excalidraw").tap();
      await expect.poll(() => pane(tauri), { timeout: 30_000 }).toEqual({ notice: "", editors: 1 });
      await expect.poll(() => canvasReady(tauri), { timeout: 30_000 }).toBe(true);
    },
  );
});
