// MRK-378, MRK-365, MRK-409: References follows the includes the preview follows
// (an attribute of the document, a table cell, a one-line condition, and
// the Markdown comment form only), and two rows with the same name show
// the folder they are in. Written, not run by the slice: the orchestrator
// runs the Tauri e2e serially.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";

type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TestFixtures & TauriFixtures, WorkerFixtures>;

const TMP_BASE = join(fileURLToPath(new URL(".", import.meta.url)), "../../..", ".tmp", "references-includes-e2e");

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

/** The titles of the References rows, scoped to the backlinks pane. */
const references = async (tauri: Tauri) =>
  JSON.parse(String(await tauri.evalJs(`(() => {
    const pane = document.querySelector('.toc-panel-pane[data-pane="backlinks"]');
    if (!pane || pane.hidden || pane.getBoundingClientRect().width === 0) return 'null';
    return JSON.stringify([...pane.querySelectorAll('.backlinks-link')].map((link) => link.title));
  })()`))) as string[] | null;

const clickRow = (tauri: Tauri, root: string, path: string) =>
  tauri.evalJs(`(() => {
    const row = [...document.querySelectorAll('nav.file-tree .tree-item')].find((el) => el.dataset.rootId === ${JSON.stringify(root)} && el.dataset.path === ${JSON.stringify(path)});
    if (!row) throw new Error('no such row in the tree');
    row.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    return 'clicked';
  })()`);

async function openReferences(tauri: Tauri) {
  await tauri.evalJs(
    `(() => { const b = document.querySelector('.rp-strip .rp-icon-btn[aria-label="More options"]'); if (!(b instanceof HTMLElement)) throw new Error('More options of the right panel not found'); b.click(); return 'clicked'; })()`,
  );
}

describe("outline-and-references-panel: includes the preview follows", () => {
  test(
    "outline-and-references-panel: an attribute, a table cell and a one-line condition count; include:: in Markdown does not",
    { platforms: ["tauri"] },
    async ({ screen, tauri, top }) => {
      writeFileSync(join(top, "notes.adoc"), "= Notes\n");
      writeFileSync(join(top, "notes.md"), "# Notes\n");
      writeFileSync(join(top, "attr.adoc"), ":partials: .\n\ninclude::{partials}/notes.adoc[]\n");
      writeFileSync(join(top, "cell.adoc"), "|===\na|include::notes.adoc[]\n|===\n");
      writeFileSync(join(top, "cond.adoc"), ":yes: 1\n\nifdef::yes[include::notes.adoc[]]\n");
      writeFileSync(join(top, "via-md.md"), "<!-- include: notes.md -->\n");
      writeFileSync(join(top, "not-a-ref.md"), "include::notes.adoc[]\n");
      await openFolder(tauri, top);

      await clickRow(tauri, top, "notes.adoc");
      await expect(screen.getByRole("heading", "Notes")).toBeVisible();
      await openReferences(tauri);
      await screen.getByRole("menuitem", /references/i).tap();
      await expect.poll(() => references(tauri), { timeout: 10_000 })
        .toEqual(["attr.adoc", "cell.adoc", "cond.adoc"].toSorted());

      await clickRow(tauri, top, "notes.md");
      await expect(screen.getByRole("heading", "Notes")).toBeVisible();
      await expect.poll(() => references(tauri), { timeout: 10_000 }).toEqual(["via-md.md"]);
    },
  );

  test(
    "outline-and-references-panel: two rows with the same name show the folder inside the open folder",
    { platforms: ["tauri"] },
    async ({ screen, tauri, top }) => {
      mkdirSync(join(top, "docs"), { recursive: true });
      writeFileSync(join(top, "notes.md"), "# Notes\n");
      writeFileSync(join(top, "source.md"), "# Root source\n\n[n](notes.md)\n");
      writeFileSync(join(top, "docs", "source.md"), "# Docs source\n\n[n](../notes.md)\n");
      await openFolder(tauri, top);

      await clickRow(tauri, top, "notes.md");
      await expect(screen.getByRole("heading", "Notes")).toBeVisible();
      await openReferences(tauri);
      await screen.getByRole("menuitem", /references/i).tap();
      await expect.poll(() => references(tauri), { timeout: 10_000 })
        .toEqual(["docs/source.md", "source.md"].toSorted());
      await tauri.evalJs(`(() => { const link = document.querySelector('.toc-panel-pane[data-pane="backlinks"] .backlinks-link[title="docs/source.md"]'); if (!link) throw new Error('no docs/source.md row'); link.click(); return 'clicked'; })()`);
      await expect(screen.getByRole("heading", "Docs source")).toBeVisible();
      await clickRow(tauri, top, "notes.md");
      await tauri.evalJs(`(() => { const link = document.querySelector('.toc-panel-pane[data-pane="backlinks"] .backlinks-link[title="source.md"]'); if (!link) throw new Error('no source.md row'); link.click(); return 'clicked'; })()`);
      await expect(screen.getByRole("heading", "Root source")).toBeVisible();
    },
  );

  test(
    "outline-and-references-panel: two open folders of the same name are told apart by the folder above them",
    { platforms: ["tauri"] },
    async ({ screen, tauri, top }) => {
      const target = join(top, "target");
      mkdirSync(target);
      writeFileSync(join(target, "notes.md"), "# Notes\n");
      await openFolder(tauri, target);
      for (const above of ["east", "west"]) {
        const folder = join(top, above, "one");
        mkdirSync(folder, { recursive: true });
        writeFileSync(join(folder, "source.md"), `# From ${above}\n\n[n](notes.md)\n`);
        await openFolder(tauri, folder);
      }

      await clickRow(tauri, target, "notes.md");
      await expect(screen.getByRole("heading", "Notes")).toBeVisible();
      await openReferences(tauri);
      await screen.getByRole("menuitem", /references/i).tap();
      await expect.poll(async () => (await references(tauri))?.toSorted(), { timeout: 10_000 })
        .toEqual(["east/one/source.md", "west/one/source.md"]);
      await tauri.evalJs(`document.querySelector('.toc-panel-pane[data-pane="backlinks"] .backlinks-link[title="west/one/source.md"]').click(); 'clicked'`);
      await expect(screen.getByRole("heading", "From west")).toBeVisible();
    },
  );
});
