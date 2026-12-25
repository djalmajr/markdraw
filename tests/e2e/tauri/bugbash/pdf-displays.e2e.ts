// Bugbash OM1 (open-media-and-diagram-files explore triage, 2026-12-16,
// phase 1 static): media/sample.pdf showed "Unable to display
// sample.pdf" (with a contradictory "1 page" count) instead of an
// embedded PDF. Verdict: app defect at explore time, corrected at
// this baseline. The workspace copy lives under a dot path (.tmp/...),
// so the viewer takes the blob route (routeMediaAsset in
// apps/desktop/src/lib/media-asset.ts); the old code handed that
// blob: URL to pdf.js's worker fetch, which WebKitGTK answers with
// status 0. Baseline commit fb1c276 fetches the bytes on the main
// thread instead (packages/ui/src/components/media-viewer.tsx,
// `fetch(src)` before `getDocument({ data })`), pinned by the unit
// regression "loads a blob PDF from fetched bytes, not its URL" in
// media-viewer.vtest.tsx. This draft proves the fix on the real
// WebKitGTK webview, which the unit mock cannot.
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts and adjusts locators).
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { settled } from "../support/settled.ts";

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
      `bd-om1-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

interface PdfView {
  zoom: string | null;
  /** Width of the first page on the screen, and what the stage leaves for it. */
  page: number;
  room: number;
  /** Pixels of the canvas for each pixel of the screen. */
  sharpness: number;
  /** How far the stage can scroll sideways, and where the page starts and ends
   *  against the inside of the stage. */
  sideways: number;
  left: number;
  right: number;
}

const readPdf = async (tauri: TauriFixtures["tauri"]): Promise<PdfView> =>
  JSON.parse(
    String(
      await tauri.evalJs(
        `(() => {
          const viewer = document.querySelector('[data-pane-index="0"] .media-viewer');
          const stage = viewer?.querySelector('.media-stage');
          const canvas = viewer?.querySelector('canvas.media-pdf-page');
          const page = canvas?.getBoundingClientRect();
          const inside = (stage?.getBoundingClientRect().left ?? 0) + (stage?.clientLeft ?? 0);
          return JSON.stringify({
            zoom: viewer?.querySelector('.zoom-controls-label')?.textContent ?? null,
            page: page?.width ?? 0,
            room: (stage?.clientWidth ?? 0) - 32,
            sharpness: page ? canvas.width / (page.width * devicePixelRatio) : 0,
            sideways: stage ? stage.scrollWidth - stage.clientWidth : 0,
            left: page ? page.left - inside : 0,
            right: page ? inside + stage.clientWidth - page.right : 0,
          });
        })()`,
      ),
    ),
  ) as PdfView;

const scrollSideways = (tauri: TauriFixtures["tauri"], to: number) =>
  tauri.evalJs(
    `(() => { document.querySelector('[data-pane-index="0"] .media-stage').scrollLeft = ${to}; return 'ok'; })()`,
  );

describe("bugbash OM1 sample.pdf displays", () => {
  test(
    "sample.pdf renders in the embedded PDF viewer, not 'Unable to display'",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("media").doubleTap();
      await nav.getByText("sample.pdf").tap();

      await expect(screen.getByText(/1 page/)).toBeVisible();
      await expect(
        screen.getByText(/Unable to display sample\.pdf/),
      ).toBeHidden();
    },
  );

  // MRK-271: the page stopped at the width of the pane, and was drawn with fewer
  // pixels than the screen has.
  test(
    "open-media-and-diagram-files: a PDF fits the pane, and past it the page grows and scrolls to both sides",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("media").doubleTap();
      await nav.getByText("sample.pdf").tap();
      await expect.poll(async () => (await readPdf(tauri)).sharpness, { timeout: 20_000 }).toBeCloseTo(1, 2);
      const fitted = await settled(() => readPdf(tauri));
      expect(Math.abs(fitted.page - fitted.room)).toBeLessThanOrEqual(1);
      expect(fitted.sideways).toBe(0);
      expect(fitted.sharpness).toBeCloseTo(1, 2);

      const percent = (view: PdfView) => Number.parseInt(view.zoom ?? "", 10);
      for (const step of [1, 2]) {
        await screen.getByRole("button", "Zoom in").tap();
        await expect.poll(async () => percent(await readPdf(tauri))).toBe(percent(fitted) + step * 25);
      }
      const zoomed = await settled(() => readPdf(tauri));
      const grown = percent(zoomed) / percent(fitted);
      expect(Math.abs(zoomed.page / fitted.page - grown)).toBeLessThan(0.02);
      expect(zoomed.sharpness).toBeCloseTo(1, 2);
      expect(zoomed.sideways).toBeGreaterThan(0);

      await scrollSideways(tauri, 0);
      await expect.poll(async () => Math.round((await readPdf(tauri)).left)).toBe(16);
      await scrollSideways(tauri, 100_000);
      await expect.poll(async () => Math.round((await readPdf(tauri)).right)).toBeGreaterThanOrEqual(15);

      await screen.getByRole("button", "Fit width").tap();
      await expect.poll(async () => (await readPdf(tauri)).zoom).toBe(fitted.zoom);
      const back = await settled(() => readPdf(tauri));
      expect(back.page).toBeCloseTo(fitted.page, 0);
      expect(back.sideways).toBe(0);
    },
  );
});
