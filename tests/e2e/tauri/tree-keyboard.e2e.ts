// The commands of the file tree by the keyboard (MRK-174, MRK-184), on journey
// create-rename-delete-in-tree: the place of Ctrl+N and Ctrl+Shift+N, Delete on
// a row, and the focus after a name field. After a field closes the keys are
// KeyboardEvents sent to the element with the focus: a key of the engine takes
// the focus to its locator first, and would hide a focus that was lost.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { settled } from "./support/settled.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const TMP_BASE = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..", ".tmp", "e2e", "tree-keyboard");
const FILES = ["alpha.md", "docs/page.md", "gamma.md", "media/clip.md"];

const test = base.extend<{ folder: string }>({
  // `alpha.md` is the open document.
  folder: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    try {
      for (const path of FILES) {
        mkdirSync(join(root, path, ".."), { recursive: true });
        writeFileSync(join(root, path), `# Text of ${path}\n`);
      }
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await screen.getByRole("navigation").getByText("alpha.md", { exact: true }).tap();
      await expect(screen.getByRole("heading", "Text of alpha.md")).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

/** The current row, whether the tree has the focus, and the open name fields. */
const tree = async (tauri: Tauri) =>
  JSON.parse(String(await tauri.evalJs(
    `(() => { const nav = document.querySelector('nav.file-tree'); return JSON.stringify({ current: nav.querySelector('.tree-item.focused, .workspace-root-header.focused')?.dataset.path ?? null, focus: document.activeElement === nav || !!document.activeElement?.matches('nav.file-tree .tree-item'), fields: nav.querySelectorAll('.tree-create-input, .tree-name-editing').length }); })()`,
  ))) as { current: string | null; focus: boolean; fields: number };
const on = (current: string) => ({ current, focus: true, fields: 0 });

const press = (tauri: Tauri, key: string) =>
  tauri.evalJs(
    `document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, code: ${JSON.stringify(key)}, bubbles: true, cancelable: true })); 'pressed'`,
  );

/** The folder of the name field for a new entry, "" at the top. */
const fieldFolder = async (tauri: Tauri) =>
  String(await tauri.evalJs(
    `(() => { const all = document.querySelectorAll('.tree-create-input'); if (all.length !== 1 || document.activeElement !== all[0]) return 'no field with the focus'; return all[0].closest('.tree-item-wrapper')?.querySelector('.tree-item')?.dataset.path ?? ''; })()`,
  ));

describe("create-rename-delete-in-tree: the keyboard of the tree", () => {
  test(
    "create-rename-delete-in-tree: Ctrl+N and Ctrl+Shift+N create in the selected folder, and the tree goes on from the new row",
    { platforms: ["tauri"] },
    async ({ screen, tauri, folder }) => {
      const nav = screen.getByRole("navigation");
      await nav.getByText("docs", { exact: true }).tap();
      await expect.poll(async () => (await tree(tauri)).current, { timeout: 10_000 }).toBe("docs");
      await nav.press("Control+Shift+n");
      await expect.poll(() => fieldFolder(tauri), { timeout: 10_000 }).toBe("docs");
      const name = screen.getByPlaceholder("folder", { exact: true });
      await name.fill("drafts");
      await name.press("Enter");
      await expect.poll(() => existsSync(join(folder, "docs", "drafts")), { timeout: 10_000 }).toBe(true);
      await expect.poll(() => tree(tauri), { timeout: 10_000 }).toEqual(on("docs/drafts"));

      await press(tauri, "ArrowDown");
      await expect.poll(() => tree(tauri), { timeout: 10_000 }).toEqual(on("docs/page.md"));
      // Beside the selected file, which is not the open document.
      await nav.press("Control+n");
      await expect.poll(() => fieldFolder(tauri), { timeout: 10_000 }).toBe("docs");
      const file = screen.getByPlaceholder("name.md");
      await file.fill("idea");
      await file.press("Enter");
      await expect.poll(() => existsSync(join(folder, "docs", "idea.md")), { timeout: 10_000 }).toBe(true);
      expect(await settled(() => tree(tauri))).toEqual(on("docs/idea.md"));
      await press(tauri, "ArrowUp");
      await expect.poll(() => tree(tauri), { timeout: 10_000 }).toEqual(on("docs/drafts"));
    },
  );

  test(
    "create-rename-delete-in-tree: Delete on a row asks before the Trash, and Backspace does nothing",
    { platforms: ["tauri"] },
    async ({ screen, tauri, folder }) => {
      const nav = screen.getByRole("navigation");
      await nav.press("End");
      await expect.poll(async () => (await tree(tauri)).current, { timeout: 10_000 }).toBe("gamma.md");
      const dialog = screen.getByRole("alertdialog");
      const open = async () => String(await tauri.evalJs(`String(document.querySelectorAll('[role="alertdialog"]').length)`));
      await nav.press("Backspace");
      expect(await settled(open)).toBe("0");
      await nav.press("Delete");
      await expect(dialog.getByText('Move "gamma.md" to Trash?')).toBeVisible();
      await dialog.press("Escape");
      await expect(dialog).toBeHidden();
      expect(existsSync(join(folder, "gamma.md"))).toBe(true);
    },
  );

  test(
    "create-rename-delete-in-tree: after Enter and after Escape in a rename, the tree goes on from the row",
    { platforms: ["tauri"] },
    async ({ screen, tauri, folder }) => {
      const nav = screen.getByRole("navigation");
      await nav.press("End");
      await nav.press("F2");
      await nav.getByRole("textbox").filter({ hasText: "gamma.md" }).fill("beta.md");
      await press(tauri, "Enter");
      await expect.poll(() => existsSync(join(folder, "beta.md")), { timeout: 10_000 }).toBe(true);
      expect(await settled(() => tree(tauri))).toEqual(on("beta.md"));
      await press(tauri, "ArrowUp");
      await expect.poll(() => tree(tauri), { timeout: 10_000 }).toEqual(on("alpha.md"));

      await press(tauri, "F2");
      await nav.getByRole("textbox").filter({ hasText: "alpha.md" }).fill("half.md");
      await press(tauri, "Escape");
      expect(await settled(() => tree(tauri))).toEqual(on("alpha.md"));
      await press(tauri, "ArrowDown");
      await expect.poll(() => tree(tauri), { timeout: 10_000 }).toEqual(on("beta.md"));
      expect(existsSync(join(folder, "alpha.md"))).toBe(true);
    },
  );

  test(
    "create-rename-delete-in-tree: a rename confirmed by a click in the filter leaves the focus there",
    { platforms: ["tauri"] },
    async ({ screen, tauri, folder }) => {
      const nav = screen.getByRole("navigation");
      await nav.press("End");
      await nav.press("F2");
      await nav.getByRole("textbox").filter({ hasText: "gamma.md" }).fill("beta.md");
      await screen.getByPlaceholder("Filter files…").tap();
      await expect.poll(() => existsSync(join(folder, "beta.md")), { timeout: 10_000 }).toBe(true);
      expect(
        await settled(async () => String(await tauri.evalJs(`String(document.activeElement.matches('.file-tree-search'))`))),
      ).toBe("true");
      expect((await tree(tauri)).current).toBe("beta.md");
    },
  );

  test(
    "create-rename-delete-in-tree: an open folder stays open under its new name",
    { platforms: ["tauri"] },
    async ({ screen, tauri, folder }) => {
      const nav = screen.getByRole("navigation");
      await nav.getByText("docs", { exact: true }).doubleTap();
      await expect(nav.getByText("page.md", { exact: true })).toBeVisible();
      await expect.poll(async () => (await tree(tauri)).current, { timeout: 10_000 }).toBe("docs");
      await nav.press("F2");
      await nav.getByRole("textbox").filter({ hasText: "docs" }).fill("papers");
      await press(tauri, "Enter");
      await expect.poll(() => existsSync(join(folder, "papers", "page.md")), { timeout: 10_000 }).toBe(true);
      const open = async () => JSON.parse(String(await tauri.evalJs(
        `JSON.stringify(Array.from(document.querySelectorAll('nav.file-tree .tree-item.directory'), (row) => [row.dataset.path, row.dataset.expanded]))`,
      )));
      expect(await settled(open)).toEqual([["media", "false"], ["papers", "true"]]);
      await expect(nav.getByText("page.md", { exact: true })).toBeVisible();
    },
  );

  test(
    "create-rename-delete-in-tree: from the filter, ArrowDown reaches the file, ArrowUp gives back the field, Enter opens it",
    { platforms: ["tauri"] },
    async ({ screen, tauri, folder }) => {
      // Asked for only to have a folder of its own.
      void folder;
      const fieldCaret = async () => JSON.parse(String(await tauri.evalJs(
        `JSON.stringify([document.activeElement.matches('.file-tree-search'), document.activeElement.selectionStart])`,
      ))) as [boolean, number | null];
      const filter = screen.getByPlaceholder("Filter files…");
      await filter.tap();
      await filter.fill("gamma");
      // The field answers ArrowDown: the keyboard goes to the first file the
      // list shows — the workspace's header is before it and does not stop it.
      await press(tauri, "ArrowDown");
      await expect.poll(() => tree(tauri), { timeout: 10_000 }).toEqual(on("gamma.md"));
      // ArrowUp moves; on the first row of the list, the field takes the
      // keyboard back, with the caret at the end of its text.
      await press(tauri, "ArrowUp");
      await expect.poll(() => tree(tauri), { timeout: 10_000 }).toEqual(on(""));
      await press(tauri, "ArrowUp");
      await expect.poll(() => fieldCaret(), { timeout: 10_000 }).toEqual([true, "gamma".length]);
      // Enter in the field: the same row gets the keyboard and opens.
      await press(tauri, "Enter");
      await expect(screen.getByRole("heading", "Text of gamma.md")).toBeVisible();
      await expect.poll(() => tree(tauri), { timeout: 10_000 }).toEqual(on("gamma.md"));
    },
  );

  test(
    "create-rename-delete-in-tree: the help of the shortcuts tells the key of Move to Trash",
    { platforms: ["tauri"] },
    async ({ screen }) => {
      await screen.getByRole("navigation").press("Control+/");
      const row = screen.getByRole("dialog", "Keyboard shortcuts").getByRole("listitem").filter({ hasText: "Move to Trash" });
      await expect(row).toHaveCount(1);
      await expect(row.getByText("Del", { exact: true })).toBeVisible();
    },
  );
});
