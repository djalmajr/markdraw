// Bugbash OM2 (open-media-and-diagram-files explore triage, 2026-12-16,
// phase 1 static): double-clicking sketch.excalidraw showed no
// Excalidraw editor in the semantic tree — only the file name and a
// chat chip. Verdict: the test engine could not see the editor, app
// side unproven. The desktop editor is the guest app inside a
// same-origin <z-frame> iframe (ExcalidrawFrame in
// apps/desktop/src/components/excalidraw-frame.tsx, guestOrigin =
// window.location.origin). At the time the engine skipped every
// iframe; e2e-tauri 0.4.0 reads a same-origin one, but never a
// canvas, which is where the scene is drawn. The scene itself loads
// through read_file in the frame host. So this test looks for the
// guest's canvas in its document through the tauri fixture
// (same-origin, so the host page may read it). If it finds no
// guest, check the guest asset prep
// (scripts/prepare-excalidraw-guest.mjs via dev:frontend) in the
// spawned instance before blaming the app.
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "..",
  "..",
  "..",
  "..",
);
const SAMPLE = join(
  PROJECT_ROOT,
  "apps/desktop/e2e/fixtures/sample-workspace",
);

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    const root = join(
      PROJECT_ROOT,
      ".tmp",
      "bugbash",
      `bd-om2-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
    );
    cpSync(SAMPLE, root, { recursive: true });
    try {
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByText("notes.md")).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

describe("bugbash OM2 excalidraw guest", () => {
  test(
    "sketch.excalidraw mounts the Excalidraw guest in its frame",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("diagramas").doubleTap();
      await nav.getByText("arquitetura").doubleTap();
      await nav.getByText("sketch.excalidraw").tap();

      // The guest runs in an iframe inside nested shadow roots
      // (the host document has no direct z-frame/iframe to query,
      // which is why the first probe read '' for 20 s while the
      // guest was mounted). Walk every shadow root for an iframe
      // whose same-origin document holds the Excalidraw canvas.
      await expect
        .poll(
          async () =>
            String(
              await tauri.evalJs(
                `(() => { try { function search(root, depth) { if (!root || depth > 8) return ''; const els = root.querySelectorAll ? root.querySelectorAll('*') : []; for (let i = 0; i < els.length; i++) { const el = els[i]; if (el.tagName === 'IFRAME') { try { const d = el.contentDocument; if (d && (d.querySelector('.excalidraw') || d.querySelector('canvas'))) return 'canvas'; } catch (e) {} } if (el.shadowRoot) { const r = search(el.shadowRoot, depth + 1); if (r) return r; } } return ''; } return search(document, 0); } catch (e) { return 'err:' + e; } })()`,
              ),
            ),
          { timeout: 20_000 },
        )
        .toMatch(/excalidraw|canvas/);
    },
  );
});
