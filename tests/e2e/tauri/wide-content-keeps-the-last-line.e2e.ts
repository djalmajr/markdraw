// MRK-380: a wide box in the preview scrolls in its own box without moving the
// text that the person reads. Only the real app has WebKit's missing scroll
// anchor and the actual split pane: measure the last line at the end of the
// document before and after a key typed in the editor.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { settled } from "./support/settled.ts";
import { expandRow, openFolder, typeInEditor } from "./support/tree.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "wide-content-keeps-the-last-line");
const FOLDER = "notes";
const FILE = "wide.md";

/** A box that wraps to a second line when the preview gives it a scroll box,
 *  so the old measure changed the height above the last line in the same tick. */
const DOCUMENT = `# Wide content

<div id="wide-box" style="width: 1500px">one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty</div>

<div dir="rtl"><div id="rtl-box" style="width: 1500px">from right to left</div></div>

${Array.from({ length: 60 }, (_, i) => `Line ${i} of ordinary text.`).join("\n\n")}

<p id="last-line">THE LAST LINE</p>

The end`;

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    try {
      mkdirSync(join(root, FOLDER), { recursive: true });
      writeFileSync(join(root, FOLDER, FILE), DOCUMENT);
      await app.clearState();
      await openFolder(tauri, root);
      await expect(screen.getByRole("navigation").getByText(FOLDER, { exact: true })).toBeVisible();
      await expandRow(tauri, FOLDER);
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

/** Where the last line is on the screen, or how the preview went to the end. */
const inPreview = async (tauri: TauriFixtures["tauri"], read: string): Promise<number> =>
  Number(await tauri.evalJs(`(() => {
    const article = [...document.querySelectorAll('article.doc-body')].find((el) => el.getClientRects().length > 0);
    const line = article?.querySelector('#last-line');
    const pane = article?.closest('.content');
    if (!article || !line || !pane) throw new Error('preview article, last line or pane not found');
    return ${read};
  })()`));
const lastLineTop = (tauri: TauriFixtures["tauri"]) => inPreview(tauri, "line.getBoundingClientRect().top");

describe("wide content", () => {
  test("typing leaves the text where it was, at the end of the document and in the middle", async ({ screen, tauri, wsRoot }) => {
    void wsRoot;
    await screen.getByRole("navigation").getByText(FILE, { exact: true }).tap();
    await expect(screen.getByRole("tab", "Edit & Preview")).toBeEnabled();
    await screen.getByRole("tab", "Edit & Preview").tap();
    await expect.poll(async () => Number(await tauri.evalJs("document.querySelectorAll('#last-line').length")), { timeout: 10_000 }).toBe(1);
    // The person writes at the end: with "Sync scroll", the preview follows the editor there.
    await tauri.evalJs("document.querySelector('.cm-content').focus()");
    await tauri.press("Control+End");
    // Only here: to read the place later does not scroll, or the test would put back what it looks for.
    await settled(() => inPreview(tauri, "(pane.scrollTop = pane.scrollHeight)"));
    const before = await settled(() => lastLineTop(tauri));
    expect(await inPreview(tauri, "pane.scrollTop")).toBeGreaterThan(300);

    // Each new text of the preview takes the marks of the wide boxes away and gives them again.
    await typeInEditor(tauri, "x");
    await expect.poll(async () => Boolean(await tauri.evalJs("[...document.querySelectorAll('article.doc-body')].some((el) => el.textContent.includes('The endx'))")), { timeout: 10_000 }).toBe(true);
    // The one from right to left passes the other edge, and starts at its right end.
    expect(await inPreview(tauri, "article.querySelectorAll('#wide-box[data-wide], #rtl-box[data-wide]').length")).toBe(2);
    expect(await inPreview(tauri, "article.querySelector('#rtl-box').scrollLeft")).toBe(0);
    expect(Math.abs(await settled(() => lastLineTop(tauri)) - before)).toBeLessThanOrEqual(2);

    // The same in the middle, where the text without the marks does not move the pane.
    // Without "Sync scroll": the preview would follow the editor to the end.
    await screen.getByRole("button", "Sync scroll").tap();
    await expect.poll(() => tauri.evalJs("localStorage.getItem('markdraw-editor-sync-scroll')")).toBe("false");
    await tauri.evalJs("document.querySelector('.cm-content').focus()");
    await tauri.press("Control+End");
    await expect.poll(() => tauri.evalJs("document.querySelector('.cm-content').textContent.includes('The endx')"), { timeout: 10_000 }).toBe(true);
    await settled(() => inPreview(tauri, "(pane.scrollTop = 300)"));
    const middle = "[...article.querySelectorAll('p')].find((el) => el.textContent === 'Line 20 of ordinary text.').getBoundingClientRect().top";
    const inMiddle = await settled(() => inPreview(tauri, middle));
    await typeInEditor(tauri, "y");
    await expect.poll(async () => Boolean(await tauri.evalJs("[...document.querySelectorAll('article.doc-body')].some((el) => el.textContent.includes('The endxy'))")), { timeout: 10_000 }).toBe(true);
    expect(await inPreview(tauri, "article.querySelectorAll('#wide-box[data-wide]').length")).toBe(1);
    expect(Math.abs(await settled(() => inPreview(tauri, middle)) - inMiddle)).toBeLessThanOrEqual(2);
  });
});
