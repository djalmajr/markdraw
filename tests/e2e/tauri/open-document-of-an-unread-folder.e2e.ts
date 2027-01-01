// A document of a folder the tree does not read (an ignored directory) counts
// while a tab has it: its title is in "Go to Symbol in Workspace" and its link
// is in the References of the other document, also after the folder hides
// again; a change that another program makes to it is followed when the
// document is the one in front; and closing the tab takes its part away.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { Screen, TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { expandRow, openFolder } from "./support/tree.ts";

const base = baseTest as unknown as TestAPI<TestFixtures & TauriFixtures, WorkerFixtures>;
const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "open-document-of-an-unread-folder");

const test = base.extend<{ root: string }>({
  root: async ({ app, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    try {
      writeFileSync(join(root, "top.md"), "# Top\n");
      writeFileSync(join(root, ".gitignore"), "ignored/\n");
      mkdirSync(join(root, "ignored"), { recursive: true });
      writeFileSync(join(root, "ignored", "inside.md"), "# Inside\n\n[t](../top.md)\n");
      await app.clearState();
      await openFolder(tauri, root);
      await expect(String(await tauri.evalJs(`String(document.querySelector('nav.file-tree .tree-item[data-path="top.md"]') !== null)`))).toBe("true");
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

/** "Respect .gitignore" is on when the app starts. */
async function toggleRespectGitignore(screen: Screen): Promise<void> {
  await screen.getByRole("button", "Tree options").tap();
  await screen.getByRole("menuitemcheckbox", "Respect .gitignore").tap();
  await screen.getByRole("menu").press("Escape");
}

/** The titles the workspace-symbol palette answers, top row first. */
async function symbolRows(tauri: TauriFixtures["tauri"]): Promise<string[]> {
  return JSON.parse(String(await tauri.evalJs(`(() => JSON.stringify([
    ...document.querySelectorAll('.quick-open-panel [role="option"] .quick-open-row-name'),
  ].map((row) => row.textContent.trim())))()`))) as string[];
}

async function openSymbolPalette(screen: Screen, tauri: TauriFixtures["tauri"]): Promise<void> {
  // From the palette of commands: the harness has no Alt, which its own keys need.
  await tauri.press("Control+Shift+p");
  const command = screen.getByPlaceholder("Type a command…");
  await command.fill("Go to Symbol in Workspace");
  await expect(screen.getByRole("option")).toHaveCount(1);
  await command.press("Enter");
  await expect(screen.getByRole("dialog", "Type a heading or file…")).toBeVisible();
}

/** The paths of the References tab, or null when it is not on the screen. */
const references = async (tauri: TauriFixtures["tauri"]) =>
  JSON.parse(String(await tauri.evalJs(`(() => {
    const pane = document.querySelector('.toc-panel-pane[data-pane="backlinks"]');
    if (!pane || pane.hidden || pane.getBoundingClientRect().width === 0) return 'null';
    return JSON.stringify([...pane.querySelectorAll('.backlinks-link')].map((link) => link.title));
  })()`))) as string[] | null;

/** Goes to the tab of this file, or closes it. */
const onTab = (tauri: TauriFixtures["tauri"], id: string, part: ".tab-bar-item" | ".tab-bar-item-close") =>
  tauri.evalJs(`(() => {
    const found = [...document.querySelectorAll('[data-tab-id]')].find((tab) => tab.dataset.tabId === ${JSON.stringify(id)})?.querySelector('${part}');
    if (!found) throw new Error('no such tab');
    found.click();
    return 'clicked';
  })()`);

describe("a document open of a folder the tree does not read", () => {
  test(
    "open-document-of-an-unread-folder: the tab gives its title and its link, follows the disk, and the close takes them away",
    { platforms: ["tauri"] },
    async ({ root, screen, tauri }) => {
      const nav = screen.getByRole("navigation");
      await expect(nav.getByText("ignored", { exact: true })).toBeHidden();

      // With nothing but the tree: the document of the ignored folder is in no list.
      await screen.getByRole("navigation").getByText("top.md").doubleTap();
      // By its class: every row of the tree has a button of the same name.
      await tauri.evalJs(`(() => { document.querySelector('.rp-strip .rp-icon-btn[aria-label="More options"]').click(); return 'clicked'; })()`);
      await screen.getByRole("menuitem", /references/i).tap();
      await expect.poll(() => references(tauri), { timeout: 10_000 }).toEqual([]);
      await openSymbolPalette(screen, tauri);
      await expect.poll(() => symbolRows(tauri), { timeout: 10_000 }).toEqual(["# Top"]);
      await tauri.press("Escape");

      // The folder shows once (gitignore off), the document opens, and the
      // folder hides again: the tree stops listing it while the tab has it.
      await toggleRespectGitignore(screen);
      await expandRow(tauri, "ignored");
      await nav.getByText("inside.md", { exact: true }).doubleTap();
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
      await toggleRespectGitignore(screen);
      await expect(nav.getByText("inside.md", { exact: true })).toBeHidden();

      // The tab keeps its part in the lists, after the ones of the tree.
      await openSymbolPalette(screen, tauri);
      await expect.poll(() => symbolRows(tauri), { timeout: 10_000 }).toEqual(["# Top", "# Inside"]);
      await tauri.press("Escape");

      // Another program changes it while it is the document in front.
      writeFileSync(join(root, "ignored", "inside.md"), "# Inside, changed\n\n[t](../top.md)\n");
      await openSymbolPalette(screen, tauri);
      await expect.poll(() => symbolRows(tauri), { timeout: 10_000 }).toEqual(["# Top", "# Inside, changed"]);
      await tauri.press("Escape");

      // Its link counts in the references of the document it points at.
      await onTab(tauri, `${root}::top.md`, ".tab-bar-item");
      await expect.poll(() => references(tauri), { timeout: 10_000 }).toEqual(["ignored/inside.md"]);

      // The last tab closes: its part leaves the lists.
      await onTab(tauri, `${root}::ignored/inside.md`, ".tab-bar-item-close");
      await expect.poll(() => references(tauri), { timeout: 10_000 }).toEqual([]);
      await openSymbolPalette(screen, tauri);
      await expect.poll(() => symbolRows(tauri), { timeout: 10_000 }).toEqual(["# Top"]);
      await tauri.press("Escape");
    },
  );
});
