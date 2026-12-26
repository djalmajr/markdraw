// MRK-206 — References follows the text that was saved.
//
// Only the real app shows that the system tells about a file that no tab shows,
// and that the list on the screen changes with no other action. The order of the
// reads and of the saves, and how many files are read, are in
// apps/desktop/src/lib/workspace-indices.test.ts.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";

type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TestFixtures & TauriFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "references-follow-the-save");
const LINK = "See [notes](notes.md).";

const test = base.extend<{ root: string }>({
  root: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    writeFileSync(join(root, "README.md"), "start");
    writeFileSync(join(root, "notes.md"), "# Notes\n");
    writeFileSync(join(root, "far.md"), "far\n");
    try {
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByRole("navigation").getByText("notes.md")).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

/** What the References tab shows: the paths of the list, or null when the tab is
 *  not on the screen. */
const references = async (tauri: Tauri) =>
  JSON.parse(String(await tauri.evalJs(`(() => {
    const pane = document.querySelector('.toc-panel-pane[data-pane="backlinks"]');
    if (!pane || pane.hidden || pane.getBoundingClientRect().width === 0) return 'null';
    return JSON.stringify([...pane.querySelectorAll('.backlinks-link')].map((link) => link.title));
  })()`))) as string[] | null;

/** Replaces the text of the editor, as a person who selects it all and types. */
const replaceText = async (tauri: Tauri, text: string) =>
  expect(
    await tauri.evalJs(`(() => {
      document.querySelector('.cm-content').focus();
      document.execCommand('selectAll');
      return document.execCommand('insertText', false, ${JSON.stringify(text)});
    })()`),
  ).toBe(true);

describe("outline-and-references-panel: References follows the save (MRK-206)", () => {
  test(
    "outline-and-references-panel: a link that is saved, and one of another program, come and go with no other action",
    { platforms: ["tauri"] },
    async ({ screen, tauri, root }) => {
      const tree = screen.getByRole("navigation");
      const readme = join(root, "README.md");
      const onDisk = () => readFileSync(readme, "utf8");

      await tree.getByText("notes.md").doubleTap();
      await expect(screen.getByRole("heading", "Notes")).toBeVisible();
      // By its class: every row of the tree has a button of the same name.
      await tauri.evalJs(
        `(() => { const b = document.querySelector('.rp-strip .rp-icon-btn[aria-label="More options"]'); if (!(b instanceof HTMLElement)) throw new Error('More options of the right panel not found'); b.click(); return 'clicked'; })()`,
      );
      await screen.getByRole("menuitem", /references/i).tap();
      await expect.poll(() => references(tauri), { timeout: 10_000 }).toEqual([]);

      await tree.getByText("README.md").doubleTap();
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
      await screen.getByRole("tab", "Edit").tap();
      await expect
        .poll(() => tauri.evalJs(`(() => document.querySelector('.cm-content')?.textContent ?? '')()`), { timeout: 10_000 })
        .toBe("start");
      await replaceText(tauri, LINK);
      // Autosave waits 1 s after the last key.
      await expect.poll(onDisk, { timeout: 10_000 }).toBe(LINK);

      await tree.getByText("notes.md").tap();
      await expect.poll(() => references(tauri), { timeout: 10_000 }).toEqual(["README.md"]);

      // Nothing is touched in the app from here: the system tells the change.
      writeFileSync(join(root, "far.md"), `${LINK}\n`);
      await expect.poll(async () => (await references(tauri))?.toSorted(), { timeout: 10_000 }).toEqual(["README.md", "far.md"]);
      writeFileSync(join(root, "far.md"), "far\n");
      await expect.poll(() => references(tauri), { timeout: 10_000 }).toEqual(["README.md"]);

      await tree.getByText("README.md").tap();
      await expect
        .poll(() => tauri.evalJs(`(() => document.querySelector('.cm-content')?.textContent ?? '')()`), { timeout: 10_000 })
        .toBe(LINK);
      await replaceText(tauri, "nothing");
      await expect.poll(onDisk, { timeout: 10_000 }).toBe("nothing");
      await tree.getByText("notes.md").tap();
      await expect.poll(() => references(tauri), { timeout: 10_000 }).toEqual([]);
    },
  );
});
