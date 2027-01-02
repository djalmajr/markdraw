// MRK-441 part 2: the page follows a change on the disk with the partial
// re-read (`read_dir_changes`), not with a whole read of the root. A folder
// with one opened and one closed folder: files made, renamed and deleted
// outside the app, two at once and in a row, land in the tree, and the
// selected file stays selected. The partial itself is in
// apps/desktop/src/lib/tree-changes.test.ts and folder.test.ts.
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { fileTabs } from "./support/locators.ts";

type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TestFixtures & TauriFixtures, WorkerFixtures>;

const TMP_BASE = join(fileURLToPath(new URL(".", import.meta.url)), "../../..", ".tmp", "tree-follows-the-disk-e2e");

const openFolder = (tauri: Tauri, path: string) =>
  tauri.evalJs(
    `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(path)}); 'opened'`,
  );

/** Every row of the tree, as `path`, sorted. */
const rows = async (tauri: Tauri) =>
  (JSON.parse(String(await tauri.evalJs(
    `(() => JSON.stringify([...document.querySelectorAll('nav.file-tree .tree-item')].map((row) => row.dataset.path)))()`,
  ))) as string[]).toSorted();

/** Clicks one row of the tree, or the arrow that opens it. */
const clickRow = (tauri: Tauri, root: string, path: string, inside = "") =>
  tauri.evalJs(`(() => {
    const row = [...document.querySelectorAll('nav.file-tree .tree-item')].find((el) => el.dataset.rootId === ${JSON.stringify(root)} && el.dataset.path === ${JSON.stringify(path)});
    const target = ${JSON.stringify(inside)} ? row?.querySelector(${JSON.stringify(inside)}) : row;
    if (!target) throw new Error('no such row in the tree');
    target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    return 'clicked';
  })()`);

const test = base.extend<{ root: string }>({
  root: async ({ app }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = realpathSync(mkdtempSync(join(TMP_BASE, "ws-")));
    try {
      await app.clearState();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

describe("file-tree: the tree follows the disk (MRK-441)", () => {
  test(
    "file-tree: files made, renamed and deleted outside the app land in the opened and closed folders, and the selected file stays",
    { platforms: ["tauri"] },
    async ({ screen, tauri, root }) => {
      const open = join(root, "open");
      const closed = join(root, "closed");
      mkdirSync(open);
      mkdirSync(closed);
      writeFileSync(join(open, "a.md"), "# A\n");
      writeFileSync(join(open, "keep.md"), "# Keep\n");
      writeFileSync(join(closed, "hidden.md"), "# Hidden\n");
      writeFileSync(join(root, "root.md"), "# Root\n");
      await openFolder(tauri, root);

      await clickRow(tauri, root, "open", ".tree-chevron");
      const initial = ["closed", "open", "open/a.md", "open/keep.md", "root.md"];
      await expect.poll(() => rows(tauri), { timeout: 10_000 }).toEqual(initial);
      await clickRow(tauri, root, "open/a.md");
      await expect(screen.getByRole("heading", "A")).toBeVisible();
      await expect(fileTabs(screen, "a.md")).toHaveCount(1);

      // Two at once, outside the app: a new file and a rename in the
      // opened folder.
      writeFileSync(join(open, "new.md"), "# New\n");
      renameSync(join(open, "keep.md"), join(open, "renamed.md"));
      const afterTwo = ["closed", "open", "open/a.md", "open/new.md", "open/renamed.md", "root.md"];
      await expect.poll(() => rows(tauri), { timeout: 15_000 }).toEqual(afterTwo);
      await expect(screen.getByRole("heading", "A")).toBeVisible();
      await expect(fileTabs(screen, "a.md")).toHaveCount(1);

      // In a row: a file in the closed folder, another in the opened
      // one, and the renamed file deleted.
      writeFileSync(join(closed, "new-closed.md"), "# New closed\n");
      writeFileSync(join(open, "second.md"), "# Second\n");
      rmSync(join(open, "renamed.md"));
      const afterRow = ["closed", "open", "open/a.md", "open/new.md", "open/second.md", "root.md"];
      await expect.poll(() => rows(tauri), { timeout: 15_000 }).toEqual(afterRow);
      await expect(screen.getByRole("heading", "A")).toBeVisible();
      await expect(fileTabs(screen, "a.md")).toHaveCount(1);

      // At the same moment, in the root and deep inside of a folder that stays.
      mkdirSync(join(open, "deep", "deeper"), { recursive: true });
      await expect.poll(() => rows(tauri), { timeout: 15_000 }).toEqual([...afterRow, "open/deep"].toSorted());
      await clickRow(tauri, root, "open/deep", ".tree-chevron");
      await clickRow(tauri, root, "open/deep/deeper", ".tree-chevron");
      writeFileSync(join(root, "top.md"), "# Top\n");
      writeFileSync(join(open, "deep", "deeper", "low.md"), "# Low\n");
      afterRow.push("top.md", "open/deep", "open/deep/deeper", "open/deep/deeper/low.md");
      await expect.poll(() => rows(tauri), { timeout: 15_000 }).toEqual(afterRow.toSorted());

      // The closed folder kept what the disk did in it.
      await clickRow(tauri, root, "closed", ".tree-chevron");
      const opened = [...afterRow, "closed/hidden.md", "closed/new-closed.md"].toSorted();
      await expect.poll(() => rows(tauri), { timeout: 10_000 }).toEqual(opened);
      await expect(screen.getByRole("heading", "A")).toBeVisible();
      await expect(fileTabs(screen, "a.md")).toHaveCount(1);
    },
  );
});
