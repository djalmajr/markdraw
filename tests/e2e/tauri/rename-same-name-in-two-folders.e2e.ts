// MRK-173 — renaming in the tree edits only the chosen file.
//
// With two folders open that both hold a README.md, F2 on one of them used to
// put both rows in edit mode, because the edit was kept by relative path only.
// The two rows then took the focus from each other and the edit closed.
//
// With a document open, the edit of a folder or of a file that is not open used
// to close at once: any open document counted as moving to another one.
//
// The tests read the files on disk, never only the screen. The menu, Escape,
// losing the focus and moving to another document are in
// packages/ui/src/components/file-tree.vtest.tsx.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { fileTabs } from "./support/locators.ts";
import { settled } from "./support/settled.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "rename-same-name-in-two-folders");

const README_ONE = "# Readme of the first folder\n";
const README_TWO = "# Readme of the second folder\n";
const MOVED_TEXT = "# Text that moves with the new name\n";

/** Every row of the tree with both folders open, sorted: `docs` stays closed. */
const ALL_ROWS = ["folder-one/README.md", "folder-two/README.md", "folder-two/docs", "folder-two/other.md"];

interface Folders {
  one: string;
  two: string;
}

const openFolder = (tauri: Tauri, path: string) =>
  tauri.evalJs(
    `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(path)}); 'opened'`,
  );

/** `folder/name` of every row of the tree, and of the rows in edit mode. */
const rows = async (tauri: Tauri): Promise<{ all: string[]; editing: string[] }> =>
  JSON.parse(
    String(
      await tauri.evalJs(
        `(() => { const read = (selector) => Array.from(document.querySelectorAll('.workspace-root-block')).flatMap((block) => Array.from(block.querySelectorAll(selector)).map((el) => block.querySelector('.workspace-root-name').textContent.trim() + '/' + el.textContent.trim())); return JSON.stringify({ all: read('.tree-item .tree-name'), editing: read('.tree-item .tree-name-editing') }); })()`,
      ),
    ),
  ) as { all: string[]; editing: string[] };

const sortedRows = async (tauri: Tauri) => {
  const { all, editing } = await rows(tauri);
  return { all: all.toSorted(), editing };
};

/** Enter in the name being typed. The engine refuses this key in a
 *  contenteditable, so the event goes to the row that has the focus. */
const pressEnter = (tauri: TauriFixtures["tauri"]) =>
  tauri.evalJs(`(() => {
    const name = document.activeElement;
    if (!name?.matches('.tree-item [contenteditable]')) throw new Error('no name is being edited');
    name.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
    return 'pressed';
  })()`);

/** ALL_ROWS after a rename in the second folder. */
const renamedRows = (from: string, to: string) =>
  ALL_ROWS.map((row) => (row === `folder-two/${from}` ? `folder-two/${to}` : row)).toSorted();

const test = base.extend<{ folders: Folders }>({
  folders: async ({ app, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    const folders = { one: join(root, "folder-one"), two: join(root, "folder-two") };
    try {
      for (const [path, text] of [
        [folders.one, README_ONE],
        [folders.two, README_TWO],
      ] as const) {
        mkdirSync(path);
        writeFileSync(join(path, "README.md"), text);
      }
      mkdirSync(join(folders.two, "docs"));
      writeFileSync(join(folders.two, "docs", "page.md"), MOVED_TEXT);
      writeFileSync(join(folders.two, "other.md"), MOVED_TEXT);
      await app.clearState();
      await openFolder(tauri, folders.one);
      await expect.poll(async () => (await rows(tauri)).all, { timeout: 10_000 }).toEqual(["folder-one/README.md"]);
      await openFolder(tauri, folders.two);
      await expect
        .poll(async () => (await rows(tauri)).all.toSorted(), { timeout: 10_000 })
        .toEqual(ALL_ROWS);
      await use(folders);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

describe("create-rename-delete-in-tree: two open folders with the same file name", () => {
  test(
    "create-rename-delete-in-tree: F2 on the file of the second folder edits and renames only that one",
    { platforms: ["tauri"] },
    async ({ screen, tauri, folders }) => {
      const tree = screen.getByRole("navigation");
      const names = tree.getByText("README.md", { exact: true });
      await expect(names).toHaveCount(2);

      // The folders stay in the order they were opened in.
      await names.nth(1).tap();
      await expect(screen.getByRole("heading", "Readme of the second folder")).toBeVisible();
      // The click left the focus in the tree: a name in it takes no key.
      await tree.press("F2");
      expect((await settled(() => rows(tauri))).editing).toEqual(["folder-two/README.md"]);

      // The filter of the tree is a textbox too: the row is the one with the name.
      const editing = tree.getByRole("textbox").filter({ hasText: "README.md" });
      await expect(editing).toHaveCount(1);
      await editing.fill("renamed.md");
      const typed = tree.getByRole("textbox").filter({ hasText: "renamed.md" });
      await typed.waitFor();
      await pressEnter(tauri);

      await expect
        .poll(() => sortedRows(tauri), { timeout: 10_000 })
        .toEqual({ all: renamedRows("README.md", "renamed.md"), editing: [] });
      expect(readdirSync(folders.one)).toEqual(["README.md"]);
      expect(readFileSync(join(folders.one, "README.md"), "utf8")).toBe(README_ONE);
      expect(readdirSync(folders.two).toSorted()).toEqual(["docs", "other.md", "renamed.md"]);
      expect(readFileSync(join(folders.two, "renamed.md"), "utf8")).toBe(README_TWO);
    },
  );

  for (const target of [
    { kind: "a folder", from: "docs", to: "papers", files: ["README.md", "other.md", "papers"], moved: "papers/page.md" },
    { kind: "a closed file", from: "other.md", to: "moved.md", files: ["README.md", "docs", "moved.md"], moved: "moved.md" },
  ]) {
    test(
      `create-rename-delete-in-tree: F2 on ${target.kind} renames it and the open document stays open`,
      { platforms: ["tauri"] },
      async ({ screen, tauri, folders }) => {
        const tree = screen.getByRole("navigation");
        await tree.getByText("README.md", { exact: true }).nth(1).tap();
        const heading = screen.getByRole("heading", "Readme of the second folder");
        await expect(heading).toBeVisible();

        // A click would open the file: the arrows move the cursor of the tree
        // from the open document to the row and leave the document open.
        const order = (await rows(tauri)).all;
        const steps = order.indexOf(`folder-two/${target.from}`) - order.indexOf("folder-two/README.md");
        for (let i = 0; i < Math.abs(steps); i += 1) await tree.press(steps < 0 ? "ArrowUp" : "ArrowDown");
        await tree.press("F2");
        expect((await settled(() => rows(tauri))).editing).toEqual([`folder-two/${target.from}`]);

        // The filter of the tree is a textbox too: the row is the one with the name.
        const editing = tree.getByRole("textbox").filter({ hasText: target.from });
        await expect(editing).toHaveCount(1);
        await editing.fill(target.to);
        const typed = tree.getByRole("textbox").filter({ hasText: target.to });
        await typed.waitFor();
        await pressEnter(tauri);

        await expect
          .poll(() => sortedRows(tauri), { timeout: 10_000 })
          .toEqual({ all: renamedRows(target.from, target.to), editing: [] });
        expect(readdirSync(folders.two).toSorted()).toEqual(target.files);
        expect(readFileSync(join(folders.two, target.moved), "utf8")).toBe(MOVED_TEXT);
        expect(readdirSync(folders.one)).toEqual(["README.md"]);
        await expect(fileTabs(screen, "README.md")).toHaveCount(1);
        await expect(heading).toBeVisible();
      },
    );
  }
});
