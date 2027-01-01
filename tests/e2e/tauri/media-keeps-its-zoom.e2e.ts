// MRK-267 — an image and a PDF keep their zoom and position while their tab is
// open. The viewer is one per pane and started over for every file, so going to
// another tab and back lost both.
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { Screen, TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { fileTabs } from "./support/locators.ts";
import { settled } from "./support/settled.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const SAMPLE = join(PROJECT_ROOT, "apps/desktop/e2e/fixtures/sample-workspace");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "media-keeps-its-zoom");

const PAGES = 8;

/** A PDF of `count` empty pages: the sample has only what fits in one view. */
function pdfOf(count: number): string {
  const ids = Array.from({ length: count }, (_, index) => index + 3);
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Count ${count} /Kids [${ids.map((id) => `${id} 0 R`).join(" ")}] >>`,
    ...ids.map(() => "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 600] /Resources << >> >>"),
  ];
  let text = "%PDF-1.4\n";
  const offsets = objects.map((body, index) => {
    const offset = text.length;
    text += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const xref = text.length;
  text += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  text += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  return `${text}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    try {
      cpSync(SAMPLE, root, { recursive: true });
      writeFileSync(join(root, "aaa-pages.pdf"), pdfOf(PAGES));
      cpSync(join(SAMPLE, "media", "sample.png"), join(root, "aab-photo.png"));
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByRole("navigation").getByText("aaa-pages.pdf")).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

interface Viewer {
  file: string | null;
  zoom: string | null;
  transform: string;
  pages: number;
  /** Page at the top of the view, and how far into it, in hundredths. */
  page: number;
  into: number;
}

const readViewer = async (tauri: TauriFixtures["tauri"], pane = 0): Promise<Viewer> =>
  JSON.parse(
    String(
      await tauri.evalJs(
        `(() => {
          const viewer = document.querySelector('[data-pane-index="${pane}"] .media-viewer');
          const edge = viewer?.querySelector('.media-stage')?.getBoundingClientRect().top ?? 0;
          const pages = Array.from(viewer?.querySelectorAll('canvas.media-pdf-page') ?? []);
          const page = pages.findIndex((el) => el.getBoundingClientRect().bottom > edge);
          const box = pages[page]?.getBoundingClientRect();
          return JSON.stringify({
            file: viewer?.querySelector('.media-filename')?.textContent ?? null,
            zoom: viewer?.querySelector('.zoom-controls-label')?.textContent ?? null,
            transform: viewer?.querySelector('img.media-image')?.style.transform ?? '',
            pages: pages.length,
            page: page + 1,
            into: box ? Math.round((edge - box.top) / box.height * 100) : 0,
          });
        })()`,
      ),
    ),
  ) as Viewer;

const PDF = "aaa-pages.pdf";
const PHOTO = "aab-photo.png";

const open = async (screen: Screen, tauri: TauriFixtures["tauri"], name: string, pane = 0) => {
  await screen.getByRole("navigation").getByText(name).doubleTap();
  await expect.poll(async () => (await readViewer(tauri, pane)).file, { timeout: 20_000 }).toBe(name);
};

const goTo = async (screen: Screen, tauri: TauriFixtures["tauri"], name: string) => {
  await fileTabs(screen, name).tap();
  await expect.poll(async () => (await readViewer(tauri)).file, { timeout: 20_000 }).toBe(name);
};

const scrollPdf = (tauri: TauriFixtures["tauri"], page: number) =>
  tauri.evalJs(
    `(() => {
      const stage = document.querySelector('[data-pane-index="0"] .media-stage');
      const box = stage.querySelectorAll('canvas.media-pdf-page')[${page - 1}].getBoundingClientRect();
      stage.scrollTop += box.top - stage.getBoundingClientRect().top + box.height * 0.3;
      return 'ok';
    })()`,
  );

/** Every page at its size: the last one is drawn last. */
const pdfDrawn = async (tauri: TauriFixtures["tauri"]) => {
  await expect.poll(async () => (await readViewer(tauri)).pages, { timeout: 20_000 }).toBe(PAGES);
  return settled(() => readViewer(tauri));
};

describe("open-media-and-diagram-files: zoom and position belong to the tab (MRK-267)", () => {
  test(
    "open-media-and-diagram-files: an image and a PDF come back from another tab as they were left",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await open(screen, tauri, PDF);
      const fitted = await pdfDrawn(tauri);
      await screen.getByRole("button", "Zoom out").tap();
      await expect.poll(async () => (await readViewer(tauri)).zoom).not.toBe(fitted.zoom);
      await pdfDrawn(tauri);
      await scrollPdf(tauri, 5);
      const pdf = await settled(() => readViewer(tauri));
      expect(pdf.page).toBe(5);

      await open(screen, tauri, PHOTO);
      expect((await readViewer(tauri)).zoom).toBe("Fit");
      await screen.getByRole("button", "Zoom in").tap();
      await expect.poll(async () => (await readViewer(tauri)).zoom).toBe("125%");
      const photo = await settled(() => readViewer(tauri));

      await goTo(screen, tauri, PDF);
      const back = await pdfDrawn(tauri);
      expect(back.zoom).toBe(pdf.zoom);
      expect(back.page).toBe(5);
      expect(Math.abs(back.into - pdf.into)).toBeLessThanOrEqual(1);

      await goTo(screen, tauri, PHOTO);
      expect(await settled(() => readViewer(tauri))).toEqual(photo);
    },
  );

  test(
    "open-media-and-diagram-files: a fitted PDF follows its pane, and the same image has a zoom in each pane",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await open(screen, tauri, PDF);
      const wide = await pdfDrawn(tauri);
      await scrollPdf(tauri, 4);
      await expect.poll(async () => (await readViewer(tauri)).page).toBe(4);
      const before = await settled(() => readViewer(tauri));
      await screen.getByRole("button", /split editor/i).tap();
      const percent = (viewer: Viewer) => Number.parseInt(viewer.zoom ?? "", 10);
      await expect.poll(async () => percent(await readViewer(tauri)), { timeout: 20_000 }).toBeLessThan(percent(wide));
      const narrow = await settled(() => readViewer(tauri));
      expect(narrow.page).toBe(4);
      expect(Math.abs(narrow.into - before.into)).toBeLessThanOrEqual(1);

      // Pane 2 is the active one after the split — and holds a PDF of its
      // own (MRK-207), so pane 1's tab is the first.
      await open(screen, tauri, PHOTO, 1);
      await screen.getByRole("button", "Zoom in").nth(1).tap();
      await expect.poll(async () => (await readViewer(tauri, 1)).zoom).toBe("125%");
      await fileTabs(screen, PDF).first().tap();
      await open(screen, tauri, PHOTO);
      expect((await settled(() => readViewer(tauri))).zoom).toBe("Fit");
      expect((await readViewer(tauri, 1)).zoom).toBe("125%");
    },
  );
});
