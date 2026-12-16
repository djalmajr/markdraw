// Bugbash OF5 (open-file-from-tree explore triage, 2026-12-16,
// phase 1 static): the FIRST tree click on media/sample.jpg
// showed "Unable to display sample.jpg"; closing the tab and
// clicking the same row again rendered the image. sample.pdf
// behaved the same way in that run (its first-open case is
// already probed by pdf-displays.e2e.ts). Verdict: undecidable
// statically. Candidate paths are all cited, none is proven as
// the run's mechanism: the workspace copy lives under a dot
// path (.tmp/...), so the viewer takes the blob route
// (routeMediaAsset, apps/desktop/src/lib/media-asset.ts); the
// blob loader identity is recreated per read (mediaBlob(),
// packages/ui/src/components/pane-view.tsx:210, wrapping
// resolveFileBlob in apps/desktop/src/app.tsx) while
// MediaViewer's load effect is keyed on that identity and
// revokes the previous object URL (media-viewer.tsx:71-96) —
// a revoke racing the <img> load would stick via onError ->
// setImageError(true) (:377); a confined-read timing failure
// on the very first click would land in the same branch. The
// PDF half may be the already-fixed OM1 worker fetch (baseline
// fetches bytes on the main thread, media-viewer.tsx:161) or
// the same race. This plain probe passes if the first open
// renders (run symptom transient/reader timing: pin it) and
// times out on the image assertion if the error sticks
// (phase 2 then has a reproduced defect and can bisect).
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts and adjusts locators).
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
      `tg-of5-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash OF5 sample.jpg on first open (undecidable probe)", () => {
  test(
    "the first tree click on sample.jpg renders the image, with no 'Unable to display' text",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("media").doubleTap();
      await nav.getByText("sample.jpg").tap();

      // Poll the DOM for a rendered (decoded) image: the viewer
      // mounts the <img> only after the blob read lands, and the
      // reader's role for it ('img', reader.ts) never matches a
      // getByRole("img") query — the runner canonicalizes the
      // query to 'image' and resolve compares exactly, so that
      // locator reads 0 matches even with the node in the tree
      // (run 2 and phase 2 both: 202 polls, node in snapshot).
      // naturalWidth > 0 proves decode, not just element presence.
      await expect
        .poll(
          async () =>
            String(
              await tauri.evalJs(
                `(() => { const imgs = Array.prototype.slice.call(document.images); const hit = imgs.some(function (i) { return ((i.getAttribute('alt') || '') + (i.getAttribute('aria-label') || '') + (i.getAttribute('title') || '')).indexOf('sample.jpg') >= 0 && i.naturalWidth > 0; }); return hit ? 'img' : ''; })()`,
              ),
            ),
          { timeout: 20_000 },
        )
        .toBe("img");
      await expect(
        screen.getByText(/Unable to display sample\.jpg/),
      ).toBeHidden();
    },
  );
});
