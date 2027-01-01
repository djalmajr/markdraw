// MRK-373, MRK-330 — a tab goes to the other pane in the real page: a draft moves
// for real, with its text, its mode and its drawing, and the same file pinned in
// both panes ends as one tab. The rule for each pair of versions, the undo history
// and the pending questions of the disk are in
// packages/ui/src/composables/desktop-tab-actions.vtest.ts, with no real clock.
import { cpSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { drawRectangle, withFrameIn } from "./support/drawing.ts";

type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TestFixtures & TauriFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..");
const SAMPLE = join(PROJECT_ROOT, "apps/desktop", "e2e", "fixtures", "sample-workspace");

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    const root = join(
      PROJECT_ROOT,
      ".tmp",
      "e2e",
      `move-tabs-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

/** The tab names of a pane, in its strip, at this moment. */
async function namesOf(tauri: Tauri, paneIndex: number): Promise<string[]> {
  const js = `JSON.stringify(Array.prototype.slice.call(
    document.querySelector('[data-pane-index="${paneIndex}"]').querySelectorAll('.tab-bar-item')
  ).map(function (el) { const name = el.querySelector('.tab-bar-item-name'); return name ? (name.textContent || '').trim() : ''; }))`;
  return JSON.parse(String(await tauri.evalJs(js))) as string[];
}

/** The name of every tab of every pane: a draft is never in both. */
const allNames = (tauri: Tauri) =>
  Promise.all([namesOf(tauri, 0), namesOf(tauri, 1)]).then((lists) => lists.flat());

async function openTabContextMenu(tauri: Tauri, namePrefix: string, paneIndex: number): Promise<void> {
  await tauri.evalJs(
    `const root = document.querySelector('[data-pane-index="${paneIndex}"]'); const items = Array.prototype.slice.call(root.querySelectorAll('.tab-bar-item')); const el = items.find(function (it) { const n = it.querySelector('.tab-bar-item-name'); return n && (n.textContent || '').trim().indexOf(${JSON.stringify(namePrefix)}) === 0; }); if (!el) throw new Error('tab ${namePrefix} not found'); el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); 'menu'`,
  );
}

/** The text the person sees in a pane's editor. */
const editorText = (tauri: Tauri, pane: number) =>
  tauri.evalJs(`(() => document.querySelector('[data-pane-index="${pane}"] .cm-content')?.textContent ?? null)()`);

/** What a pane's editor holds: typing, as the person makes it. */
const typeDraft = (tauri: Tauri, pane: number, text: string) =>
  tauri.evalJs(
    `(() => { const editor = document.querySelector('[data-pane-index="${pane}"] .cm-content'); if (!editor) return 'no editor'; editor.focus(); return String(document.execCommand('insertText', false, ${JSON.stringify(text)})); })()`,
  );

/** The mode of the pane in use, in the bar of the window: "Edit", "Edit & Preview" or "Preview". */
const selectedMode = (tauri: Tauri) =>
  tauri.evalJs(`(() => document.querySelector('.toolbar-center [role="tab"][aria-selected="true"]')?.textContent ?? null)()`);

/** The drawings in the folder, on the disk. */
const drawingsOf = (root: string) =>
  readdirSync(root, { recursive: true }).map(String).filter((each) => each.endsWith(".excalidraw"));

/** The shapes the drawing canvas of a pane shows, on its frame. */
const shapesOf = (tauri: Tauri, pane: number) =>
  tauri.evalJs(
    `(async () => { const host = document.querySelector('[data-pane-index="${pane}"] z-frame'); return host?.getScene ? (await host.getScene()).elements.filter((shape) => !shape.isDeleted).length : -1; })()`,
  );

async function newDraft(screen: TestFixtures["screen"], kind: "Markdown" | "Excalidraw"): Promise<void> {
  await screen.getByRole("navigation").press("Control+Shift+p");
  const palette = screen.getByPlaceholder("Type a command…");
  await expect(palette).toBeVisible();
  await palette.fill(`New Scratch: ${kind}`);
  await screen.getByRole("option", { name: new RegExp(`New Scratch: ${kind}`) }).tap();
  await expect(palette).toBeHidden();
}

const draftName = (tauri: Tauri, pane: number, ext: string) =>
  expect
    .poll(async () => (await namesOf(tauri, pane)).find((name) => name.endsWith(ext)) ?? null, { timeout: 10_000 })
    .toMatch(/^Untitled-\d+\./);

const MOVE = { name: /move to other pane/i };

describe("a tab goes to the other pane (MRK-373, MRK-330)", () => {
  test(
    "a draft of text by the menu: it moves with its text and its mode, and stays one tab",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("button", /split editor/i).tap();
      await newDraft(screen, "Markdown");
      // The draft lands in the active pane: the second one.
      await draftName(tauri, 1, ".md");
      const name = (await namesOf(tauri, 1)).find((each) => each.endsWith(".md"))!;
      expect(await typeDraft(tauri, 1, "mrk373 draft")).toBe("true");
      await expect.poll(() => editorText(tauri, 1), { timeout: 10_000 }).toBe("mrk373 draft");

      await openTabContextMenu(tauri, name, 1);
      await screen.getByRole("menuitem", MOVE).tap();

      await expect.poll(() => namesOf(tauri, 0), { timeout: 10_000 }).toEqual([name]);
      expect(await namesOf(tauri, 1)).toEqual([]);
      // One tab only, with the text and the mode it had.
      expect((await allNames(tauri)).filter((each) => /^Untitled-\d+\.md$/.test(each))).toHaveLength(1);
      await expect.poll(() => editorText(tauri, 0), { timeout: 10_000 }).toBe("mrk373 draft");
      await expect.poll(() => selectedMode(tauri), { timeout: 10_000 }).toBe("Edit");
    },
  );

  test(
    "a draft of a drawing by the menu: the shape is there, one tab, and nothing was written",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      const before = drawingsOf(wsRoot);
      await screen.getByRole("button", /split editor/i).tap();
      await newDraft(screen, "Excalidraw");
      await draftName(tauri, 1, ".excalidraw");
      const name = (await namesOf(tauri, 1)).find((each) => each.endsWith(".excalidraw"))!;
      await expect
        .poll(() => tauri.evalJs(`(() => { ${withFrameIn(`document.querySelector('[data-pane-index="1"]')`)} return !!frame?.contentDocument.querySelector('canvas.interactive'); })()`), { timeout: 30_000 })
        .toBe(true);
      await drawRectangle(tauri);
      await expect.poll(() => shapesOf(tauri, 1), { timeout: 30_000 }).toBe(1);

      await openTabContextMenu(tauri, name, 1);
      await screen.getByRole("menuitem", MOVE).tap();

      await expect.poll(() => namesOf(tauri, 0), { timeout: 10_000 }).toEqual([name]);
      expect(await namesOf(tauri, 1)).toEqual([]);
      expect((await allNames(tauri)).filter((each) => /^Untitled-\d+\.excalidraw$/.test(each))).toHaveLength(1);
      // The stroke made before the move is on the moved canvas.
      await expect.poll(() => shapesOf(tauri, 0), { timeout: 30_000 }).toBe(1);
      // Still a draft: the move wrote no file, so nothing could be written twice.
      expect(drawingsOf(wsRoot)).toEqual(before);
    },
  );

  test(
    "the same file pinned in both panes: the move ends with one tab in the other pane",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const tree = screen.getByRole("navigation");
      await tree.getByText("notes.md").doubleTap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();
      await screen.getByRole("button", /split editor/i).tap();
      await tree.getByText("notes.md").doubleTap();
      await expect.poll(() => namesOf(tauri, 0), { timeout: 10_000 }).toEqual(["notes.md"]);
      await expect.poll(() => namesOf(tauri, 1), { timeout: 10_000 }).toEqual(["notes.md"]);

      await openTabContextMenu(tauri, "notes.md", 0);
      await screen.getByRole("menuitem", MOVE).tap();

      await expect.poll(() => namesOf(tauri, 1), { timeout: 10_000 }).toEqual(["notes.md"]);
      await expect.poll(() => namesOf(tauri, 0), { timeout: 10_000 }).toEqual([]);
      // The tab that stays is the one on the screen of that pane: its page shows.
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();
    },
  );
});
