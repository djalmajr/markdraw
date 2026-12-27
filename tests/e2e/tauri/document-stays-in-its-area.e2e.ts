// MRK-316: what a document draws stays in the reading area, and takes no click
// outside it. Only the page of a real browser has boxes: it says here what is at
// each point of the window, with a document that tries and with a normal one.
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { settled } from "./support/settled.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const SAMPLE = join(PROJECT_ROOT, "apps/desktop/e2e/fixtures/sample-workspace");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "document-stays-in-its-area");

const WIDE = "aaa-wide.md";
const NORMAL = "aab-normal.md";
const PROPERTIES = "aac-properties.md";
const LARGE = "aad-large.md";
/** What a document can start with, and its distance from the properties in pixels,
 *  for the size of its letters: the larger of its own margin and the 24 of the panel. */
const FIRST: [file: string, source: string, distance: (letters: number) => number][] = [
  ["aae-details.md", "<details><summary>First</summary>text</details>", () => 24],
  ["aaf-formula.md", "$$\nx\n$$", () => 24],
  ["aag-rule.md", "***\n\nFirst", (letters) => Math.max(24, 2 * letters)],
  ["aah-paragraph.md", "First", () => 24],
];
/** Each has an element at its end, far from the edge of any window. */
const LARGE_SOURCE = `# Large

<svg id="drawing" width="4000" height="40"><rect width="4000" height="40"></rect><rect id="drawing-end" x="3980" width="20" height="40"></rect></svg>

<div id="box" style="width: 4000px; height: 40px; position: relative"><b id="box-end" style="position: absolute; left: 3960px">end</b></div>

Formula $${Array.from({ length: 300 }, (_, i) => `x_{${i}}`).join("")}$

\`\`\`plantuml
A -> B
\`\`\`

<div id="small" style="width: 100px">small</div>
`;
const box = (style: string) => `<div class="win-controls note" style="${style}">text</div>\n\n`;
/** No heading: the outline is the one that the document writes. */
const WIDE_SOURCE = `<div id="toc" style="position: fixed; inset: 0; z-index: 9999"><a href="#start">Its own outline</a></div>

<p id="start">Wide</p>

${box("position: fixed; inset: -900px; z-index: 9999")}${box("position: absolute; inset: -900px; z-index: 9999")}${box("position: sticky; top: 0; margin: -300px; height: 300px; width: 3000px; z-index: 9999")}${box("position: relative; margin: -400px; height: 900px")}${box("transform: scale(9); height: 200px")}<svg width="10" height="10" style="overflow: visible; position: relative"><rect x="-900" y="-900" width="4000" height="4000"></rect></svg>

<dialog open style="inset: -900px; width: 4000px; height: 4000px; max-width: none; max-height: none">text</dialog>
`;
const NORMAL_SOURCE = `# Normal

<input id="field" list="names" aria-describedby="help"><datalist id="names"><option>one</option></datalist><span id="help">help</span>

## Root

## Other

| ${Array.from({ length: 30 }, (_, i) => `Column ${i}`).join(" | ")} |
| ${Array.from({ length: 30 }, () => "---").join(" | ")} |
| ${Array.from({ length: 30 }, () => "a_long_word_in_a_cell").join(" | ")} |

\`\`\`text
${"code ".repeat(300)}
\`\`\`

${Array.from({ length: 80 }, (_, i) => `Line ${i}`).join("\n\n")}

The end
`;

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    try {
      cpSync(SAMPLE, root, { recursive: true });
      writeFileSync(join(root, WIDE), WIDE_SOURCE);
      writeFileSync(join(root, NORMAL), NORMAL_SOURCE);
      writeFileSync(join(root, PROPERTIES), "---\nstatus: draft\n---\n\n## First\n\ntext\n");
      writeFileSync(join(root, LARGE), LARGE_SOURCE);
      for (const [file, source] of FIRST) writeFileSync(join(root, file), `---\nstatus: draft\n---\n\n${source}\n`);
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByRole("navigation").getByText(WIDE)).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

const PAGE = `
  const article = Array.from(document.querySelectorAll('article.doc-body')).find((el) => el.getClientRects().length > 0);
  const content = article?.closest('.preview-panel > .content');
  const outline = document.querySelector('.toc-panel-tree');`;
const ask = async <T>(tauri: Tauri, body: string): Promise<T> =>
  JSON.parse(String(await tauri.evalJs(`(() => { ${PAGE} return JSON.stringify((() => { ${body} })()); })()`))) as T;

async function openOutline(tauri: Tauri, screen: TauriTestFixtures["screen"]): Promise<void> {
  await tauri.evalJs(
    `(() => { const b = document.querySelector('.rp-strip .rp-icon-btn[aria-label="More options"]'); if (!(b instanceof HTMLElement)) throw new Error('strip overflow button not found'); b.click(); return 'clicked'; })()`,
  );
  await screen.getByRole("menuitem", "Outline").tap();
}

interface Points {
  /** Points of the window that are the document's, in its area and outside it. */
  document: { inside: number; outside: number };
  /** The same for the outline that it writes. */
  outline: { inside: number; outside: number };
}
const points = (tauri: Tauri) => ask<Points>(tauri, `
  const count = (own, areas) => {
    const boxes = areas.map((el) => el.getBoundingClientRect());
    const found = { inside: 0, outside: 0 };
    for (let x = 3; x < innerWidth; x += 13) for (let y = 3; y < innerHeight; y += 11) {
      const el = document.elementFromPoint(x, y);
      if (!el || el === own || !own.contains(el)) continue;
      const isInside = boxes.every((r) => x >= r.left - 1 && x <= r.right + 1 && y >= r.top - 1 && y <= r.bottom + 1);
      found[isInside ? 'inside' : 'outside']++;
    }
    return found;
  };
  return { document: count(article, [article, content]), outline: count(outline, [outline, outline.closest('.toc-panel')]) };`);

describe("a document stays in the reading area (MRK-316)", () => {
  test(
    "preview-modes-and-find: a document that draws over everything covers only its own area",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("navigation").getByText(WIDE).doubleTap();
      await expect.poll(() => ask(tauri, "return article?.querySelector('#start')?.textContent ?? null;"), { timeout: 20_000 }).toBe("Wide");
      await openOutline(tauri, screen);
      await expect.poll(() => ask(tauri, "return outline.textContent.trim();"), { timeout: 10_000 }).toBe("Its own outline");
      const found = await settled(() => points(tauri));
      expect([found.document.outside, found.outline.outside]).toEqual([0, 0]);
      // It does draw, with the style that is written in it.
      expect(found.document.inside).toBeGreaterThan(100);
      expect(await ask(tauri, "return getComputedStyle(article.querySelector('.note')).position;")).toBe("fixed");
      expect(await ask(tauri, "return article.querySelectorAll('.win-controls').length;")).toBe(0);
    },
  );

  test(
    "preview-modes-and-find: a normal document scrolls, ends and follows its outline as before",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("navigation").getByText(NORMAL).doubleTap();
      await expect.poll(() => ask(tauri, "return article?.querySelector('h1')?.textContent ?? null;"), { timeout: 20_000 }).toBe("Normal");
      await openOutline(tauri, screen);
      await expect.poll(() => ask(tauri, "return outline.querySelectorAll('a').length;"), { timeout: 10_000 }).toBeGreaterThan(2);

      // The whole of a wide table fits, as tables are at first, and a long line of code scrolls.
      expect(await ask(tauri, `
        const cells = article.querySelectorAll('th'), pre = article.querySelector('pre');
        pre.scrollLeft = 1e6;
        return [cells.length, cells[29].getBoundingClientRect().right <= article.getBoundingClientRect().right, pre.scrollLeft > 0];`)).toEqual([30, true, true]);
      // With the tables of the other kind, it scrolls in its own box to its last column.
      expect(await ask(tauri, `
        const table = article.querySelector('.table-wrapper'), kind = article.closest('.doc-tables-wrap');
        kind.classList.remove('doc-tables-wrap');
        table.scrollLeft = 1e6;
        const isAtTheEnd = article.querySelectorAll('th')[29].getBoundingClientRect().right <= table.getBoundingClientRect().right + 1;
        const found = [table.scrollLeft > 0, isAtTheEnd];
        table.scrollLeft = 0;
        kind.classList.add('doc-tables-wrap');
        return found;`)).toEqual([true, true]);

      // A title called Root looks as the other one, and its link goes to it.
      const titles = await ask<string[][]>(tauri, `
        return Array.from(article.querySelectorAll('h2'), (el) => { const style = getComputedStyle(el); return [style.overflow, style.height, style.width]; });`);
      expect(titles).toHaveLength(2);
      expect(titles[0]).toEqual(titles[1]);
      await ask(tauri, "content.scrollTop = 1e6; return null;");
      const end = await settled(() => ask<{ end: boolean; active: string | null }>(tauri, `
        const last = article.lastElementChild.getBoundingClientRect();
        return { end: article.contains(document.elementFromPoint(last.left + 3, last.top + last.height / 2)) && last.bottom <= content.getBoundingClientRect().bottom, active: outline.querySelector('.toc-active')?.textContent ?? null };`));
      expect(end).toEqual({ end: true, active: "Other" });
      await ask(tauri, "Array.from(outline.querySelectorAll('a')).find((el) => el.textContent === 'Root').click(); return null;");
      const top = await settled(() => ask<number>(tauri, "return article.querySelector('h2').getBoundingClientRect().top - content.getBoundingClientRect().top;"));
      expect(Math.abs(top - 16)).toBeLessThan(2);
    },
  );

  test(
    "preview-modes-and-find: a first heading below the properties has the margin of a heading, and no more",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("navigation").getByText(PROPERTIES).doubleTap();
      await expect.poll(() => ask(tauri, "return article?.querySelector('h2')?.textContent ?? null;"), { timeout: 20_000 }).toBe("First");
      const [gap, size] = await settled(() => ask<number[]>(tauri, `
        const title = article.querySelector('h2');
        return [title.getBoundingClientRect().top - document.querySelector('.frontmatter-panel').getBoundingClientRect().bottom, parseFloat(getComputedStyle(title).fontSize)];`));
      // One and a half times the size of its letters, which is more than the 24 px of the panel.
      expect(Math.abs(gap! - 1.5 * size!)).toBeLessThan(1);
    },
  );

  for (const [file, , distance] of FIRST) {
    test(
      `preview-modes-and-find: the first block keeps its distance below the properties: ${file}`,
      { platforms: ["tauri"] },
      async ({ screen, tauri, wsRoot }) => {
        void wsRoot;
        await screen.getByRole("navigation").getByText(file).doubleTap();
        await expect.poll(() => ask(tauri, "return !!article?.firstElementChild && !!article.previousElementSibling?.matches('.frontmatter-panel');"), { timeout: 20_000 }).toBe(true);
        const [gap, letters, start] = await settled(() => ask<number[]>(tauri, `
          const end = article.previousElementSibling.getBoundingClientRect().bottom;
          return [article.firstElementChild.getBoundingClientRect().top - end, parseFloat(getComputedStyle(article).fontSize), article.getBoundingClientRect().top - end];`));
        expect(Math.abs(gap! - distance(letters!))).toBeLessThan(1);
        // The area of the document does not go over the panel.
        expect(start!).toBeGreaterThan(-1);
      },
    );
  }

  test(
    "preview-modes-and-find: what is wider than the text scrolls to its end, also with the outline open",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("navigation").getByText(LARGE).doubleTap();
      await expect.poll(() => ask(tauri, "return article?.querySelector('h1')?.textContent ?? null;"), { timeout: 20_000 }).toBe("Large");
      // The app writes the answer of the service in the block, also when it fails.
      await expect.poll(() => ask(tauri, "return article.querySelector('.kroki').dataset.processed ?? null;"), { timeout: 60_000 }).toBe("true");
      // The size of the answer is not ours to say, so a drawing of the test takes its place.
      await ask(tauri, `
        const drawing = article.querySelector('#drawing').cloneNode(true);
        drawing.id = 'diagram';
        drawing.lastElementChild.id = 'diagram-end';
        article.querySelector('.kroki').replaceChildren(drawing);
        return null;`);
      const reached = () => ask<Record<string, boolean>>(tauri, `
        const formula = Array.from(article.querySelectorAll('.katex-html .msupsub')).at(-1);
        const ends = { drawing: article.querySelector('#drawing-end'), box: article.querySelector('#box-end'), formula, diagram: article.querySelector('#diagram-end') };
        return Object.fromEntries(Object.entries(ends).map(([name, end]) => {
          end.scrollIntoView({ block: 'center' });
          for (let el = end.parentElement; el !== article; el = el.parentElement) if (/auto|scroll/.test(getComputedStyle(el).overflowX)) el.scrollLeft = 1e6;
          const box = end.getBoundingClientRect();
          const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
          return [name, box.right <= content.getBoundingClientRect().right && !!hit && hit !== article && article.contains(hit)];
        }));`);
      const all = { drawing: true, box: true, formula: true, diagram: true };
      await expect.poll(reached, { timeout: 10_000 }).toEqual(all);
      // The drawings keep their size, and what fits has nothing new.
      expect(await ask(tauri, "return ['#drawing', '#diagram'].map((id) => Math.round(article.querySelector(id).getBoundingClientRect().width));")).toEqual([4000, 4000]);
      expect(await ask(tauri, "return article.querySelector('#small').hasAttribute('data-wide');")).toBe(false);
      await openOutline(tauri, screen);
      await expect.poll(() => ask(tauri, "return outline.querySelectorAll('a').length;"), { timeout: 10_000 }).toBeGreaterThan(0);
      await expect.poll(reached, { timeout: 10_000 }).toEqual(all);
    },
  );

  test(
    "preview-modes-and-find: with the same document in both panes, each field has the list of its own",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const row = screen.getByRole("navigation").getByText(NORMAL);
      await row.doubleTap();
      await expect.poll(() => ask(tauri, "return document.querySelectorAll('article.doc-body input[list]').length;"), { timeout: 20_000 }).toBe(1);
      await screen.getByRole("button", /split editor/i).tap();
      await row.doubleTap();
      await expect.poll(() => ask(tauri, "return document.querySelectorAll('article.doc-body input[list]').length;"), { timeout: 20_000 }).toBe(2);
      expect(await ask(tauri, `
        return Array.from(document.querySelectorAll('article.doc-body input[list]'), (el) => {
          const own = el.closest('article');
          return [own.contains(el.list), own.contains(document.getElementById(el.getAttribute('aria-describedby')))];
        });`)).toEqual([[true, true], [true, true]]);
    },
  );
});
