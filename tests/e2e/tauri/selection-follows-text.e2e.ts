// MRK-345 (S1, S2): "Add to chat" stays at the end of the selected text when
// the pane scrolls or changes size, leaves the screen with that end, and comes
// back with the same selected text. Only the real app has layout, so this file
// is the proof of what jsdom cannot show; it is run serially by the orchestrator.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { expandRow, openFolder, treeRows } from "./support/tree.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..");

/** The fixture a person opens: a folder with a document long enough to scroll. */
const PARAGRAPHS = Array.from({ length: 40 }, (_, i) =>
  `Paragraph ${i + 1} with a needle of the day and enough words to fill a line of the pane.`).join("\n\n");

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, tauri }, use) => {
    const root = join(PROJECT_ROOT, ".tmp", "select-count", `ws-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
    mkdirSync(join(root, "docs"), { recursive: true });
    writeFileSync(join(root, "docs", "long.md"), PARAGRAPHS);
    try {
      await app.clearState();
      await openFolder(tauri, root);
      await expect.poll(() => treeRows(tauri), { timeout: 10_000 }).toEqual(["docs"]);
      await expandRow(tauri, "docs");
      await expect.poll(() => treeRows(tauri), { timeout: 10_000 }).toEqual(["docs", "docs/long.md"]);
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

/** The text to select, far enough from the top to move with the page and stay on it. */
const TEXT = "Paragraph 8 ";
/** Where a place of the document shows its lines, and what scrolls them. */
const PLACES = {
  editor: { line: ".cm-line", scroller: ".cm-scroller" },
  preview: { line: ".doc-body p", scroller: ".content" },
} as const;
type Place = keyof typeof PLACES;

const inPane = (tauri: TauriFixtures["tauri"], place: Place, code: string) =>
  tauri.evalJs(`(() => {
    const pane = document.querySelector('[data-pane-index="0"]');
    const line = [...pane.querySelectorAll('${PLACES[place].line}')].find((el) => el.textContent.startsWith(${JSON.stringify(TEXT)}));
    let scroller = pane.querySelector('${PLACES[place].scroller}');
    while (scroller && scroller.scrollHeight <= scroller.clientHeight + 1) scroller = scroller.parentElement;
    ${code}
  })()`);

/** Selects the whole line, as the end of a drag leaves it. */
const select = (tauri: TauriFixtures["tauri"], place: Place) => inPane(tauri, place, `
  // The press of the mouse takes the focus from the row of the tree.
  document.activeElement?.blur();
  line.closest('.cm-content')?.focus();
  getSelection().selectAllChildren(line);
  line.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, detail: 1 }));
  return getSelection().toString();`);

const scrollTo = (tauri: TauriFixtures["tauri"], place: Place, top: number) =>
  inPane(tauri, place, `scroller.scrollTop = ${top}; return scroller.scrollTop;`);

/** How far the button is from its place, 6 px under the end of the line. */
const distance = async (tauri: TauriFixtures["tauri"], place: Place) =>
  Number(await inPane(tauri, place, `
    const popover = document.querySelector('.selection-popover');
    if (!popover || !line) return 9999;
    const range = document.createRange();
    range.selectNodeContents(line);
    const last = [...range.getClientRects()].at(-1);
    return Math.abs(popover.getBoundingClientRect().top - last.bottom - 6);`));

describe("selection-follows-text: the button of a selection follows the text (MRK-345)", () => {
  for (const place of ["editor", "preview"] as const) {
    test(`ai-attachments-and-context: in the ${place}, the button follows the text, goes with its end and comes back`, async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const button = screen.getByRole("button", /^add to chat/i);
      await screen.getByRole("navigation").getByText("long.md").doubleTap();
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
      if (place === "editor") await screen.getByRole("tab", "Edit").tap();
      await expect.poll(() => inPane(tauri, place, "return Boolean(line && scroller);")).toBe(true);

      const selected = String(await select(tauri, place));
      expect(selected).toContain(TEXT.trim());
      await expect(button).toBeVisible();
      // The line of text can be a little taller than its letters.
      await expect.poll(() => distance(tauri, place)).toBeLessThan(8);

      expect(await scrollTo(tauri, place, 60)).toBe(60);
      await expect.poll(() => distance(tauri, place)).toBeLessThan(8);

      // The side bar goes, and the lines of text get another width. Not with the
      // mouse: a click out of the preview takes its selection, as in any page.
      await tauri.evalJs(`document.querySelector('button[aria-label="Toggle sidebar"]').click()`);
      await expect.poll(() => tauri.evalJs(`document.querySelector('nav.file-tree')?.getBoundingClientRect().width || 0`)).toBe(0);
      await expect(button).toBeVisible();
      await expect.poll(() => distance(tauri, place)).toBeLessThan(8);

      // Far from the text: no button, also for Tab, and the selection stays.
      await scrollTo(tauri, place, 900);
      await expect(button).toHaveCount(0);
      await scrollTo(tauri, place, 0);
      await expect(button).toBeVisible();
      await expect.poll(() => distance(tauri, place)).toBeLessThan(8);

      await button.tap();
      await expect(screen.getByPlaceholder(/ask about|ask anything/i)).toHaveValue(place === "editor" ? /@long\.md:15-15/ : /@long\.md:sel/);
    });
  }
});
