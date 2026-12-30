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

const button = (screen: TestFixtures["screen"]) =>
  screen.getByRole("button", /^add to chat/i);

/** Selects a paragraph near the top of the editor, as a drag leaves it. */
const selectFirstParagraph = (tauri: TauriFixtures["tauri"]) =>
  tauri.evalJs(`(() => {
    const line = document.querySelector('[data-pane-index="0"] .cm-line');
    line.closest('.cm-content').focus();
    getSelection().selectAllChildren(line);
    line.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, detail: 1 }));
    return getSelection().toString();
  })()`).then((text) => String(text));

const geometry = (tauri: TauriFixtures["tauri"]) =>
  tauri.evalJs(`(() => {
    const popover = document.querySelector('.selection-popover');
    const line = document.querySelector('[data-pane-index="0"] .cm-line');
    const area = document.querySelector('[data-pane-index="0"] .editor-container');
    return JSON.stringify({
      top: popover ? popover.getBoundingClientRect().top : null,
      lineBottom: line ? line.getBoundingClientRect().bottom : null,
      areaBottom: area ? area.getBoundingClientRect().bottom : null,
      focusable: document.querySelectorAll('.selection-popover button').length,
    });
  })()`).then((raw) => JSON.parse(String(raw)) as {
    top: number | null; lineBottom: number | null; areaBottom: number | null; focusable: number;
  });

const scrollEditor = (tauri: TauriFixtures["tauri"], top: number) =>
  tauri.evalJs(`(() => {
    const area = document.querySelector('[data-pane-index="0"] .editor-container');
    area.scrollTop = ${top};
    area.dispatchEvent(new Event('scroll'));
    return area.scrollTop;
  })()`);

describe("selection-follows-text: the button of a selection follows the text (MRK-345)", () => {
  test("the button follows the scroll and leaves the screen with the end of its text", async ({ screen, tauri, wsRoot }) => {
    void wsRoot;
    await screen.getByRole("navigation").getByText("long.md").doubleTap();
    await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
    await screen.getByRole("tab", "Edit").tap();
    await expect.poll(() => tauri.evalJs(`document.querySelectorAll('[data-pane-index="0"] .cm-line').length > 1`)).toBe(true);

    const selected = await selectFirstParagraph(tauri);
    await expect(button(screen)).toBeVisible();
    const before = await geometry(tauri);
    expect(before.top).toBeCloseTo((before.lineBottom ?? 0) + 6, 0);

    // [S1] A scroll moves the text and the button together, at most one frame later.
    await scrollEditor(tauri, 120);
    await expect.poll(async () => {
      const g = await geometry(tauri);
      return g.top !== null && g.lineBottom !== null && Math.abs(g.top - (g.lineBottom + 6)) < 2;
    }, { timeout: 10_000 }).toBe(true);

    // [S2] Past the bottom of the pane, the button is gone and not in the Tab order.
    await scrollEditor(tauri, 2000);
    await expect(button(screen)).toHaveCount(0);
    expect((await geometry(tauri)).focusable).toBe(0);
    expect(await tauri.evalJs(`getSelection().toString()`)).toBe(selected);

    // Back to the text: the button returns with the same text.
    await scrollEditor(tauri, 0);
    await expect(button(screen)).toBeVisible();
    await button(screen).tap();
    await expect(screen.getByPlaceholder(/ask about|ask anything/i)).toHaveValue(new RegExp(selected.slice(0, 12)));
  });
});
