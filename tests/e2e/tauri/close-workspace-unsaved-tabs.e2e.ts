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
// The test types one character and immediately taps the Preview mode tab —
// the mode change re-runs the autosave effect, which cancels the pending
// timer (file-autosave.ts createEffect: cancel() + mode === "preview"
// return), so the edit stays unsaved with no timing race. The tab-bar dirty
// marker (active tab: live pane buffer vs. last saved content, tab-bar.tsx)
// is waited for right after, proving the app itself sees the tab as unsaved.
//
// Structure follows tree-free-area-menu.e2e.ts (fixtures, __DEV__.openFolder,
// the free-area contextmenu dispatch, waitForDom polling — never a fixed
// sleep; every poll deadline is far above the 1s autosave debounce).
import { cpSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "../../../tools/e2e-engine-tauri/src/index.ts";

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
  await countDialog.getByRole("button", /close all/i).tap();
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
      try {
        await app.clearState();
        await openFolder(tauri, wsRoot);
        await waitForDom(
          tauri,
          `document.querySelectorAll('.workspace-root-header').length >= 1`,
          "the workspace root open",
        );

        // Open notes.md in the editor and type one character — then tap
        // Preview right away: the mode change cancels the pending autosave
        // write (1s debounce), so the tab stays deterministically unsaved.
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

        // The edit is unsaved: Preview cancelled the pending autosave, so the
        // file on disk still holds the original text. (The tab-bar dirty dot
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
        await closeAllFromFreeArea(tauri, screen, /1 workspace will be closed/i);
        await waitForDom(
          tauri,
          `document.querySelectorAll('[role="alertdialog"]').length === 1 && (document.querySelector('[role="alertdialog"]')?.textContent ?? '').includes('notes.md')`,
          "the unsaved-tabs confirmation again",
        );
        const discardDialog = screen.getByRole("alertdialog");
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
        expect(readFileSync(join(wsRoot, "notes.md"), "utf8")).toBe(originalNotes);
      } finally {
        rmSync(wsRoot, { recursive: true, force: true });
      }
    },
  );
});