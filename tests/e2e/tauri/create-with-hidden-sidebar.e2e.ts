// MRK-226 — New File and New Folder with the sidebar hidden.
//
// The name field of a new entry is a row of the file tree. With the sidebar
// hidden the tree is not on the page, so Ctrl+N, Ctrl+Shift+N and the two
// commands of the palette did nothing. They now show the sidebar first.
//
// The collapsed folders, the filter of the tree and reader mode are in
// packages/ui/src/components/create-entry-place.vtest.tsx.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { Screen, TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { settled } from "./support/settled.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "create-with-hidden-sidebar");

interface Folders {
  one: string;
  two: string;
}

const openFolder = (tauri: Tauri, path: string) =>
  tauri.evalJs(
    `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(path)}); 'opened'`,
  );

interface Place {
  /** `workspace:folder` of each name field that takes room on the screen. */
  fields: string[];
  focused: boolean;
}

const place = async (tauri: Tauri): Promise<Place> =>
  JSON.parse(
    String(
      await tauri.evalJs(
        `(() => { const all = Array.from(document.querySelectorAll('.sidebar .tree-create-input')).filter((el) => { const box = el.getBoundingClientRect(); return box.width > 0 && box.height > 0 && box.top >= 0 && box.bottom <= window.innerHeight; }); return JSON.stringify({ fields: all.map((el) => el.closest('.workspace-root-block').querySelector('.workspace-root-name').textContent.trim() + ':' + (el.closest('.tree-item-wrapper')?.querySelector('.tree-item')?.dataset.path ?? '')), focused: all.length === 1 && document.activeElement === all[0] }); })()`,
      ),
    ),
  ) as Place;

const IN_DOCS: Place = { fields: ["folder-two:docs"], focused: true };

const sidebarButton = (screen: Screen) => screen.getByRole("button", /toggle sidebar/i);

/** Runs a command by its exact name in the palette. */
async function runCommand(screen: Screen, name: string): Promise<void> {
  await sidebarButton(screen).press("Control+Shift+p");
  const input = screen.getByPlaceholder("Type a command…");
  await expect(input).toBeVisible();
  await input.fill(name);
  const option = screen.getByRole("option", { name: new RegExp(`^${name}`) });
  await expect(option).toBeVisible();
  await option.press("Enter");
  await expect(input).toBeHidden();
}

const test = base.extend<{ folders: Folders }>({
  // Two folders are open, `docs/page.md` of the second one is the open
  // document, and the sidebar is hidden.
  folders: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    const folders = { one: join(root, "folder-one"), two: join(root, "folder-two") };
    try {
      mkdirSync(folders.one);
      writeFileSync(join(folders.one, "first.md"), "# First\n");
      mkdirSync(join(folders.two, "docs"), { recursive: true });
      writeFileSync(join(folders.two, "docs", "page.md"), "# Page of the docs\n");
      await app.clearState();
      await openFolder(tauri, folders.one);
      await openFolder(tauri, folders.two);
      const tree = screen.getByRole("navigation");
      await tree.getByText("docs", { exact: true }).doubleTap();
      await tree.getByText("page.md", { exact: true }).tap();
      await expect(screen.getByRole("heading", "Page of the docs")).toBeVisible();
      await sidebarButton(screen).tap();
      await expect(tree).toBeHidden();
      await use(folders);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

describe("create-rename-delete-in-tree: a new entry with the sidebar hidden", () => {
  test(
    "create-rename-delete-in-tree: Ctrl+N shows the sidebar and creates the named file",
    { platforms: ["tauri"] },
    async ({ screen, tauri, folders }) => {
      await sidebarButton(screen).press("Control+n");
      await expect.poll(() => place(tauri), { timeout: 10_000 }).toEqual(IN_DOCS);
      // The focus stays there once the row stops asking for it.
      expect(await settled(() => place(tauri))).toEqual(IN_DOCS);

      const field = screen.getByPlaceholder("name.md");
      await field.fill("idea.md");
      await field.press("Enter");
      await expect.poll(() => existsSync(join(folders.two, "docs", "idea.md")), { timeout: 10_000 }).toBe(true);
      await expect(screen.getByRole("navigation").getByText("idea.md", { exact: true })).toBeVisible();
      expect(readdirSync(folders.one)).toEqual(["first.md"]);
    },
  );

  test(
    "create-rename-delete-in-tree: Ctrl+Shift+N shows the sidebar, and Escape leaves it there",
    { platforms: ["tauri"] },
    async ({ screen, tauri, folders }) => {
      await sidebarButton(screen).press("Control+Shift+n");
      await expect.poll(() => place(tauri), { timeout: 10_000 }).toEqual(IN_DOCS);

      const field = screen.getByPlaceholder("folder", { exact: true });
      await field.press("Escape");
      await expect(field).toBeHidden();
      await expect(screen.getByRole("navigation")).toBeVisible();
      expect(readdirSync(join(folders.two, "docs"))).toEqual(["page.md"]);
    },
  );

  test(
    "create-rename-delete-in-tree: New File and New Folder of the palette show the sidebar",
    { platforms: ["tauri"] },
    async ({ screen, tauri, folders }) => {
      await runCommand(screen, "New File");
      await expect.poll(() => place(tauri), { timeout: 10_000 }).toEqual(IN_DOCS);
      expect(await settled(() => place(tauri))).toEqual(IN_DOCS);
      const name = screen.getByPlaceholder("name.md");
      await name.press("Escape");
      await expect(name).toBeHidden();

      const tree = screen.getByRole("navigation");
      await sidebarButton(screen).tap();
      await expect(tree).toBeHidden();
      await runCommand(screen, "New Folder");
      await expect.poll(() => place(tauri), { timeout: 10_000 }).toEqual(IN_DOCS);
      const folder = screen.getByPlaceholder("folder", { exact: true });
      await folder.fill("drafts");
      await folder.press("Enter");
      const created = join(folders.two, "docs", "drafts");
      await expect.poll(() => existsSync(created) && statSync(created).isDirectory(), { timeout: 10_000 }).toBe(true);
    },
  );
});
