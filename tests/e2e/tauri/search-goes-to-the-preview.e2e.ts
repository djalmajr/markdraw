// MRK-419: a result of "Search in files…" chosen while the pane shows Preview
// opens the bar of that pane's preview with the term, and the occurrence chosen
// is the current mark — of a Markdown page, of an AsciiDoc page, and of a line
// the page does not show (no bar error, the counter says what it finds). Only
// the real app has the layout that proves the page SCROLLED to the mark. Unit
// proof of the whole flow: packages/ui/src/components/find-in-files-preview.vtest.tsx.
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { openFolder } from "./support/tree.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..");

/** Filler that makes the page long enough that a jump to its end is a scroll. */
const FILLER = Array.from(
  { length: 12 },
  (_, i) => `Filler paragraph ${i + 1} keeps the page long so the scroll has to travel.`,
).flatMap((line) => [line, ""]);

const NOTES_LINES = [
  "---", "title: Vault notes", "---", "",
  "# Vault notes", "",
  "needle in the intro paragraph", "",
  ...FILLER,
  "needle in the chosen line", "",
  "closing words after the chosen line", "",
  "```ts", "const first = needle(1);", "const second = needle(2);", "const third = needle(3);", "```",
];
const CODE_LINE = NOTES_LINES.indexOf("const second = needle(2);");
const CHOSEN_LINE = NOTES_LINES.indexOf("needle in the chosen line");

const GUIDE_LINES = [
  "= Sample guide", "",
  "intro paragraph of the guide", "",
  ...FILLER,
  "needle in the adoc chosen line", "",
  "last words of the guide",
];
const ADOC_CHOSEN_LINE = GUIDE_LINES.indexOf("needle in the adoc chosen line");

/** The occurrence chosen is of a comment: the rendered page shows none of it. */
const HIDDEN = [
  "first visible words without the term", "",
  ...FILLER,
  "<!-- needle inside a hidden comment -->", "",
  "last visible words here",
].join("\n");
const HIDDEN_LINE = 2 + FILLER.length;

const test = base.extend<{ vault: string }>({
  vault: async ({ app, screen, tauri }, use) => {
    const parent = join(PROJECT_ROOT, ".tmp", "e2e", `search-preview-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
    try {
      mkdirSync(join(parent, "vault"), { recursive: true });
      writeFileSync(join(parent, "vault", "notes.md"), NOTES_LINES.join("\n"));
      writeFileSync(join(parent, "vault", "guide.adoc"), GUIDE_LINES.join("\n"));
      writeFileSync(join(parent, "vault", "hidden.md"), HIDDEN);
      const vault = join(realpathSync(parent), "vault");
      await app.clearState();
      await openFolder(tauri, vault);
      await screen.getByRole("navigation").getByText("notes.md", { exact: true }).tap();
      await expect(screen.getByRole("heading", "Vault notes")).toBeVisible();
      await use(vault);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  },
});

describe("search-goes-to-the-preview: a result of Search in files marks the preview", () => {
  test(
    "search-goes-to-the-preview: the chosen line becomes the current mark of the bar",
    { platforms: ["tauri"] },
    async ({ screen, tauri, vault }) => {
      void vault; // Opens the folder.
      /** What the bar of the preview says now: the term, the counter, the block
       *  holding the current mark, and whether that mark is inside the viewport. */
      const barState = async () =>
        JSON.parse(String(await tauri.evalJs(`(() => JSON.stringify((() => {
          const bar = document.querySelector('.search-overlay-preview');
          if (!bar) return { open: false };
          const active = document.querySelector('.doc-body mark.search-active');
          const block = active && active.closest('p, li, h1, h2, h3, h4, td, pre, blockquote');
          const rect = active && active.getBoundingClientRect();
          return {
            open: true,
            term: (bar.querySelector('input') || {}).value || null,
            count: (bar.querySelector('.search-count') || {}).textContent || null,
            block: block ? block.textContent : null,
            visible: rect ? rect.top >= 0 && rect.bottom <= window.innerHeight : false,
          };
        })()))()`))) as
        | { open: false }
        | { open: true; term: string | null; count: string | null; block: string | null; visible: boolean };

      /** The press on the row of one source line of one file, as the person clicks.
       *  Until the new search answers, the list is the one of the search before. */
      const clickRow = (path: string, line: number) =>
        expect.poll(() => tauri.evalJs(`(() => {
          const group = [...document.querySelectorAll('.find-in-files-group')]
            .find((g) => g.querySelector('.find-in-files-file').textContent === ${JSON.stringify(path)});
          const row = group && [...group.querySelectorAll('.find-in-files-line')]
            .find((r) => r.querySelector('.find-in-files-line-number').textContent === String(${line} + 1));
          if (!row) return 'no row';
          row.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
          return 'clicked';
        })()`), { timeout: 15_000 }).toBe("clicked");

      const openSearch = async (term: string) => {
        await screen.getByRole("navigation").press("Control+Shift+f");
        await expect(screen.getByRole("dialog", "Search in files…")).toBeVisible();
        await screen.getByPlaceholder("Search in files…").fill(term);
      };

      // Markdown: the chosen line (late in the document) becomes the current
      // mark, and the page scrolled to it.
      await openSearch("chosen line");
      await clickRow("notes.md", CHOSEN_LINE);
      await expect(screen.getByRole("dialog", "Search in files…")).toBeHidden();
      await expect.poll(barState, { timeout: 15_000 }).toEqual({
        open: true, term: "chosen line", count: "1/2",
        block: "needle in the chosen line", visible: true,
      });

      // A line in the middle of a block of code: the one of that line. The words
      // are the intro, the line above, and three in the code.
      await openSearch("needle");
      await clickRow("notes.md", CODE_LINE);
      await expect.poll(barState, { timeout: 15_000 }).toMatchObject({ open: true, term: "needle", count: "4/5", visible: true });

      // AsciiDoc: the same jump on a page the AsciiDoc converter built.
      await screen.getByRole("navigation").getByText("guide.adoc", { exact: true }).tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();
      await openSearch("adoc chosen");
      await clickRow("guide.adoc", ADOC_CHOSEN_LINE);
      await expect.poll(barState, { timeout: 15_000 }).toMatchObject({
        open: true, term: "adoc chosen", count: "1/1",
        block: "needle in the adoc chosen line",
      });

      // A line the page does not show (an HTML comment): the bar opens with the
      // term and says 0/0 — no error, the page stayed where it was.
      await screen.getByRole("navigation").getByText("hidden.md", { exact: true }).tap();
      await openSearch("hidden comment");
      await clickRow("hidden.md", HIDDEN_LINE);
      await expect.poll(barState, { timeout: 15_000 }).toMatchObject({
        open: true, term: "hidden comment", count: "0/0", block: null,
      });

      // In Edit the choice stays what it was: the editor goes to the line and
      // no bar of the preview opens.
      await screen.getByRole("tab", "Edit").tap();
      await openSearch("chosen line");
      await clickRow("notes.md", CHOSEN_LINE);
      await expect.poll(async () => (await barState()).open, { timeout: 15_000 }).toBe(false);
    },
  );
});
