// MRK-108 — closing a workspace with unsaved tabs asks first.
//
// "Close All Workspaces" (and each root's "Close Workspace") takes the tabs
// with it; the reopen stack keeps at most 20 tabs, in memory only, so dirty
// edits beyond that are unrecoverable. With a dirty tab the confirmation now
// lists it and offers Save and close / Discard / Cancel (folder.ts
// requestCloseAllRoots / requestCloseRoot; the dialog itself is app.tsx
// confirmUnsavedRootClose over confirmThree).
//
// Making the tab deterministically dirty: the app has no autosave-off
// setting, and autosave writes 1s after the last edit (file-autosave.ts).
// The files are read-only (support/lock-file.ts), so the autosave cannot write
// the character the test types, and the edit stays unsaved with no timing race,
// also in Preview and in the background (MRK-250). The tab-bar dirty
// marker (active tab: live pane buffer vs. last saved content, tab-bar.tsx)
// is waited for right after, proving the app itself sees the tab as unsaved.
//
// Structure follows tree-free-area-menu.e2e.ts (fixtures, __DEV__.openFolder,
// the free-area contextmenu dispatch, waitForDom polling — never a fixed
// sleep; every poll deadline is far above the 1s autosave debounce).
//
// MRK-135 adds the same-named-files test: inside one workspace group the
// description lists each file with its folder (formatUnsavedTabList), never
// a bare repeated name.
//
// MRK-170 adds the clean files of two folders: saving while the close still
// runs must not empty a file. The same rule at the instant the defect needs
// (a tab whose file was not read yet) is in apps/desktop/src/lib/folder.test.ts.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { autosaveGaveUp, pickItem, typeAndAsk } from "./support/ask-while-typing.ts";
import { lockFile, staysUnwritten } from "./support/lock-file.ts";
import { fileTabs } from "./support/locators.ts";
import { settled } from "./support/settled.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const test = baseTest as unknown as TestAPI<
  TauriTestFixtures,
  WorkerFixtures
>;

const PROJECT_ROOT = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "..",
  "..",
  "..",
);
const SAMPLE = join(
  PROJECT_ROOT,
  "apps/desktop/e2e/fixtures/sample-workspace",
);

async function openFolder(
  tauri: TauriFixtures["tauri"],
  root: string,
): Promise<void> {
  await tauri.evalJs(
    `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
  );
}

/** Polls the live DOM until `body` holds true (closes and dialog transitions
 *  are async). Each probe is one short bridge call (the bridge times a call
 *  out at 4.5s, so the loop lives here, not inside the page); the 10s
 *  deadline stays above the 1s autosave debounce. */
async function waitForDom(
  tauri: TauriFixtures["tauri"],
  body: string,
  what: string,
): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if ((await tauri.evalJs(`Boolean(${body})`)) === true) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting: ${what}`);
}

/** The tree's free-area right-click → "Close All Workspaces" (the same path
 *  the free-area menu test drives), then the count dialog's confirm. */
async function closeAllFromFreeArea(
  tauri: TauriFixtures["tauri"],
  screen: TestFixtures["screen"],
  countText: RegExp,
): Promise<void> {
  const countDialog = await askCloseAllFromFreeArea(tauri, screen, countText);
  await countDialog.getByRole("button", /close all/i).tap();
}

/** Page code of the same path, for `typeAndAsk`. */
const CLOSE_ALL = `
  document.querySelector('.file-tree-list').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  ${pickItem("Close All Workspaces")}
  (await until('Close All', () => [...document.querySelectorAll('[role="alertdialog"] button')].find((el) => el.textContent.trim() === 'Close All'))).click();`;

/** The same path up to the count dialog, still waiting for its answer. */
async function askCloseAllFromFreeArea(
  tauri: TauriFixtures["tauri"],
  screen: TestFixtures["screen"],
  countText: RegExp,
) {
  await tauri.evalJs(
    `(() => { const list = document.querySelector('.file-tree-list'); if (!list) throw new Error('.file-tree-list not found'); list.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); return 'menu'; })()`,
  );
  await screen
    .getByRole("menuitem", /close all workspaces/i)
    .tap();
  // The existing count dialog is the first gate (file-tree.tsx
  // handleFreeAreaCloseAll) — unchanged by MRK-108.
  const countDialog = screen.getByRole("alertdialog");
  await expect(countDialog).toBeVisible();
  await expect(countDialog.getByText(countText)).toBeVisible();
  return countDialog;
}

/** Confirms the count dialog and presses the Save shortcut again and again
 *  until the folders leave the tree. It runs inside the page because the close
 *  takes a few milliseconds, less than one call of the test engine. Resolves to
 *  how many presses the app took as Save: it cancels the event of a shortcut it
 *  handles, and ignores the ones pressed before the dialog is answered. */
async function confirmCloseAllWhileSaving(tauri: TauriFixtures["tauri"]): Promise<number> {
  return Number(
    await tauri.evalJs(
      `(async () => {
        const buttons = Array.from(document.querySelectorAll('[role="alertdialog"] button')).filter((el) => el.textContent.trim() === 'Close All');
        if (buttons.length !== 1) throw new Error('expected one Close All button, found ' + buttons.length);
        const mac = navigator.platform.startsWith('Mac');
        let taken = 0;
        const save = () => {
          const event = new KeyboardEvent('keydown', { key: 's', code: 'KeyS', ctrlKey: !mac, metaKey: mac, bubbles: true, cancelable: true });
          if (!document.body.dispatchEvent(event)) taken += 1;
        };
        buttons[0].click();
        for (let i = 0; i < 20; i += 1) { await Promise.resolve(); save(); }
        const deadline = Date.now() + 3000;
        while (document.querySelector('.workspace-root-header') && Date.now() < deadline) {
          save();
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        save();
        return taken;
      })()`,
    ),
  );
}

/** Expands the folder row whose `data-path` is exactly `path` — the row the
 *  production tree renders for that entry (file-tree-item.tsx data-path,
 *  root-relative). The chevron click is the row's own expand handler
 *  (file-tree-item.tsx handleChevronClick); screen text locators cannot
 *  single the row out when the tree also holds a root-level `notes.md`. */
async function expandTreeFolder(
  tauri: TauriFixtures["tauri"],
  path: string,
): Promise<void> {
  await tauri.evalJs(
    `(() => { const el = document.querySelector('.tree-item[data-path=${JSON.stringify(path)}] .tree-chevron'); if (!el) throw new Error('folder row ${path} not found'); el.click(); return 'expanded'; })()`,
  );
}

/** Clicks the tree row whose `data-path` is exactly `path` (single click
 *  opens a file — file-tree-item.tsx handleClick → onSelect). */
async function clickTreeRow(
  tauri: TauriFixtures["tauri"],
  path: string,
): Promise<void> {
  await tauri.evalJs(
    `(() => { const el = document.querySelector('.tree-item[data-path=${JSON.stringify(path)}]'); if (!el) throw new Error('tree row ${path} not found'); el.click(); return 'clicked'; })()`,
  );
}

/** Types one character in a file that `lockFile` made read-only (the header
 *  says why), then taps Preview. */
async function makeTabDirty(
  screen: TestFixtures["screen"],
  editorText: string,
): Promise<void> {
  // Mode tabs stay disabled while the file converts; poll until enabled.
  await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
  await screen.getByRole("tab", "Edit").tap();
  const editor = screen.getByRole("textbox").filter({ hasText: editorText });
  await editor.pressSequentially("x");
  await screen.getByRole("tab", "Preview").tap();
}

describe("close workspace with unsaved tabs (MRK-108)", () => {
  test(
    "Close All lists the dirty tab: Cancel keeps it, repeating and Discarding closes it",
    { platforms: ["tauri"] },
    async ({ app, screen, tauri }) => {
      // A throwaway copy of the sample workspace in the project's .tmp
      // (brief: temporaries live there), removed in finally.
      const wsRoot = join(
        PROJECT_ROOT,
        ".tmp",
        "close-unsaved",
        `e2e-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
      );
      cpSync(SAMPLE, wsRoot, { recursive: true });
      // The baseline the whole test hinges on: Discard must leave the copy
      // on disk exactly as it is.
      const originalNotes = readFileSync(join(wsRoot, "notes.md"), "utf8");
      const unlock = lockFile(join(wsRoot, "notes.md"));
      try {
        await app.clearState();
        await openFolder(tauri, wsRoot);
        await waitForDom(
          tauri,
          `document.querySelectorAll('.workspace-root-header').length >= 1`,
          "the workspace root open",
        );

        // Open notes.md in the editor, type one character and tap Preview. The
        // file is read-only, so the tab stays deterministically unsaved.
        const nav = screen.getByRole("navigation");
        await nav.getByText("notes.md").tap();
        // Mode tabs stay disabled while the file converts; poll until enabled.
        await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
        await screen.getByRole("tab", "Edit").tap();
        const editor = screen
          .getByRole("textbox")
          .filter({ hasText: "Sample notes" });
        await editor.pressSequentially("x");
        await screen.getByRole("tab", "Preview").tap();

        // The edit is unsaved: the file on disk still holds the original text. (The tab-bar dirty dot
        // is not a usable signal here: for the active tab it compares the
        // tab record, which only catches up with the live buffer on a tab
        // switch.) The dialog below is the app's own proof that it sees the
        // tab as unsaved.
        expect(readFileSync(join(wsRoot, "notes.md"), "utf8")).toBe(originalNotes);

        // ── Cancel: the dialog lists the tab; nothing closes ──────────
        await closeAllFromFreeArea(tauri, screen, /1 workspace will be closed/i);

        // MRK-108: the confirmation lists the unsaved tab and offers the
        // three actions. Wait for exactly one dialog holding the file name
        // before scoping locators to it.
        await waitForDom(
          tauri,
          `document.querySelectorAll('[role="alertdialog"]').length === 1 && (document.querySelector('[role="alertdialog"]')?.textContent ?? '').includes('notes.md')`,
          "the unsaved-tabs confirmation listing notes.md",
        );
        const dialog = screen.getByRole("alertdialog");
        await expect(dialog).toBeVisible();
        await expect(dialog.getByText(/notes\.md/)).toBeVisible();
        await expect(dialog.getByRole("heading", /unsaved changes/i)).toBeVisible();
        await expect(dialog.getByRole("button", /save and close/i)).toBeVisible();
        await expect(dialog.getByRole("button", /discard/i)).toBeVisible();
        await expect(dialog.getByRole("button", /cancel/i)).toBeVisible();

        await dialog.getByRole("button", /cancel/i).tap();

        // Cancel closes nothing: the root, the tab and the persisted
        // inventory are all still there.
        await waitForDom(
          tauri,
          `document.querySelector('.workspace-root-header') !== null`,
          "the workspace root still open after Cancel",
        );
        await waitForDom(
          tauri,
          `[...document.querySelectorAll('.tab-bar-item .tab-bar-item-name')].some((el) => el.textContent === 'notes.md')`,
          "the notes.md tab still open after Cancel",
        );
        const inventory = JSON.stringify([{ id: wsRoot, path: wsRoot }]);
        await waitForDom(
          tauri,
          `localStorage.getItem('markdraw-open-roots-v1') === ${JSON.stringify(inventory)}`,
          "the persisted open-roots inventory untouched after Cancel",
        );

        // ── Repeat and Discard: the tab closes without saving ─────────
        await screen.getByRole("tab", "Edit").tap();
        await autosaveGaveUp(tauri);
        unlock();
        await typeAndAsk(tauri, CLOSE_ALL);
        await waitForDom(
          tauri,
          `document.querySelectorAll('[role="alertdialog"]').length === 1 && (document.querySelector('[role="alertdialog"]')?.textContent ?? '').includes('notes.md')`,
          "the unsaved-tabs confirmation again",
        );
        const discardDialog = screen.getByRole("alertdialog");
        await staysUnwritten(join(wsRoot, "notes.md"), unlock, originalNotes);
        await discardDialog.getByRole("button", /discard/i).tap();

        // Discard closes the workspace without writing: tree empty, tab
        // gone, dialog gone, and the persisted inventory is the empty list.
        await waitForDom(
          tauri,
          `!document.querySelector('.workspace-root-header') && !document.querySelector('.tree-item')`,
          "the tree empty after Discard",
        );
        await waitForDom(
          tauri,
          `![...document.querySelectorAll('.tab-bar-item .tab-bar-item-name')].some((el) => el.textContent === 'notes.md')`,
          "the notes.md tab closed after Discard",
        );
        await waitForDom(
          tauri,
          `localStorage.getItem('markdraw-open-roots-v1') === '[]'`,
          "the persisted open-roots inventory empty after Discard",
        );
        // The dialog leaves with a 200 ms exit transition (alert-dialog.tsx),
        // so wait for it to go rather than reading the DOM once.
        await waitForDom(
          tauri,
          `!document.querySelector('[role="alertdialog"]')`,
          "the confirmation dialog closed after Discard",
        );
        // The file on disk was never written: Discard closed the tab
        // without saving — the copy still holds the original content.
        await staysUnwritten(join(wsRoot, "notes.md"), unlock, originalNotes);
      } finally {
        unlock();
        rmSync(wsRoot, { recursive: true, force: true });
      }
    },
  );

  test(
    "Close All tells same-named files of ONE workspace apart: each entry names its folder, Cancel keeps both tabs",
    { platforms: ["tauri"] },
    async ({ app, screen, tauri }) => {
      // A throwaway copy in the project's .tmp, removed in finally. MRK-135
      // needs two same-named files in different folders; the sample has
      // none, so the test creates them in the COPY at start (never the
      // fixture).
      const wsRoot = join(
        PROJECT_ROOT,
        ".tmp",
        "close-unsaved",
        `e2e-mrk135-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
      );
      cpSync(SAMPLE, wsRoot, { recursive: true });
      const dirA = join(wsRoot, "a");
      const dirB = join(wsRoot, "b");
      const fileA = join(dirA, "notes.md");
      const fileB = join(dirB, "notes.md");
      mkdirSync(dirA, { recursive: true });
      mkdirSync(dirB, { recursive: true });
      if (!existsSync(fileA)) writeFileSync(fileA, "# Folder A notes\n", "utf8");
      if (!existsSync(fileB)) writeFileSync(fileB, "# Folder B notes\n", "utf8");
      const originalA = readFileSync(fileA, "utf8");
      const originalB = readFileSync(fileB, "utf8");
      const unlocks = [lockFile(fileA), lockFile(fileB)];
      try {
        await app.clearState();
        await openFolder(tauri, wsRoot);
        await waitForDom(
          tauri,
          `document.querySelectorAll('.workspace-root-header').length >= 1`,
          "the workspace root open",
        );

        // Open a/notes.md and make it dirty: type one character, tap
        // Preview (the file is read-only). The dirty marker is not a
        // usable signal for the ACTIVE tab yet — it compares the tab record,
        // which only catches up with the live buffer on a tab switch
        // (pane-view.tsx activeTabDirty) — so the marker wait below comes
        // after b's tab opens and the switch flushes a's record.
        await expandTreeFolder(tauri, "a");
        await waitForDom(
          tauri,
          `Boolean(document.querySelector('.tree-item[data-path="a/notes.md"]')?.offsetParent)`,
          "folder a expanded with its notes.md row visible",
        );
        await clickTreeRow(tauri, "a/notes.md");
        await waitForDom(
          tauri,
          `[...document.querySelectorAll('.tab-bar-item .tab-bar-item-name')].some((el) => el.textContent === 'notes.md')`,
          "the a/notes.md tab open",
        );
        await makeTabDirty(screen, "Folder A notes");

        // Open b/notes.md the same way. Switching to it flushes a's buffer
        // into a's tab record (create-tab-store.ts activateTab →
        // snapshotActiveTab), so a's dirty marker becomes the stable signal
        // that the app itself sees the first tab as unsaved.
        await expandTreeFolder(tauri, "b");
        await waitForDom(
          tauri,
          `Boolean(document.querySelector('.tree-item[data-path="b/notes.md"]')?.offsetParent)`,
          "folder b expanded with its notes.md row visible",
        );
        await clickTreeRow(tauri, "b/notes.md");
        await waitForDom(
          tauri,
          `document.querySelectorAll('.tab-bar-item').length === 2`,
          "both notes.md tabs open",
        );
        await waitForDom(
          tauri,
          `document.querySelector('.tab-bar-item-dirty') !== null`,
          "the a/notes.md tab dirty after the switch caught up its record",
        );
        await makeTabDirty(screen, "Folder B notes");

        // Neither file was written: the copy still holds both originals.
        expect(readFileSync(fileA, "utf8")).toBe(originalA);
        expect(readFileSync(fileB, "utf8")).toBe(originalB);

        // ── The dialog: two DIFFERENT entries, each naming its folder ──
        // Both texts are typed in the same second as the question. The bar has
        // the tab of a first and the one of b, which is shown now, second.
        const showTab = (index: number) => `document.querySelectorAll('.tab-bar-item')[${index}].click();`;
        await screen.getByRole("tab", "Edit").tap();
        await autosaveGaveUp(tauri);
        await tauri.evalJs(`(() => { ${showTab(0)} return 'shown'; })()`);
        await screen.getByRole("tab", "Edit").tap();
        await autosaveGaveUp(tauri);
        for (const unlock of unlocks) unlock();
        await typeAndAsk(tauri, `${showTab(1)} await type('Folder B notes'); ${CLOSE_ALL}`);
        await waitForDom(
          tauri,
          `document.querySelectorAll('[role="alertdialog"]').length === 1 && (document.querySelector('[role="alertdialog"]')?.textContent ?? '').includes('unsaved')`,
          "the unsaved-tabs confirmation",
        );
        const dialog = screen.getByRole("alertdialog");
        await expect(dialog).toBeVisible();
        await expect(dialog.getByRole("heading", /unsaved changes/i)).toBeVisible();
        // Scoped to the dialog's description: the two entries name their
        // folders and differ. On 616d82d the description reads
        // "notes.md, notes.md" and these fail.
        const description = dialog.getByText(/These tabs have unsaved changes:/);
        await expect(description).toBeVisible();
        const desc = (await description.textContent()) ?? "";
        expect(desc).toContain("notes.md — a");
        expect(desc).toContain("notes.md — b");
        expect(desc).not.toContain("notes.md, notes.md");

        // Locked again: after Cancel the autosave goes on.
        await staysUnwritten(fileA, unlocks[0]!, originalA);
        await staysUnwritten(fileB, unlocks[1]!, originalB);
        for (const path of [fileA, fileB]) lockFile(path);

        // ── Cancel: both tabs stay open ─────────────────────────────
        await dialog.getByRole("button", /cancel/i).tap();
        await waitForDom(
          tauri,
          `!document.querySelector('[role="alertdialog"]')`,
          "the confirmation dialog closed after Cancel",
        );
        await waitForDom(
          tauri,
          `document.querySelector('.workspace-root-header') !== null`,
          "the workspace root still open after Cancel",
        );
        // The tab bar labels the same-named tabs with their parent folder
        // (tab-bar.tsx displayNames), so count the notes.md family rather
        // than one exact name.
        await waitForDom(
          tauri,
          `[...document.querySelectorAll('.tab-bar-item .tab-bar-item-name')].filter((el) => (el.textContent ?? '').startsWith('notes.md')).length === 2`,
          "both notes.md tabs still open after Cancel",
        );
      } finally {
        for (const unlock of unlocks) unlock();
        rmSync(wsRoot, { recursive: true, force: true });
      }
    },
  );

  test(
    "open-file-from-tree: saving while Close All Workspaces runs keeps the text of the open files of two folders",
    { platforms: ["tauri"] },
    async ({ app, screen, tauri }) => {
      const root = join(
        PROJECT_ROOT,
        ".tmp",
        "close-unsaved",
        `e2e-mrk170-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
      );
      const folders = [
        { path: join(root, "folder-one"), file: "first.md", title: "Notes of the first folder" },
        { path: join(root, "folder-two"), file: "second.md", title: "Notes of the second folder" },
      ];
      const textOf = (title: string) => `# ${title}\n\nText that must survive.\n`;
      const onDisk = async () => folders.map(({ path, file }) => readFileSync(join(path, file), "utf8"));
      try {
        for (const { path, file, title } of folders) {
          mkdirSync(path, { recursive: true });
          writeFileSync(join(path, file), textOf(title), "utf8");
        }
        await app.clearState();
        const tree = screen.getByRole("navigation");
        for (const [index, { path, file, title }] of folders.entries()) {
          await openFolder(tauri, path);
          await waitForDom(
            tauri,
            `document.querySelectorAll('.workspace-root-header').length === ${index + 1}`,
            `${index + 1} folder(s) open`,
          );
          await tree.getByText(file).doubleTap();
          await expect(screen.getByRole("heading", title)).toBeVisible();
        }
        await expect(fileTabs(screen, "first.md")).toHaveCount(1);
        await expect(fileTabs(screen, "second.md")).toHaveCount(1);

        await askCloseAllFromFreeArea(tauri, screen, /2 workspaces will be closed/i);
        const savesTaken = await confirmCloseAllWhileSaving(tauri);
        await waitForDom(
          tauri,
          `!document.querySelector('.workspace-root-header') && !document.querySelector('.tab-bar-item')`,
          "no folder in the tree and no tab in the pane",
        );

        // Longer than the 1s autosave debounce: a late write would show here.
        expect(await settled(onDisk, { quietMs: 2_000 })).toEqual(folders.map(({ title }) => textOf(title)));
        // The app did handle Save during the close, and the pane is empty.
        expect(savesTaken).toBeGreaterThan(0);
        for (const { title } of folders) {
          await expect(screen.getByRole("heading", title)).toHaveCount(0);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
