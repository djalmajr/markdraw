// MRK-278 — text typed in a file while its folder is closing.
//
// The close waits for the list of folders to reach the backend, and the tree is
// still there: a file opened and typed in at that moment keeps its tab, because
// its text is nowhere else. The tab showed an empty pane after another tab, and
// the autosave did not go on when the folder opened again. The other cases (a
// file that changed meanwhile, the question of a close, Quit, two panes) are in
// the mounted app, packages/ui/src/composables/desktop-draft-without-folder.vtest.ts.
import { cpSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { typeWhileFolderCloses } from "./support/ask-while-typing.ts";
import { settled } from "./support/settled.ts";
import { openWorkspaceMenu } from "./support/workspace-menu.ts";

type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TestFixtures & TauriFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const SAMPLE = join(PROJECT_ROOT, "apps/desktop/e2e/fixtures/sample-workspace");

const openFolder = (tauri: Tauri, root: string) => tauri.evalJs(
  `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
);

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    const root = join(PROJECT_ROOT, ".tmp", "e2e", `mrk278-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
    cpSync(SAMPLE, root, { recursive: true });
    try {
      await app.clearState();
      await openFolder(tauri, root);
      await expect(screen.getByText("notes.md")).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

/** The folders in the tree, the tab in use, and the text of the editor on the
 *  screen; null when there is none. */
const readApp = async (tauri: Tauri) => JSON.parse(String(await tauri.evalJs(
  `(() => {
    const visible = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible';
    const editor = [...document.querySelectorAll('[data-pane-index="0"] .cm-content')].find(visible);
    return JSON.stringify({
      folders: document.querySelectorAll('.workspace-root-header').length,
      tab: document.querySelector('[data-pane-index="0"] .tab-bar-item-active .tab-bar-item-name')?.textContent ?? null,
      hasTyped: editor ? editor.textContent.includes('mrk278') : null,
    });
  })()`,
))) as { folders: number; tab: string | null; hasTyped: boolean | null };

/** Uses the tab with this name in the only pane. */
const useTab = (tauri: Tauri, name: string) => tauri.evalJs(
  `(() => {
    const tab = [...document.querySelectorAll('[data-pane-index="0"] .tab-bar-item')].find((el) => el.querySelector('.tab-bar-item-name').textContent === ${JSON.stringify(name)});
    if (!tab) throw new Error('no tab ' + ${JSON.stringify(name)});
    tab.click();
    return 'used';
  })()`,
);

describe("unsaved text after its folder closed (MRK-278)", () => {
  test(
    "edit-save-document: the text stays with its tab, Ctrl+S writes it, and the autosave goes on when the folder opens again",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      const file = join(wsRoot, "notes.md");
      const before = readFileSync(file, "utf8");
      const nav = screen.getByRole("navigation");
      // A draft is the other tab: it stays when the folder closes.
      await nav.press("Control+Shift+p");
      const palette = screen.getByPlaceholder("Type a command…");
      await expect(palette).toBeVisible();
      await palette.fill("New Scratch: Markdown");
      await screen.getByRole("option", { name: /New Scratch: Markdown/ }).tap();
      await expect(palette).toBeHidden();
      await expect.poll(async () => (await readApp(tauri)).tab, { timeout: 10_000 }).toMatch(/^Untitled-\d+\.md$/);
      const draft = (await readApp(tauri)).tab!;

      await openWorkspaceMenu(screen, tauri);
      await expect(screen.getByRole("menuitem", "Close Workspace")).toBeVisible();
      await typeWhileFolderCloses(tauri, "notes.md", "mrk278");
      const closed = { folders: 0, tab: "notes.md", hasTyped: true };
      expect(await settled(() => readApp(tauri))).toEqual(closed);

      await useTab(tauri, draft);
      await expect.poll(async () => (await readApp(tauri)).tab, { timeout: 10_000 }).toBe(draft);
      await useTab(tauri, "notes.md");
      // Longer than the second of the autosave, which stays out of a closed folder.
      expect(await settled(() => readApp(tauri), { quietMs: 2_000 })).toEqual(closed);
      expect(readFileSync(file, "utf8")).toBe(before);

      const editor = screen.getByRole("textbox").filter({ hasText: "mrk278" });
      await editor.press("Control+s");
      await expect.poll(() => readFileSync(file, "utf8").includes("mrk278"), { timeout: 10_000 }).toBe(true);

      await editor.pressSequentially("again");
      expect(await settled(() => Promise.resolve(readFileSync(file, "utf8").includes("again")), { quietMs: 2_000 })).toBe(false);
      await openFolder(tauri, wsRoot);
      await expect.poll(() => readFileSync(file, "utf8").includes("again"), { timeout: 10_000 }).toBe(true);
      expect(await readApp(tauri)).toEqual({ ...closed, folders: 1 });
    },
  );
});
