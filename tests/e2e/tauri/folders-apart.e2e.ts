// MRK-349, MRK-352: two open folders with the same path, one with the start of the
// name of the other, and one inside the other. Only the real app has the system that
// tells about a file of another program. The cases one by one are in
// packages/ui/src/components/desktop-folders-apart.vtest.tsx.
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { fileTabs } from "./support/locators.ts";
import { settled } from "./support/settled.ts";

type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TestFixtures & TauriFixtures, WorkerFixtures>;

const TMP_BASE = join(fileURLToPath(new URL(".", import.meta.url)), "../../..", ".tmp", "folders-apart-e2e");

const openFolder = (tauri: Tauri, path: string) =>
  tauri.evalJs(
    `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(path)}); 'opened'`,
  );

const test = base.extend<{ top: string }>({
  top: async ({ app }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const top = realpathSync(mkdtempSync(join(TMP_BASE, "ws-")));
    try {
      await app.clearState();
      await use(top);
    } finally {
      rmSync(top, { recursive: true, force: true });
    }
  },
});

/** Every row of the tree, as `folder: path`, sorted. */
const rows = async (tauri: Tauri) =>
  (JSON.parse(String(await tauri.evalJs(
    `(() => JSON.stringify([...document.querySelectorAll('nav.file-tree .workspace-root-block')].flatMap((block) => [...block.querySelectorAll('.tree-item')].map((row) => block.querySelector('.workspace-root-name').textContent.trim() + ': ' + row.dataset.path))))()`,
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

/** The titles of the document and of its references, when that tab is shown. */
const references = async (tauri: Tauri) =>
  JSON.parse(String(await tauri.evalJs(`(() => {
    const pane = document.querySelector('.toc-panel-pane[data-pane="backlinks"]');
    if (!pane || pane.hidden || pane.getBoundingClientRect().width === 0) return 'null';
    return JSON.stringify([...pane.querySelectorAll('.backlinks-link')].map((link) => link.title));
  })()`))) as string[] | null;

describe("outline-and-references-panel: each open folder has its own references", () => {
  test(
    "outline-and-references-panel: the same path in two folders lists the files of its folder, and a click opens the one of that folder",
    { platforms: ["tauri"] },
    async ({ screen, tauri, top }) => {
      const folders = [join(top, "one"), join(top, "two")] as const;
      for (const [i, folder] of folders.entries()) {
        const name = ["one", "two"][i]!;
        mkdirSync(folder);
        writeFileSync(join(folder, "notes.md"), `# Notes of ${name}\n`);
        writeFileSync(join(folder, "a.md"), `# Source of ${name}\n\n[n](notes.md)\n`);
        await openFolder(tauri, folder);
      }
      writeFileSync(join(folders[1], "only.md"), "# Only here\n\n[n](notes.md)\n");
      await expect.poll(() => rows(tauri), { timeout: 10_000 })
        .toEqual(["one: a.md", "one: notes.md", "two: a.md", "two: notes.md", "two: only.md"]);

      await clickRow(tauri, folders[0], "notes.md");
      await expect(screen.getByRole("heading", "Notes of one")).toBeVisible();
      await tauri.evalJs(
        `(() => { const b = document.querySelector('.rp-strip .rp-icon-btn[aria-label="More options"]'); if (!(b instanceof HTMLElement)) throw new Error('More options of the right panel not found'); b.click(); return 'clicked'; })()`,
      );
      await screen.getByRole("menuitem", /references/i).tap();
      await expect.poll(() => references(tauri), { timeout: 10_000 }).toEqual(["a.md"]);
      expect(await settled(() => references(tauri))).toEqual(["a.md"]);

      await clickRow(tauri, folders[1], "notes.md");
      await expect(screen.getByRole("heading", "Notes of two")).toBeVisible();
      await expect.poll(() => references(tauri), { timeout: 10_000 }).toEqual(["a.md", "only.md"]);
      await tauri.evalJs(`(() => { document.querySelector('.backlinks-link[title="a.md"]').click(); return 'clicked'; })()`);
      await expect(screen.getByRole("heading", "Source of two")).toBeVisible();
    },
  );
});

describe("open-folder-first-run: two folders with names that look the same", () => {
  test(
    "open-folder-first-run: the two ways to write an accent are two folders on Linux, and each one has its own files (MRK-389)",
    { platforms: ["tauri"] },
    async ({ screen, tauri, top }) => {
      // On macOS both names are of one folder: tests/e2e/mac/document.ts.
      if (process.platform !== "linux") return;
      const folders = [join(top, "caf\u00e9"), join(top, "cafe\u0301")] as const;
      for (const [i, folder] of folders.entries()) {
        mkdirSync(folder);
        writeFileSync(join(folder, "notes.md"), `# Notes ${i}\n`);
        await openFolder(tauri, folder);
      }
      const places = async () =>
        JSON.parse(String(await tauri.evalJs(
          `(() => JSON.stringify([...document.querySelectorAll('nav.file-tree .tree-item')].map((row) => [row.dataset.rootId, row.dataset.path])))()`,
        ))) as string[][];
      const both = [[folders[0], "notes.md"], [folders[1], "notes.md"]];
      await expect.poll(async () => (await places()).toSorted(), { timeout: 10_000 }).toEqual(both.toSorted());

      await clickRow(tauri, folders[0], "notes.md");
      await expect(screen.getByRole("heading", "Notes 0")).toBeVisible();
      writeFileSync(join(folders[1], "notes.md"), "# Changed 1\n");
      writeFileSync(join(folders[1], "only.md"), "# Only here\n");
      const added = [...both, [folders[1], "only.md"]].toSorted();
      await expect.poll(async () => (await places()).toSorted(), { timeout: 15_000 }).toEqual(added);
      expect((await settled(places)).toSorted()).toEqual(added);
      await expect(screen.getByRole("heading", "Notes 0")).toBeVisible();

      writeFileSync(join(folders[0], "notes.md"), "# Changed 0\n");
      await expect(screen.getByRole("heading", "Changed 0")).toBeVisible();
      await clickRow(tauri, folders[1], "notes.md");
      await expect(screen.getByRole("heading", "Changed 1")).toBeVisible();
    },
  );
});

describe("create-rename-delete-in-tree: a file that two open folders have", () => {
  test(
    "create-rename-delete-in-tree: a file of another program is in each tree that has it, and a rename by one folder takes the tab of the other",
    { platforms: ["tauri"] },
    async ({ screen, tauri, top }) => {
      const [notas, second, sub] = [join(top, "notas"), join(top, "notas-2"), join(top, "notas-2", "sub")];
      mkdirSync(notas);
      mkdirSync(sub, { recursive: true });
      writeFileSync(join(notas, "x.md"), "# X\n");
      writeFileSync(join(sub, "a.md"), "# The document\n");
      for (const folder of [notas, second, sub]) await openFolder(tauri, folder);
      await clickRow(tauri, second, "sub", ".tree-chevron");
      const before = ["notas-2: sub", "notas-2: sub/a.md", "notas: x.md", "sub: a.md"];
      await expect.poll(() => rows(tauri), { timeout: 10_000 }).toEqual(before.toSorted());

      writeFileSync(join(sub, "new.md"), "# New\n");
      const added = [...before, "notas-2: sub/new.md", "sub: new.md"].toSorted();
      await expect.poll(() => rows(tauri), { timeout: 15_000 }).toEqual(added);
      expect(await settled(() => rows(tauri))).toEqual(added);

      // The tab is of the inner folder; the outer one gives the new name.
      await clickRow(tauri, sub, "a.md");
      await expect(screen.getByRole("heading", "The document")).toBeVisible();
      await expect(fileTabs(screen, "a.md")).toHaveCount(1);
      await clickRow(tauri, second, "sub/new.md");
      await expect(screen.getByRole("heading", "New")).toBeVisible();
      await screen.getByRole("button", "Go back").tap();
      await expect(screen.getByRole("heading", "The document")).toBeVisible();
      await clickRow(tauri, second, "sub");
      const tree = screen.getByRole("navigation");
      await tree.press("F2");
      const editing = tree.getByRole("textbox").filter({ hasText: "sub" });
      await expect(editing).toHaveCount(1);
      await editing.fill("papers");
      await tree.getByRole("textbox").filter({ hasText: "papers" }).waitFor();
      await tauri.evalJs(`(() => {
        const name = document.activeElement;
        if (!name?.matches('.tree-item [contenteditable]')) throw new Error('no name is being edited');
        name.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
        return 'pressed';
      })()`);
      await expect.poll(() => existsSync(join(second, "papers", "a.md")), { timeout: 10_000 }).toBe(true);
      await expect(fileTabs(screen, "a.md")).toHaveCount(1);
      await expect(screen.getByRole("heading", "The document")).toBeVisible();
      expect(existsSync(sub)).toBe(false);
    },
  );
});
