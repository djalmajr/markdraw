// MRK-217 — a name that is refused stays in its field, with the reason.
//
// The refusals come from the real disk or from the check of names. The tests read
// the files on disk, and measure what happy-dom cannot: the reason takes its own
// room, inside the sidebar, and a click on the row under it goes to that row. The
// other cases (late answers, places that go away, languages) are in
// packages/ui/src/components/file-tree-name-field.vtest.tsx.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { fileTabs } from "./support/locators.ts";
import { settled } from "./support/settled.ts";
import { openWorkspaceMenu } from "./support/workspace-menu.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "refused-name-stays-in-field");
const FILES = ["alpha.md", "beta.md", "gamma.md"];

const EXISTS = "“beta.md” already exists here. Type another name.";
const INVALID_PATH = "“../beta.md” is not a valid path. Between each / use a name other than “..” and without \\ : * ? \" < > |";
const INVALID_NAME = "“../beta.md” is not a valid name. Use a name other than “..” and without / \\ : * ? \" < > |";

interface Field {
  /** The text of each name field: a new entry, or a row in edit mode. */
  names: string[];
  focused: boolean;
  /** The reason the field points to, null with none. */
  reason: string | null;
  /** The reason is inside the sidebar, under its field and over no row. */
  hasRoom: boolean;
}

const field = async (tauri: Tauri): Promise<Field> =>
  JSON.parse(
    String(
      await tauri.evalJs(`(() => {
        const all = Array.from(document.querySelectorAll('.file-tree .tree-create-input, .file-tree .tree-name-editing'));
        const [el] = all;
        const id = el?.getAttribute('aria-invalid') === 'true' ? el.getAttribute('aria-describedby') : null;
        const note = id && document.getElementById(id)?.querySelector('.tree-name-refusal');
        const box = note && note.getBoundingClientRect();
        const side = document.querySelector('.sidebar').getBoundingClientRect();
        const rows = Array.from(document.querySelectorAll('.file-tree .tree-item')).map((row) => row.getBoundingClientRect());
        return JSON.stringify({
          names: all.map((one) => one.value ?? one.textContent),
          focused: all.length === 1 && document.activeElement === el,
          reason: note ? note.textContent : null,
          hasRoom: !!box && box.height > 0 && box.left >= side.left && box.right <= side.right
            && box.top >= el.getBoundingClientRect().bottom - 1
            && rows.every((row) => row.bottom <= box.top + 1 || row.top >= box.bottom - 1),
        });
      })()`),
    ),
  ) as Field;

const refused = (name: string, reason: string): Field => ({ names: [name], focused: true, reason, hasRoom: true });
const CLOSED: Field = { names: [], focused: false, reason: null, hasRoom: false };

/** A key in the name being edited. The engine refuses keys in a contenteditable,
 *  so the event goes to the row that has the focus. */
const pressInName = (tauri: Tauri, key: "Enter" | "Escape") =>
  tauri.evalJs(`(() => {
    const name = document.activeElement;
    if (!name?.matches('.tree-item [contenteditable]')) throw new Error('no name is being edited');
    name.dispatchEvent(new KeyboardEvent('keydown', { key: '${key}', code: '${key}', bubbles: true, cancelable: true }));
    return 'pressed';
  })()`);

const test = base.extend<{ folder: string }>({
  folder: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    try {
      for (const name of FILES) writeFileSync(join(root, name), `# Text of ${name}\n`);
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByRole("navigation").getByText("gamma.md", { exact: true })).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

/** Nothing was created, renamed or written over. */
function expectUntouched(folder: string) {
  expect(readdirSync(folder).toSorted()).toEqual(FILES);
  for (const name of FILES) expect(readFileSync(join(folder, name), "utf8")).toBe(`# Text of ${name}\n`);
}

describe("create-rename-delete-in-tree: a refused name", () => {
  test(
    "create-rename-delete-in-tree: New File takes a path, keeps a refused one, and opens the file in its new folders",
    { platforms: ["tauri"] },
    async ({ screen, tauri, folder }) => {
      await openWorkspaceMenu(screen, tauri);
      await screen.getByRole("menuitem", "New File").tap();
      const input = screen.getByPlaceholder("name.md");
      await expect(input).toBeVisible();
      await input.fill("beta.md/today.md");
      await input.press("Enter");
      const reason = "A name in “beta.md/today.md” already belongs to a file. Type another path.";
      await expect.poll(() => field(tauri), { timeout: 10_000 }).toEqual(refused("beta.md/today.md", reason));
      expectUntouched(folder);

      await input.fill("notes/week/today.md");
      await input.press("Enter");
      await expect.poll(() => existsSync(join(folder, "notes", "week", "today.md")), { timeout: 10_000 }).toBe(true);
      await expect.poll(() => field(tauri), { timeout: 10_000 }).toEqual(CLOSED);
      await expect(screen.getByRole("navigation").getByText("today.md", { exact: true })).toBeVisible();
      await expect(fileTabs(screen, "today.md")).toHaveCount(1);
      expect(readdirSync(folder).toSorted()).toEqual([...FILES, "notes"]);
    },
  );

  for (const { item, placeholder } of [
    { item: "New File", placeholder: "name.md" },
    { item: "New Folder", placeholder: "folder" },
  ]) {
    test(
      `create-rename-delete-in-tree: ${item} keeps an existing and an invalid name with the reason`,
      { platforms: ["tauri"] },
      async ({ screen, tauri, folder }) => {
        await openWorkspaceMenu(screen, tauri);
        await screen.getByRole("menuitem", item).tap();
        const input = screen.getByPlaceholder(placeholder, { exact: true });
        await expect(input).toBeVisible();
        for (const [name, reason] of [["beta.md", EXISTS], ["../beta.md", INVALID_PATH]] as const) {
          await input.fill(name);
          await expect.poll(() => field(tauri), { timeout: 10_000 }).toMatchObject({ names: [name], reason: null });
          await input.press("Enter");
          await expect.poll(() => field(tauri), { timeout: 10_000 }).toEqual(refused(name, reason));
          expect(await settled(() => field(tauri))).toEqual(refused(name, reason));
        }
        expectUntouched(folder);

        await input.press("Escape");
        await expect.poll(() => field(tauri), { timeout: 10_000 }).toEqual(CLOSED);
        expectUntouched(folder);
      },
    );
  }

  test(
    "create-rename-delete-in-tree: a rename keeps an existing and an invalid name with the reason, then takes a free one",
    { platforms: ["tauri"] },
    async ({ screen, tauri, folder }) => {
      const tree = screen.getByRole("navigation");
      await tree.getByText("alpha.md", { exact: true }).tap();
      await expect(screen.getByRole("heading", "Text of alpha.md")).toBeVisible();
      // The click left the focus in the tree: a name in it takes no key.
      await tree.press("F2");
      let shown = "alpha.md";
      for (const [name, reason] of [["beta.md", EXISTS], ["../beta.md", INVALID_NAME]] as const) {
        // The filter of the tree is a textbox too: the row is the one with the name.
        await tree.getByRole("textbox").filter({ hasText: shown }).fill(name);
        await expect.poll(() => field(tauri), { timeout: 10_000 }).toMatchObject({ names: [name], reason: null });
        await pressInName(tauri, "Enter");
        await expect.poll(() => field(tauri), { timeout: 10_000 }).toEqual(refused(name, reason));
        expect(await settled(() => field(tauri))).toEqual(refused(name, reason));
        shown = name;
      }
      expectUntouched(folder);

      await tree.getByRole("textbox").filter({ hasText: shown }).fill("free.md");
      await pressInName(tauri, "Enter");
      await expect.poll(() => readdirSync(folder).toSorted(), { timeout: 10_000 }).toEqual(["beta.md", "free.md", "gamma.md"]);
      await expect.poll(() => field(tauri), { timeout: 10_000 }).toEqual(CLOSED);
      expect(readFileSync(join(folder, "beta.md"), "utf8")).toBe("# Text of beta.md\n");
    },
  );

  test(
    "create-rename-delete-in-tree: a click under a refused name opens that file, and the name stays",
    { platforms: ["tauri"] },
    async ({ screen, tauri, folder }) => {
      await openWorkspaceMenu(screen, tauri);
      await screen.getByRole("menuitem", "New File").tap();
      const input = screen.getByPlaceholder("name.md");
      await expect(input).toBeVisible();
      await input.fill("../beta.md");
      // Leaving the field refuses the name while the press is still down.
      await screen.getByRole("navigation").getByText("alpha.md", { exact: true }).tap();
      await expect(screen.getByRole("heading", "Text of alpha.md")).toBeVisible();
      expect(await settled(() => field(tauri))).toEqual({ ...refused("../beta.md", INVALID_PATH), focused: false });
      expectUntouched(folder);
    },
  );
});
