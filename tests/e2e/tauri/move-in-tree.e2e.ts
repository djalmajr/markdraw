// Moving a file or a folder to another folder of the same open folder, by
// the tree: Cut and Paste from the row menu, and a drag of the row onto the
// folder. The move acts on the person's files, so every case reads the disk
// and the tree, not only the screen.
//
// What only the real app shows: the menu stages a Cut without moving
// anything, a Paste that the disk refuses keeps both files and tells the
// person, and a document with unsaved text keeps its tab and its text when
// its file (or its folder) moves under it. The dispatch of a drag is in
// packages/ui/src/components/file-tree.vtest.tsx; the refusal of a folder
// into its own subtree is in apps/desktop/src/lib/folder.test.ts. This file
// proves the whole way through the real app.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { fileTabs } from "./support/locators.ts";
import { settled } from "./support/settled.ts";
import {
  cutAndPaste,
  cutEntry,
  dragRow,
  editorText,
  expandRow,
  isCutPending,
  keepNotices,
  noticesWith,
  openFolder,
  openRowMenu,
  pasteInto,
  treeRows,
  typeInEditor,
  typeThenPaste,
} from "./support/tree.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "move-in-tree");

const newRoot = () => {
  mkdirSync(TMP_BASE, { recursive: true });
  return mkdtempSync(join(TMP_BASE, "ws-"));
};

/** Writes a file, making the folders of its path first. */
const put = (root: string, rel: string, text: string) => {
  mkdirSync(join(root, rel, ".."), { recursive: true });
  writeFileSync(join(root, rel), text);
};

/** Opens the workspace and waits for the tree to list its top level. */
async function openWorkspace(
  app: TestFixtures["app"],
  tauri: TauriFixtures["tauri"],
  root: string,
  topLevel: string[],
) {
  await app.clearState();
  await openFolder(tauri, root);
  await expect.poll(() => treeRows(tauri), { timeout: 10_000 }).toEqual(topLevel.toSorted());
}

/** Opens a file in Edit mode, the way a person opens it from the tree. */
async function openInEditor(screen: TestFixtures["screen"], tauri: TauriFixtures["tauri"], name: string) {
  await screen.getByRole("navigation").getByText(name, { exact: true }).tap();
  await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
  await screen.getByRole("tab", "Edit").tap();
  await expect.poll(() => editorText(tauri), { timeout: 10_000 }).not.toBe("");
}

describe("move-in-tree: by the menu of a row", () => {
  base(
    "move-in-tree: Cut and Paste moves a file into another folder, and Cut alone moves nothing",
    { platforms: ["tauri"] },
    async ({ app, screen, tauri }) => {
      const root = newRoot();
      try {
        put(root, "loose.md", "# Loose\n");
        put(root, "dest/keep.md", "# Keep\n");
        await openWorkspace(app, tauri, root, ["dest", "loose.md"]);

        await cutEntry(tauri, screen, "loose.md");
        await expect.poll(() => isCutPending(tauri, "loose.md"), { timeout: 10_000 }).toBe(true);
        // A Cut only stages the move: the file is still in its place.
        expect(existsSync(join(root, "loose.md"))).toBe(true);
        expect(existsSync(join(root, "dest", "loose.md"))).toBe(false);

        await pasteInto(tauri, screen, "dest");
        await expect
          .poll(
            () => existsSync(join(root, "dest", "loose.md")) && !existsSync(join(root, "loose.md")),
            { timeout: 10_000 },
          )
          .toBe(true);
        expect(readFileSync(join(root, "dest", "loose.md"), "utf8")).toBe("# Loose\n");
        expect(readFileSync(join(root, "dest", "keep.md"), "utf8")).toBe("# Keep\n");
        await expect.poll(() => isCutPending(tauri, "loose.md"), { timeout: 10_000 }).toBe(false);

        await expandRow(tauri, "dest");
        const rows = await settled(() => treeRows(tauri));
        expect(rows).toEqual(["dest", "dest/keep.md", "dest/loose.md"]);
        expect(rows.filter((row) => row.endsWith("loose.md"))).toHaveLength(1);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  base(
    "move-in-tree: Cut and Paste moves a folder with its files into another folder",
    { platforms: ["tauri"] },
    async ({ app, screen, tauri }) => {
      const root = newRoot();
      try {
        put(root, "pkg/inside.md", "# Inside pkg\n");
        put(root, "pkg/nested/deep.md", "# Deep\n");
        put(root, "dest/keep.md", "# Keep\n");
        await openWorkspace(app, tauri, root, ["dest", "pkg"]);

        await cutAndPaste(tauri, screen, "pkg", "dest");
        await expect
          .poll(
            () => existsSync(join(root, "dest", "pkg", "inside.md")) && !existsSync(join(root, "pkg")),
            { timeout: 10_000 },
          )
          .toBe(true);
        expect(readFileSync(join(root, "dest", "pkg", "inside.md"), "utf8")).toBe("# Inside pkg\n");
        expect(readFileSync(join(root, "dest", "pkg", "nested", "deep.md"), "utf8")).toBe("# Deep\n");

        await expandRow(tauri, "dest");
        await expandRow(tauri, "dest/pkg");
        await expandRow(tauri, "dest/pkg/nested");
        const rows = await settled(() => treeRows(tauri));
        expect(rows).toEqual([
          "dest",
          "dest/keep.md",
          "dest/pkg",
          "dest/pkg/inside.md",
          "dest/pkg/nested",
          "dest/pkg/nested/deep.md",
        ]);
        expect(rows.filter((row) => row === "pkg" || row.startsWith("pkg/"))).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

describe("move-in-tree: by dragging a row onto a folder", () => {
  base(
    "move-in-tree: dragging a file onto a folder moves it there",
    { platforms: ["tauri"] },
    async ({ app, screen, tauri }) => {
      const root = newRoot();
      try {
        put(root, "loose.md", "# Loose\n");
        put(root, "dest/keep.md", "# Keep\n");
        await openWorkspace(app, tauri, root, ["dest", "loose.md"]);

        await dragRow(tauri, "loose.md", "dest");
        await expect
          .poll(
            () => existsSync(join(root, "dest", "loose.md")) && !existsSync(join(root, "loose.md")),
            { timeout: 10_000 },
          )
          .toBe(true);
        expect(readFileSync(join(root, "dest", "loose.md"), "utf8")).toBe("# Loose\n");

        await expandRow(tauri, "dest");
        const rows = await settled(() => treeRows(tauri));
        expect(rows).toEqual(["dest", "dest/keep.md", "dest/loose.md"]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  base(
    "move-in-tree: dragging a folder onto a folder moves it with its files",
    { platforms: ["tauri"] },
    async ({ app, screen, tauri }) => {
      const root = newRoot();
      try {
        put(root, "pkg/inside.md", "# Inside pkg\n");
        put(root, "dest/keep.md", "# Keep\n");
        await openWorkspace(app, tauri, root, ["dest", "pkg"]);

        await dragRow(tauri, "pkg", "dest");
        await expect
          .poll(
            () => existsSync(join(root, "dest", "pkg", "inside.md")) && !existsSync(join(root, "pkg")),
            { timeout: 10_000 },
          )
          .toBe(true);
        expect(readFileSync(join(root, "dest", "pkg", "inside.md"), "utf8")).toBe("# Inside pkg\n");

        await expandRow(tauri, "dest");
        const rows = await settled(() => treeRows(tauri));
        expect(rows).toEqual(["dest", "dest/keep.md", "dest/pkg"]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

describe("move-in-tree: a document with unsaved text", () => {
  base(
    "move-in-tree: moving an open file with unsaved text keeps the tab and the text, and the save goes to the new place",
    { platforms: ["tauri"] },
    async ({ app, screen, tauri }) => {
      const root = newRoot();
      try {
        put(root, "draft.md", "# Draft\n");
        put(root, "dest/keep.md", "# Keep\n");
        await openWorkspace(app, tauri, root, ["dest", "draft.md"]);
        await openInEditor(screen, tauri, "draft.md");
        await expect.poll(() => editorText(tauri), { timeout: 10_000 }).toBe("# Draft\n");

        await cutEntry(tauri, screen, "draft.md");
        const shown = await typeThenPaste(tauri, " unsaved\n", "dest");
        expect(shown).toContain(" unsaved\n");
        await expect
          .poll(
            () => existsSync(join(root, "dest", "draft.md")) && !existsSync(join(root, "draft.md")),
            { timeout: 10_000 },
          )
          .toBe(true);
        await expect.poll(() => editorText(tauri), { timeout: 10_000 }).toBe(shown);
        await expect(fileTabs(screen, "draft.md")).toHaveCount(1);
        // The next save writes the text the person sees, at the new place.
        await expect.poll(() => readFileSync(join(root, "dest", "draft.md"), "utf8"), { timeout: 10_000 }).toBe(shown);
        // What the person types from here on goes there too: the tab has the new place.
        await typeInEditor(tauri, "later ");
        await expect.poll(() => readFileSync(join(root, "dest", "draft.md"), "utf8"), { timeout: 10_000 }).toContain("later ");
        // The old file does not come back from a save that started before.
        expect(await settled(async () => existsSync(join(root, "draft.md")))).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  base(
    "move-in-tree: moving the folder of an open file with unsaved text keeps the tab and the text",
    { platforms: ["tauri"] },
    async ({ app, screen, tauri }) => {
      const root = newRoot();
      try {
        put(root, "pkg/notes.md", "# In pkg\n");
        put(root, "dest/keep.md", "# Keep\n");
        await openWorkspace(app, tauri, root, ["dest", "pkg"]);
        await expandRow(tauri, "pkg");
        await openInEditor(screen, tauri, "notes.md");
        await expect.poll(() => editorText(tauri), { timeout: 10_000 }).toBe("# In pkg\n");

        await cutEntry(tauri, screen, "pkg");
        const shown = await typeThenPaste(tauri, " unsaved\n", "dest");
        expect(shown).toContain(" unsaved\n");
        await expect
          .poll(
            () => existsSync(join(root, "dest", "pkg", "notes.md")) && !existsSync(join(root, "pkg")),
            { timeout: 10_000 },
          )
          .toBe(true);
        await expect.poll(() => editorText(tauri), { timeout: 10_000 }).toBe(shown);
        await expect(fileTabs(screen, "notes.md")).toHaveCount(1);
        await expect
          .poll(() => readFileSync(join(root, "dest", "pkg", "notes.md"), "utf8"), { timeout: 10_000 })
          .toBe(shown);
        await typeInEditor(tauri, "later ");
        await expect
          .poll(() => readFileSync(join(root, "dest", "pkg", "notes.md"), "utf8"), { timeout: 10_000 })
          .toContain("later ");
        expect(await settled(async () => existsSync(join(root, "pkg", "notes.md")))).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

describe("move-in-tree: a name that is taken", () => {
  base(
    "move-in-tree: pasting a file onto a file with the same name loses neither and tells the person",
    { platforms: ["tauri"] },
    async ({ app, screen, tauri }) => {
      const root = newRoot();
      try {
        put(root, "loose.md", "# Loose (source)\n");
        put(root, "dest/loose.md", "# Loose (already there)\n");
        put(root, "dest/keep.md", "# Keep\n");
        await openWorkspace(app, tauri, root, ["dest", "loose.md"]);
        await keepNotices(tauri);

        await cutAndPaste(tauri, screen, "loose.md", "dest");

        await expect.poll(() => noticesWith(tauri, "already exists there"), { timeout: 10_000 }).not.toEqual([]);
        expect((await noticesWith(tauri, "already exists there")).some((text) => text.includes("could not be moved"))).toBe(true);
        const both = await settled(async () => [
          readFileSync(join(root, "loose.md"), "utf8"),
          readFileSync(join(root, "dest", "loose.md"), "utf8"),
        ]);
        expect(both).toEqual(["# Loose (source)\n", "# Loose (already there)\n"]);

        await expandRow(tauri, "dest");
        const rows = await settled(() => treeRows(tauri));
        expect(rows).toEqual(["dest", "dest/keep.md", "dest/loose.md", "loose.md"]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  base(
    "move-in-tree: a Paste the disk refuses puts the entry back on the clipboard, and Paste works in another folder",
    { platforms: ["tauri"] },
    async ({ app, screen, tauri }) => {
      const root = newRoot();
      try {
        put(root, "loose.md", "# Loose (source)\n");
        put(root, "dest/loose.md", "# Loose (already there)\n");
        put(root, "other/keep.md", "# Keep\n");
        await openWorkspace(app, tauri, root, ["dest", "loose.md", "other"]);
        await keepNotices(tauri);

        await cutAndPaste(tauri, screen, "loose.md", "dest");
        await expect.poll(() => noticesWith(tauri, "already exists there"), { timeout: 10_000 }).not.toEqual([]);
        // The refused entry is on the clipboard again: its row keeps the mark
        // of the Cut, so a second Paste can go where the first one could not.
        await expect.poll(() => isCutPending(tauri, "loose.md"), { timeout: 10_000 }).toBe(true);

        await pasteInto(tauri, screen, "other");
        await expect
          .poll(
            () => existsSync(join(root, "other", "loose.md")) && !existsSync(join(root, "loose.md")),
            { timeout: 10_000 },
          )
          .toBe(true);
        // Nothing was lost on the way: the file that refused the first Paste
        // is still the one the destination had.
        expect(readFileSync(join(root, "dest", "loose.md"), "utf8")).toBe("# Loose (already there)\n");
        await expect.poll(() => isCutPending(tauri, "loose.md"), { timeout: 10_000 }).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  base(
    "move-in-tree: pasting a folder onto a folder with the same name loses neither and tells the person",
    { platforms: ["tauri"] },
    async ({ app, screen, tauri }) => {
      const root = newRoot();
      try {
        put(root, "bundle/inside.md", "# Bundle from the source\n");
        put(root, "dest/bundle/other.md", "# Bundle already there\n");
        await openWorkspace(app, tauri, root, ["bundle", "dest"]);
        await keepNotices(tauri);

        await cutAndPaste(tauri, screen, "bundle", "dest");

        await expect.poll(() => noticesWith(tauri, "already exists there"), { timeout: 10_000 }).not.toEqual([]);
        expect((await noticesWith(tauri, "already exists there")).some((text) => text.includes("could not be moved"))).toBe(true);
        const both = await settled(async () => [
          readFileSync(join(root, "bundle", "inside.md"), "utf8"),
          readFileSync(join(root, "dest", "bundle", "other.md"), "utf8"),
        ]);
        expect(both).toEqual(["# Bundle from the source\n", "# Bundle already there\n"]);

        await expandRow(tauri, "dest");
        const rows = await settled(() => treeRows(tauri));
        expect(rows).toEqual(["bundle", "dest", "dest/bundle"]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

describe("move-in-tree: a folder into itself", () => {
  base(
    "move-in-tree: the menu offers no Paste into the folder itself or into one inside it",
    { platforms: ["tauri"] },
    async ({ app, screen, tauri }) => {
      const root = newRoot();
      try {
        put(root, "pkg/inside.md", "# Inside pkg\n");
        put(root, "pkg/sub/x.md", "# Inside sub\n");
        await openWorkspace(app, tauri, root, ["pkg"]);
        await cutEntry(tauri, screen, "pkg");
        await expect.poll(() => isCutPending(tauri, "pkg"), { timeout: 10_000 }).toBe(true);

        await expandRow(tauri, "pkg");
        for (const target of ["pkg", "pkg/sub"]) {
          await openRowMenu(tauri, target);
          const menu = screen.getByRole("menu");
          await expect(menu).toBeVisible();
          await expect(menu.getByRole("menuitem", /^Paste/)).toHaveCount(0);
          await menu.press("Escape");
          await expect(menu).toBeHidden();
        }
        // Clearing the Cut leaves nothing staged.
        await screen.getByRole("navigation").press("Escape");
        await expect.poll(() => isCutPending(tauri, "pkg"), { timeout: 10_000 }).toBe(false);

        const unchanged = await settled(async () => [
          readFileSync(join(root, "pkg", "inside.md"), "utf8"),
          readFileSync(join(root, "pkg", "sub", "x.md"), "utf8"),
          existsSync(join(root, "pkg", "sub", "pkg")),
        ]);
        expect(unchanged).toEqual(["# Inside pkg\n", "# Inside sub\n", false]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  base(
    "move-in-tree: a folder dragged onto itself or onto one inside it finds no target there, and nothing changes on the disk",
    { platforms: ["tauri"] },
    async ({ app, screen, tauri }) => {
      const root = newRoot();
      try {
        put(root, "pkg/inside.md", "# Inside pkg\n");
        put(root, "pkg/sub/x.md", "# Inside sub\n");
        put(root, "dest/keep.md", "# Keep\n");
        await openWorkspace(app, tauri, root, ["dest", "pkg"]);
        await expandRow(tauri, "pkg");

        await dragRow(tauri, "pkg", "pkg", { noTargetAfter: "dest" });
        await dragRow(tauri, "pkg", "pkg/sub", { noTargetAfter: "dest" });

        const unchanged = await settled(async () => ({
          inside: readFileSync(join(root, "pkg", "inside.md"), "utf8"),
          nested: readFileSync(join(root, "pkg", "sub", "x.md"), "utf8"),
          nestedCopy: existsSync(join(root, "pkg", "sub", "pkg")),
          selfCopy: existsSync(join(root, "pkg", "pkg")),
          movedToTheGoodOne: existsSync(join(root, "dest", "pkg")),
        }));
        expect(unchanged).toEqual({
          inside: "# Inside pkg\n",
          nested: "# Inside sub\n",
          nestedCopy: false,
          selfCopy: false,
          movedToTheGoodOne: false,
        });
        expect(await settled(() => treeRows(tauri))).toEqual(["dest", "pkg", "pkg/inside.md", "pkg/sub"]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
