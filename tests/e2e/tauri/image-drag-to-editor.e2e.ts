// MRK-436: an image dragged from the preview to the editor of the same
// document is written as the document has it, in the language of the
// document. The preview shows the image from the app's address; the
// drop must not write that address, nor the whole path of the file.
//
// The drag is driven with a real DataTransfer in the page: the
// dragstart on the preview image populates it, and the same object is
// dropped on the editor, so the real handlers of both ends meet.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { picture } from "./support/picture.ts";
import { expandRow } from "./support/tree.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "image-drag");

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    try {
      writeFileSync(join(root, "foto.png"), picture(40));
      writeFileSync(join(root, "doc.md"), "# Doc\n\n![foto](foto.png)\n\nText.\n");
      writeFileSync(join(root, "doc.adoc"), "= Doc\n\nimage::foto.png[foto]\n\nText.\n");
      // The images are beside the folder of the document (MRK-446).
      for (const folder of ["docs", "imgs"]) mkdirSync(join(root, folder));
      writeFileSync(join(root, "imgs", "beside.png"), picture(60));
      writeFileSync(join(root, "docs", "side.adoc"), "= Side\n:imagesdir: {docdir}/../imgs\n\nimage::beside.png[beside]\n\nText.\n");
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByRole("navigation").getByText("doc.md")).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

const editorText = (tauri: Tauri) =>
  tauri.evalJs(
    `(() => { const el = document.querySelector('[data-pane-index="0"] .cm-content'); return el ? el.textContent : ''; })()`,
  );

/** How many images with one of these addresses the text has: the document has one, and a
 *  drop puts another one. In the middle of a text, AsciiDoc has one `:` and not two. */
const imagesIn = async (tauri: Tauri, image: RegExp) => String(await editorText(tauri)).match(image)?.length ?? 0;

/** Drags the preview image to the editor of the same pane, through the
 *  page's own DragEvents. */
async function dragPreviewImageToEditor(tauri: Tauri): Promise<void> {
  await tauri.evalJs(`(() => {
    const img = document.querySelector('[data-pane-index="0"] article.doc-body img');
    const cm = document.querySelector('[data-pane-index="0"] .cm-content');
    if (!img || !cm) throw new Error('preview image or editor not found');
    const dt = new DataTransfer();
    const rect = cm.getBoundingClientRect();
    const init = { bubbles: true, cancelable: true, dataTransfer: dt, clientX: rect.left + 4, clientY: rect.top + 8 };
    img.dispatchEvent(new DragEvent('dragstart', init));
    cm.dispatchEvent(new DragEvent('dragover', init));
    cm.dispatchEvent(new DragEvent('drop', init));
    return 'dropped';
  })()`);
}

async function openInEditAndPreview(screen: TestFixtures["screen"], tauri: Tauri, file: string) {
  await screen.getByRole("navigation").getByText(file).doubleTap();
  await expect
    .poll(
      () => tauri.evalJs(`(() => { const img = document.querySelector('[data-pane-index="0"] article.doc-body img'); return img ? img.src : ''; })()`),
      { timeout: 20_000 },
    )
    // In a folder with a dot in its path the app shows it from a `blob:`.
    .toMatch(/^(?:asset|blob):/);
  await screen.getByRole("banner").getByRole("tab", "Edit & Preview", { exact: true }).tap();
  await expect
    .poll(() => tauri.evalJs(`(() => String(!!document.querySelector('[data-pane-index="0"] .cm-line')))()`), { timeout: 10_000 })
    .toBe("true");
}

describe("image dragged from the preview to the editor (MRK-436)", () => {
  test(
    "open-media-and-diagram-files: a Markdown image is written as Markdown, not as the app's address",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      await openInEditAndPreview(screen, tauri, "doc.md");
      await dragPreviewImageToEditor(tauri);
      await expect.poll(() => imagesIn(tauri, /!\[foto\]\(foto\.png\)/g), { timeout: 10_000 }).toBe(2);
      const text = String(await editorText(tauri));
      expect(text).not.toContain("asset:");
      expect(text).not.toContain("blob:");
      expect(text).not.toContain(wsRoot);
    },
  );

  test(
    "open-media-and-diagram-files: an AsciiDoc image is written as AsciiDoc, not as the app's address",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await openInEditAndPreview(screen, tauri, "doc.adoc");
      await dragPreviewImageToEditor(tauri);
      await expect.poll(() => imagesIn(tauri, /image::?foto\.png\[foto\]/g), { timeout: 10_000 }).toBe(2);
      const text = String(await editorText(tauri));
      expect(text).not.toContain("asset:");
      expect(text).not.toContain("blob:");
    },
  );

  test(
    "open-media-and-diagram-files: an image beside the folder of the AsciiDoc document shows, and is dropped as it is written",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await expandRow(tauri, "docs");
      await openInEditAndPreview(screen, tauri, "side.adoc");
      await expect
        .poll(
          () => tauri.evalJs(`(() => document.querySelector('[data-pane-index="0"] article.doc-body img')?.naturalWidth ?? 0)()`),
          { timeout: 20_000 },
        )
        .toBe(60);
      await dragPreviewImageToEditor(tauri);
      await expect.poll(() => imagesIn(tauri, /image::?beside\.png\[beside\]/g), { timeout: 10_000 }).toBe(2);
    },
  );
});
