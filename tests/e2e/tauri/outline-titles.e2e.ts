// MRK-266: the Outline lists the titles a reader sees, in Markdown and
// AsciiDoc, and never shows the empty phrase beside a list of titles.
// Cheaper proof of the same obligations: packages/core/src/outline-toc.test.ts
// and packages/ui/src/components/outline.vtest.tsx.
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { expandRow, openFolder } from "./support/tree.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;
const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..");

const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
  "base64",
);

const test = base.extend<{ vault: string }>({
  vault: async ({ app, screen, tauri }, use) => {
    const parent = join(PROJECT_ROOT, ".tmp", "e2e", `outline-titles-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
    const write = (path: string, text: string | Buffer) => {
      mkdirSync(join(parent, path, ".."), { recursive: true });
      writeFileSync(join(parent, path), text);
    };
    try {
      write("vault/docs/mark.md", "## Subject ([#12](https://example.com/12)) (8 min)\n\n## Bold **word** *end*\n");
      write("vault/docs/guide.adoc", `= Main Title\n\nAuthor\n\n== First\n\n${"text\n\n".repeat(80)}=== Second\n\nmore\n`);
      write("vault/docs/page.html", `<h1 id="top">The <em>page</em></h1><h2>No way to it</h2><p style="height: 3000px">text</p><h2 id="end">The end</h2>`);
      write("vault/docs/plain.md", "Just text, no headings.\n");
      write("vault/assets/photo.png", PNG_1PX);
      const vault = join(realpathSync(parent), "vault");
      await app.clearState();
      await openFolder(tauri, vault);
      await expandRow(tauri, "docs");
      await expandRow(tauri, "assets");
      await expect.poll(() => tauri.evalJs(`document.querySelector('.rp-strip .rp-icon-btn[aria-label="More options"]') !== null`), { timeout: 10_000 }).toBe(true);
      await tauri.evalJs(`document.querySelector('.rp-strip .rp-icon-btn[aria-label="More options"]').click()`);
      await screen.getByRole("menuitem", /outline/i).tap();
      await use(vault);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  },
});

const outlineState = async (tauri: TauriFixtures["tauri"]): Promise<{ entries: string[]; phrase: string | null }> =>
  JSON.parse(
    String(
      await tauri.evalJs(
        `JSON.stringify((() => {
          const pane = document.querySelector('[data-pane="toc"]');
          const entries = Array.prototype.slice.call(pane.querySelectorAll('.toc-panel-tree #toc li > :is(a, [aria-disabled])'))
            .map(function (a) { return (a.textContent || '').trim(); });
          const empty = pane.querySelector('.toc-panel-empty');
          return { entries: entries, phrase: empty ? (empty.textContent || '').trim() : null };
        })())`,
      ),
    ),
  ) as { entries: string[]; phrase: string | null };

const expectOutline = async (tauri: TauriFixtures["tauri"], entries: string[]) => {
  await expect
    .poll(async () => outlineState(tauri), { timeout: 10_000, intervals: [100, 200, 300] })
    .toEqual({ entries, phrase: null });
};

describe("outline-titles: O2, O3 and O4 in the real app", () => {
  test(
    "outline-titles: resolved Markdown words, AsciiDoc main title, and no phrase beside a list",
    { platforms: ["tauri"] },
    async ({ screen, tauri, vault }) => {
      void vault;
      const nav = screen.getByRole("navigation");
      await nav.getByText("mark.md", { exact: true }).tap();
      await expectOutline(tauri, ["Subject (#12) (8 min)", "Bold word end"]);
      await expect
        .poll(
          async () => String(await tauri.evalJs(`(() => { const a = document.querySelector('[data-pane="toc"] .toc-panel-tree #toc a[href="#subject-12-8-min"]'); return a ? a.textContent : ''; })()`)),
          { timeout: 10_000 },
        )
        .toBe("Subject (#12) (8 min)");

      await nav.getByText("guide.adoc", { exact: true }).tap();
      await expectOutline(tauri, ["Main Title", "First", "Second"]);
      await expect
        .poll(
          async () => String(await tauri.evalJs(`(() => { const a = document.querySelector('[data-pane="toc"] .toc-panel-tree #toc a[href="#_document_top"]'); return a ? a.textContent : ''; })()`)),
          { timeout: 10_000 },
        )
        .toBe("Main Title");
      const entry = (href: string) => `document.querySelector('[data-pane="toc"] .toc-panel-tree #toc a[href="${href}"]')`;
      const scrollTop = async () => Number(await tauri.evalJs("[...document.querySelectorAll('article.doc-body')].find((el) => el.getClientRects().length > 0).closest('.content').scrollTop"));
      await tauri.evalJs(`${entry("#second")}.click()`);
      await expect.poll(scrollTop, { timeout: 10_000 }).toBeGreaterThan(300);
      await tauri.evalJs(`${entry("#_document_top")}.click()`);
      await expect.poll(scrollTop, { timeout: 10_000 }).toBeLessThan(60);

      await nav.getByText("page.html", { exact: true }).tap();
      await expectOutline(tauri, ["The page", "No way to it", "The end"]);

      for (const name of ["photo.png", "mark.md", "page.html", "guide.adoc", "plain.md", "mark.md"]) {
        await nav.getByText(name, { exact: true }).tap();
        await expect
          .poll(async () => {
            const state = await outlineState(tauri);
            return state.entries.length > 0 && state.phrase !== null;
          }, { timeout: 10_000, intervals: [100, 200, 300] })
          .toBe(false);
      }
      await expectOutline(tauri, ["Subject (#12) (8 min)", "Bold word end"]);
    },
  );
});
