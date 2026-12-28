// MRK-344, MRK-346: a link to a folder, of a document or of a reply, leads to its
// place in the tree; one that leaves the open folder asks first. Only the real app
// has the disk that decides where a link leads, and a tree that scrolls. Unit
// proof: packages/ui/src/components/desktop-folder-link.vtest.tsx.
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { settled } from "./support/settled.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..");
/** The links of the document, by their text. */
const LINKS = {
  "to deep": "zoo/Meus%20textos/",
  "to hidden": ".private/",
  "to the top": "./",
  "to a folder outside": "shortcut/",
  "to a file outside": "../outside/plan.md",
  "to a file by a link": "plan.md",
  "to nothing": "nothing/",
};

interface Places {
  vault: string;
  outside: string;
}
const test = base.extend<{ places: Places }>({
  places: async ({ app, screen, tauri }, use) => {
    const parent = join(PROJECT_ROOT, ".tmp", "e2e", `folder-link-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
    const write = (path: string, text: string) => {
      mkdirSync(join(parent, path, ".."), { recursive: true });
      writeFileSync(join(parent, path), text);
    };
    try {
      const links = Object.entries(LINKS).map(([text, href]) => `[${text}](${href})`).join("\n\n");
      write("vault/index.md", `# The start\n\n${links}\n`);
      // Enough rows for the folder to start below the end of the side bar.
      for (let i = 10; i < 90; i++) write(`vault/folder-${i}/note.md`, "# Note\n");
      write("vault/zoo/Meus textos/end.md", "# End\n");
      write("vault/.private/key.md", "# Key\n");
      write("outside/more/deep.md", "# Deep\n");
      write("outside/plan.md", "# The plan outside\n");
      symlinkSync(join(parent, "outside", "more"), join(parent, "vault", "shortcut"), "dir");
      symlinkSync(join(parent, "outside", "plan.md"), join(parent, "vault", "plan.md"));
      const places = { vault: join(realpathSync(parent), "vault"), outside: join(realpathSync(parent), "outside") };
      await app.clearState();
      await tauri.evalJs(
        `(async () => { await window.__DEV__.openFolder(${JSON.stringify(places.vault)}); return 'opened'; })()`,
      );
      await screen.getByRole("navigation").getByText("index.md", { exact: true }).tap();
      await expect(screen.getByRole("heading", "The start")).toBeVisible();
      await use(places);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  },
});

/** The open folders, the tabs and the title of the document on the screen. */
const opened = async (tauri: Tauri) =>
  JSON.parse(String(await tauri.evalJs(`(() => {
    const texts = (selector) => Array.from(document.querySelectorAll(selector), (el) => el.textContent.trim());
    return JSON.stringify({ folders: texts('.workspace-root-name'), tabs: texts('.tab-bar-item-name'), title: texts('.content h1') });
  })()`))) as { folders: string[]; tabs: string[]; title: string[] };

/** The current row of the tree, if it is open, and if it is all in view. */
const current = async (tauri: Tauri) =>
  JSON.parse(String(await tauri.evalJs(`(() => {
    const row = document.querySelector('nav.file-tree .tree-item.focused, nav.file-tree .workspace-root-active');
    if (!row) return 'null';
    const box = row.getBoundingClientRect(), tree = document.querySelector('nav.file-tree').getBoundingClientRect();
    return JSON.stringify({ path: row.dataset.path ?? '', open: row.dataset.expanded === 'true', inView: box.top >= tree.top && box.bottom <= Math.min(tree.bottom, innerHeight) });
  })()`))) as { path: string; open: boolean; inView: boolean } | null;

describe("open-file-from-tree: a link to a folder", () => {
  test(
    "open-file-from-tree: a link of a document leads to the folder in the tree, by click and by Enter, also with the side bar closed",
    { platforms: ["tauri"] },
    async ({ screen, tauri, places }) => {
      void places;
      const before = await settled(() => opened(tauri));
      const deep = { path: "zoo/Meus textos", open: true, inView: true };

      await screen.getByRole("link", "to deep").tap();
      await expect.poll(() => current(tauri), { timeout: 10_000 }).toEqual(deep);
      await screen.getByRole("link", "to the top").press("Enter");
      await expect.poll(async () => (await current(tauri))?.path, { timeout: 10_000 }).toBe("");

      await screen.getByRole("button", "Toggle sidebar").tap();
      await expect.poll(() => current(tauri), { timeout: 10_000 }).toBeNull();
      await screen.getByRole("link", "to deep").press("Enter");
      await expect.poll(() => current(tauri), { timeout: 10_000 }).toEqual(deep);
      expect(await settled(() => opened(tauri))).toEqual(before);
      expect(await settled(() => current(tauri))).toEqual(deep);
    },
  );

  test(
    "open-file-from-tree: a hidden folder is told, one that is not there is not found, and one outside asks",
    { platforms: ["tauri"] },
    async ({ screen, tauri, places }) => {
      // Hidden folders are shown or not, by the preference of the app.
      const shown = String(await tauri.evalJs(
        `(() => String(!!document.querySelector('nav.file-tree .tree-item[data-path=".private"]')))()`,
      )) === "true";
      if (shown) {
        await screen.getByRole("button", "Tree options").tap();
        await screen.getByRole("menuitemcheckbox", "Show Hidden").tap();
        await tauri.press("Escape");
        await expect(screen.getByRole("navigation").getByText(".private", { exact: true })).toHaveCount(0);
      }
      const before = await settled(() => opened(tauri));
      const row = await current(tauri);
      const question = screen.getByRole("alertdialog");

      await screen.getByRole("link", "to hidden").tap();
      await expect(screen.getByText("The folder “.private” is hidden in the list.").first()).toBeVisible();
      await screen.getByRole("link", "to nothing").tap();
      await expect(screen.getByText("File not found").first()).toBeVisible();
      await expect(question).toHaveCount(0);
      expect(await settled(() => opened(tauri))).toEqual(before);
      expect((await current(tauri))?.path).toBe(row?.path);

      await screen.getByRole("link", "to a folder outside").tap();
      await expect(question.getByText("Open a folder outside your folders?")).toBeVisible();
      await expect(question.getByText(join(places.outside, "more"), { exact: false })).toBeVisible();
      await question.getByRole("button", "Cancel").tap();
      await expect(question).toBeHidden();
      expect(await settled(() => opened(tauri))).toEqual(before);

      await screen.getByRole("link", "to a folder outside").tap();
      await question.getByRole("button", "Open").tap();
      await expect.poll(() => opened(tauri), { timeout: 10_000 }).toEqual({ ...before, folders: [...before.folders, "more"] });

    },
  );

  test(
    "open-file-from-tree: a file whose path leaves the open folder asks, and one by a link in the disk opens at once",
    { platforms: ["tauri"] },
    async ({ screen, tauri, places }) => {
      const before = await settled(() => opened(tauri));
      const question = screen.getByRole("alertdialog");
      await screen.getByRole("link", "to a file outside").tap();
      await expect(question.getByText("Open a file outside your folders?")).toBeVisible();
      await expect(question.getByText(join(places.outside, "plan.md"), { exact: false })).toBeVisible();
      await question.getByRole("button", "Cancel").tap();
      await expect(question).toBeHidden();
      expect(await settled(() => opened(tauri))).toEqual(before);

      await screen.getByRole("link", "to a file outside").tap();
      await question.getByRole("button", "Open").tap();
      await expect(screen.getByRole("heading", "The plan outside")).toBeVisible();
      expect((await settled(() => opened(tauri))).folders).toEqual(before.folders);

      await screen.getByRole("navigation").getByText("index.md", { exact: true }).tap();
      await expect(screen.getByRole("heading", "The start")).toBeVisible();
      await screen.getByRole("link", "to a file by a link").tap();
      await expect(screen.getByRole("heading", "The plan outside")).toBeVisible();
      await expect(question).toHaveCount(0);
    },
  );

  test(
    "ai-send-and-reply: a link of a reply to a folder inside the open one leads to it in the tree",
    { platforms: ["tauri"] },
    async ({ screen, tauri, places }) => {
      void places;
      const before = await settled(() => opened(tauri));
      const field = screen.getByPlaceholder(/ask about|ask anything/i);
      // The mock answers with the name of a tool that it does not find: it has no space.
      await field.fill("#mock-tool [the-zoo](zoo/) {}");
      await field.press("Enter");
      await expect(screen.getByRole("link", "the-zoo")).toBeVisible();
      await expect(screen.getByRole("button", "Send")).toBeVisible();
      await screen.getByRole("link", "the-zoo").tap();
      await expect.poll(() => current(tauri), { timeout: 10_000 }).toEqual({ path: "zoo", open: true, inView: true });
      expect(await settled(() => opened(tauri))).toEqual(before);
    },
  );
});
