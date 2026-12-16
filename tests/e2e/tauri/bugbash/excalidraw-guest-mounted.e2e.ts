// Bugbash OM2 (open-media-and-diagram-files explore triage, 2026-12-16,
// phase 1 static): double-clicking sketch.excalidraw showed no
// Excalidraw editor in the semantic tree — only the file name and a
// chat chip. Verdict: engine artifact (observation blindness), app
// side unproven. The desktop editor is the guest app inside a
// same-origin <z-frame> iframe (ExcalidrawFrame in
// apps/desktop/src/components/excalidraw-frame.tsx, guestOrigin =
// window.location.origin), and the engine reader skips every IFRAME
// (tools/e2e-engine-tauri/src/reader.ts, SKIP table), so the guest's
// canvas and controls can never appear in an observation; the scene
// itself loads through read_file in the frame host. This draft
// probes the guest document directly through the tauri fixture
// (same-origin, so the host page may read it) instead of asserting
// on semantic nodes the reader cannot produce. If the probe finds
// no guest, phase 2 must check the guest asset prep
// (scripts/prepare-excalidraw-guest.mjs via dev:frontend) in the
// spawned instance before blaming the app.
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts and adjusts locators/probes).
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "../../../../tools/e2e-engine-tauri/src/index.ts";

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
