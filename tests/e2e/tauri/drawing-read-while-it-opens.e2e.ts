// MRK-449 — the file of a drawing can take longer to read than the page of the drawing takes to
// load. It then arrives in the middle of the opening: after the page said hello and the
// app answered, and before the page is ready. The drawing has to be on the canvas, and the
// next stroke must not replace it in the file.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { drawRectangle, elementIds, WITH_FRAME } from "./support/drawing.ts";
import { fileTabs } from "./support/locators.ts";
import { settled } from "./support/settled.ts";

const test = baseTest as unknown as TestAPI<TestFixtures & TauriFixtures, WorkerFixtures>;
const TMP_BASE = join(fileURLToPath(new URL(".", import.meta.url)), "../../../.tmp/drawing-read-while-it-opens");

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
  ],
  appState: { viewBackgroundColor: "#ffffff" },
  files: {},
});

/** The read of the file ends right after the app answered the first hello of the page:
 *  the listener of the frame is older than this one, so it heard the hello before. */
const READ_ENDS_AT_HELLO = `(() => {
  const real = window.fetch;
  window.__reads = { held: 0, hello: false };
  const hello = new Promise((resolve) => {
    const find = (root) => { for (const el of root.querySelectorAll('*')) { if (el.tagName === 'Z-FRAME') return el; const inner = el.shadowRoot && find(el.shadowRoot); if (inner) return inner; } return null; };
    const look = () => {
      if (!find(document)?.querySelector('iframe')) return setTimeout(look, 0);
      window.addEventListener('message', (event) => {
        if (event.data?.type !== '__CHILD_HELLO__') return;
        window.__reads.hello = true;
        resolve();
      });
    };
    look();
  });
  // The commands of the app go through fetch (ipc://localhost/<command>).
  window.fetch = (input, init) => {
    const answer = real.call(window, input, init);
    const address = String(input?.url ?? input);
    if (!/read_file/.test(address) || !String(init?.body ?? '').includes('sketch.excalidraw')) return answer;
    window.__reads.held += 1;
    return answer.then((value) => hello.then(() => value));
  };
  return 'holding';
})()`;

const shapes = (tauri: TauriFixtures["tauri"]) => tauri.evalJs(`(async () => { ${WITH_FRAME}
  const host = frame?.closest('z-frame') ?? frame?.getRootNode().host;
  return (await host?.getScene?.())?.elements.length ?? -1;
})()`);

describe("open-media-and-diagram-files: a drawing that is read while its page opens", () => {
  test(
    "open-media-and-diagram-files: it is on the canvas, and a stroke does not replace it",
    { platforms: ["tauri"] },
    async ({ app, screen, tauri }) => {
      mkdirSync(TMP_BASE, { recursive: true });
      const root = mkdtempSync(join(TMP_BASE, "ws-"));
      const sketch = join(root, "sketch.excalidraw");
      try {
        writeFileSync(sketch, DRAWING);
        await app.clearState();
        await tauri.evalJs(`await window.__DEV__.openFolder(${JSON.stringify(root)}); 'opened'`);
        await expect(screen.getByRole("navigation").getByText("sketch.excalidraw")).toBeVisible();
        await tauri.evalJs(READ_ENDS_AT_HELLO);
        await screen.getByRole("navigation").getByText("sketch.excalidraw").doubleTap();
        await expect(fileTabs(screen, "sketch.excalidraw")).toHaveCount(1);
        await expect.poll(() => shapes(tauri), { timeout: 30_000 }).toBeGreaterThan(-1);
        const shown = await settled(() => shapes(tauri), { quietMs: 2_000 });
        const reads = await tauri.evalJs("JSON.stringify(window.__reads)");
        await drawRectangle(tauri);
        const ids = await settled(async () => elementIds(sketch), { quietMs: 3_000 });
        expect(reads).toContain('"hello":true');
        expect(reads).not.toContain('"held":0');
        expect(shown).toBe(1);
        expect(ids).toHaveLength(2);
        expect(ids[0]).toBe("original");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
