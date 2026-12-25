// The words that a page of the app puts on paper, read from a printed file.
//
// The app prints through a dialog of the system, which no test can answer. The
// page as the app prints it (its document and its style sheets) is printed to a
// file by the Chromium that the web tests already use, with no window and no
// dialog. That engine is also the one that lost the end of the text (MRK-291).
import { createRequire } from "node:module";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../../..");
/** Loads a package as the workspace that declares it does. */
const requireFrom = (path: string) => createRequire(realpathSync(join(PROJECT_ROOT, path)));

interface Chromium {
  launch(): Promise<{
    newPage(): Promise<{
      setContent(html: string): Promise<void>;
      pdf(options: { format: "A4"; preferCSSPageSize: boolean }): Promise<Uint8Array>;
    }>;
    close(): Promise<void>;
  }>;
}
interface PdfJs {
  getDocument(options: { data: Uint8Array }): {
    promise: Promise<{
      numPages: number;
      getPage(page: number): Promise<{ getTextContent(): Promise<{ items: { str?: string }[] }> }>;
    }>;
  };
}

/** The words of each page of the paper, in order. `html` is the `outerHTML` of
 *  the root of the app's page. */
export async function printedPages(html: string): Promise<string[][]> {
  const { chromium } = requireFrom("node_modules/@e2e-dev/web/package.json")("playwright-core") as { chromium: Chromium };
  const pdfjs = (await import(
    pathToFileURL(requireFrom("packages/ui/package.json").resolve("pdfjs-dist/legacy/build/pdf.mjs")).href
  )) as PdfJs;
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    // The scripts of the app have done their part, and `outerHTML` has no doctype.
    await page.setContent(`<!DOCTYPE html>${html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")}`);
    const data = new Uint8Array(await page.pdf({ format: "A4", preferCSSPageSize: true }));
    const file = await pdfjs.getDocument({ data }).promise;
    const pages: string[][] = [];
    for (let i = 1; i <= file.numPages; i++) {
      const { items } = await (await file.getPage(i)).getTextContent();
      pages.push(items.map((item) => item.str ?? "").join(" ").split(/\s+/).filter(Boolean));
    }
    return pages;
  } finally {
    await browser.close();
  }
}
