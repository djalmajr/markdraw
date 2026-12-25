// MRK-131 — the tab bar's bulk close asks before discarding unsaved tabs.
//
// "Close Others", "Close to the Right" and "Close All" used to call the tab
// store directly (tab-bar.tsx → create-tab-store.ts closeOtherTabs /
// closeTabsToRight / closeAllTabs) and drop tabs with unsaved text without
// asking. A tab is unsaved for a second after the last key, and for as long as
// the disk refuses its text. The
// gesture now runs through the app (app.tsx runUnsavedTabsClose over the
// shared close-unsaved-tabs.ts rules): with a dirty tab it asks with the
// MRK-108 dialog — Save and close / Discard / Cancel.
//
// Making the tab deterministically dirty: the file is read-only
// (support/lock-file.ts), so the autosave cannot write the character typed in
// notes.md. Then tap Preview and pin the
// notes.md tab (a double-tap on it) so the next tree click opens guide.adoc
// in a NEW tab instead of recycling the preview slot (the tab that holds the
// edit). The switch flushes the buffer into the notes.md record
// (create-tab-store.ts activateTab → snapshotActiveTab) and leaves it dirty:
// the test asserts the tab's unsaved marker AND the file on disk before the
// menu, so a race with autosave fails loudly instead of passing silently.
//
// Structure follows close-workspace-unsaved-tabs.e2e.ts (fixtures,
// __DEV__.openFolder, waitForDom polling — never a fixed sleep; every poll
// deadline is far above the 1 s autosave debounce).
import { cpSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { autosaveGaveUp, pickItem, typeAndAsk } from "./support/ask-while-typing.ts";
import { lockFile, staysUnwritten } from "./support/lock-file.ts";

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

/** Polls the live DOM until `body` holds true (menus, dialogs and tab
 *  transitions are async). Each probe is one short bridge call (the bridge
 *  times a call out at 4.5s, so the loop lives here, not inside the page);
 *  the 10s deadline stays above the 1s autosave debounce. */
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

/** Right-clicks a tab (the Kobalte context menu opens on the trigger's
 *  contextmenu event) and picks the menu item matching `label`. */
async function openTabMenuAndPick(
  tauri: TauriFixtures["tauri"],
  screen: TestFixtures["screen"],
  tabName: string,
  label: RegExp,
): Promise<void> {
  await tauri.evalJs(
    `(() => { const tab = document.querySelector('.tab-bar-item[aria-label=${JSON.stringify(tabName)}]'); if (!tab) throw new Error('tab ${tabName} not found'); tab.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })); return 'menu'; })()`,
  );
  await screen.getByRole("menuitem", label).tap();
}

/** Page code: "Close All" in the menu of the notes.md tab. */
const CLOSE_ALL = `
  document.querySelector('.tab-bar-item[aria-label="notes.md"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }));
  ${pickItem("Close All")}`;

/** Shows notes.md in Edit, over a file that is still locked. */
async function backToNotes(tauri: TauriFixtures["tauri"], screen: TestFixtures["screen"]): Promise<void> {
  await tauri.evalJs(`document.querySelector('div.tab-bar-item[aria-label="notes.md"]').click(); 'activated'`);
  await waitForDom(tauri, `document.querySelector('div.tab-bar-item-active[aria-label="notes.md"]') !== null`, "the notes.md tab active");
  await screen.getByRole("tab", "Edit").tap();
  await autosaveGaveUp(tauri);
}

/** The unsaved marker of one tab: the dirty dot the bar renders for a tab
 *  whose buffer differs from its last saved content (tab-bar.tsx). */
const dirtyMarkerOf = (name: string) =>
  `[...document.querySelectorAll('.tab-bar-item')].some((el) => el.getAttribute('aria-label') === ${JSON.stringify(name)} && el.querySelector('.tab-bar-item-dirty') !== null)`;

/** The ACTIVE tab's button, not the tree row of the same name: only the
 *  active tab renders its "Close Tab" button (same scoping as the MRK-75 undo
 *  specs). An inactive tab has none, so its presence is read from the tab bar
 *  DOM instead (tabOpen). */
const tabButton = (screen: TestFixtures["screen"], name: string) =>
  screen
    .getByRole("button", name)
    .filter({ has: screen.getByRole("button", "Close Tab") });

/** A tab of this file is open in the tab bar (active or not). */
const tabOpen = (name: string) =>
  `document.querySelector('.tab-bar-item[aria-label=${JSON.stringify(name)}]') !== null`;


/** Pins a tab by double-clicking the tab item itself. A DIRTY tab shows its
 *  unsaved dot in place of the "Close Tab" button (MRK-136: the edited tab
 *  is marked at once), so tabButton() cannot reach it; the item's own
 *  dblclick handler pins it, as a user's double-click does. */
async function pinTab(tauri: TauriFixtures["tauri"], name: string): Promise<void> {
  await tauri.evalJs(
    `(() => { const el = document.querySelector(${JSON.stringify(`div.tab-bar-item[aria-label="${name}"]`)}); if (!el) throw new Error('no tab item'); el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true })); return 'pinned'; })()`,
  );
}

describe("close tabs unsaved (MRK-131)", () => {
  test(
    "Close All lists the dirty tab: Cancel keeps both tabs, repeating and Discarding closes them without writing",
    { platforms: ["tauri"] },
    async ({ app, screen, tauri }) => {
      // A throwaway copy of the sample workspace in the project's .tmp
      // (brief: temporaries live there), removed in finally.
      const wsRoot = join(
        PROJECT_ROOT,
        ".tmp",
        "close-tabs-unsaved",
        `e2e-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
      );
      cpSync(SAMPLE, wsRoot, { recursive: true });
      const unlock = lockFile(join(wsRoot, "notes.md"));
      // The baseline the whole test hinges on: nothing here may be written.
      const originalNotes = readFileSync(join(wsRoot, "notes.md"), "utf8");
      const originalGuide = readFileSync(join(wsRoot, "guide.adoc"), "utf8");
      try {
        await app.clearState();
        await openFolder(tauri, wsRoot);
        await waitForDom(
          tauri,
          `document.querySelectorAll('.workspace-root-header').length >= 1`,
          "the workspace root open",
        );

        // ── Make notes.md deterministically dirty ────────────────────
        const nav = screen.getByRole("navigation");
        await nav.getByText("notes.md").tap();
        // Mode tabs stay disabled while the file converts; poll until enabled.
        await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
        await screen.getByRole("tab", "Edit").tap();
        const editor = screen
          .getByRole("textbox")
          .filter({ hasText: "Sample notes" });
        await editor.pressSequentially("x");
        // The file is read-only, so the edit stays unsaved with no timing race.
        await screen.getByRole("tab", "Preview").tap();
        // Pin the notes.md tab so the next tree click opens guide.adoc in a
        // NEW tab instead of recycling the preview slot that holds the edit.
        await pinTab(tauri, "notes.md");
        await nav.getByText("guide.adoc").tap();

        // Both tabs are open, guide.adoc is the active one, and notes.md is
        // STILL unsaved — the app's own two proofs: its dirty marker, and
        // the file on disk without the typed character.
        await waitForDom(tauri, tabOpen("notes.md"), "the notes.md tab still open");
        await expect(tabButton(screen, "guide.adoc")).toBeVisible();
        await waitForDom(
          tauri,
          dirtyMarkerOf("notes.md"),
          "the notes.md tab showing its unsaved marker",
        );
        expect(readFileSync(join(wsRoot, "notes.md"), "utf8")).toBe(originalNotes);

        // ── Cancel: the dialog lists the dirty tab; nothing closes ───
        // On main the bulk close drops both tabs here with no dialog and
        // the wait below times out — this test fails without the fix.
        await openTabMenuAndPick(tauri, screen, "notes.md", /close all/i);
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

        // Cancel closes nothing: both tabs are still there.
        await waitForDom(
          tauri,
          `[...document.querySelectorAll('.tab-bar-item .tab-bar-item-name')].some((el) => el.textContent === 'notes.md') && [...document.querySelectorAll('.tab-bar-item .tab-bar-item-name')].some((el) => el.textContent === 'guide.adoc')`,
          "both tabs still open after Cancel",
        );

        // ── Repeat and Discard: both tabs close without saving ───────
        await backToNotes(tauri, screen);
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

        // Discard closes the whole snapshot: no tab remains, the dialog is
        // gone (it leaves with a 200 ms exit transition), and neither file
        // was ever written.
        await waitForDom(
          tauri,
          `document.querySelectorAll('.tab-bar-item').length === 0`,
          "both tabs closed after Discard",
        );
        await waitForDom(
          tauri,
          `!document.querySelector('[role="alertdialog"]')`,
          "the confirmation dialog closed after Discard",
        );
        await staysUnwritten(join(wsRoot, "notes.md"), unlock, originalNotes);
        expect(readFileSync(join(wsRoot, "guide.adoc"), "utf8")).toBe(originalGuide);
      } finally {
        unlock();
        rmSync(wsRoot, { recursive: true, force: true });
      }
    },
  );

  test(
    "the split shortcut behind the open unsaved dialog does nothing (MRK-131 slice 2)",
    { platforms: ["tauri"] },
    async ({ app, screen, tauri }) => {
      const wsRoot = join(
        PROJECT_ROOT,
        ".tmp",
        "close-tabs-unsaved",
        `e2e-gate-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
      );
      cpSync(SAMPLE, wsRoot, { recursive: true });
      const unlock = lockFile(join(wsRoot, "notes.md"));
      const originalNotes = readFileSync(join(wsRoot, "notes.md"), "utf8");
      try {
        await app.clearState();
        await openFolder(tauri, wsRoot);
        await waitForDom(
          tauri,
          `document.querySelectorAll('.workspace-root-header').length >= 1`,
          "the workspace root open",
        );

        // The same deterministic-dirty setup as the test above: type in
        // a read-only notes.md, tap Preview, pin the
        // notes.md tab, open guide.adoc in a new tab — so the Close All
        // dialog lists the unsaved notes.md.
        const nav = screen.getByRole("navigation");
        await nav.getByText("notes.md").tap();
        await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
        await screen.getByRole("tab", "Edit").tap();
        const editor = screen
          .getByRole("textbox")
          .filter({ hasText: "Sample notes" });
        await editor.pressSequentially("x");
        await screen.getByRole("tab", "Preview").tap();
        await screen.getByRole("button", "notes.md").doubleTap();
        await nav.getByText("guide.adoc").tap();
        await waitForDom(
          tauri,
          dirtyMarkerOf("notes.md"),
          "the notes.md tab showing its unsaved marker",
        );
        expect(readFileSync(join(wsRoot, "notes.md"), "utf8")).toBe(originalNotes);

        await backToNotes(tauri, screen);
        unlock();
        await typeAndAsk(tauri, CLOSE_ALL);
        await waitForDom(
          tauri,
          `document.querySelectorAll('[role="alertdialog"]').length === 1 && (document.querySelector('[role="alertdialog"]')?.textContent ?? '').includes('notes.md')`,
          "the unsaved-tabs confirmation listing notes.md",
        );
        const dialog = screen.getByRole("alertdialog");

        // The split shortcut (Ctrl+\ — keyboard-shortcuts.ts view.splitEditor)
        // fired while the dialog is open: handleKeyDown gates on
        // appShortcutAllowed(), so the pane count stays 1. The handler runs
        // synchronously inside the synthetic event, so the check right after
        // the press is decisive. On df4d6e9 (no gate) the split happens
        // behind the dialog, the count becomes 2 and this wait times out.
        // Dispatched as a DOM keydown on the focused element (inside the
        // dialog), which bubbles to handleKeyDown's window listener: the
        // engine's press() refuses a Ctrl combination no handler claims —
        // exactly what the gate does — so it cannot drive this case.
        await tauri.evalJs(
          `(() => { const target = document.activeElement ?? document.body; target.dispatchEvent(new KeyboardEvent('keydown', { key: '\\\\', code: 'Backslash', ctrlKey: true, bubbles: true, cancelable: true })); return 'pressed'; })()`,
        );
        await waitForDom(
          tauri,
          `document.querySelectorAll('.pane-view').length === 1`,
          "the pane count stays 1 (the split shortcut was swallowed)",
        );
        await waitForDom(
          tauri,
          `document.querySelectorAll('[role="alertdialog"]').length === 1`,
          "the dialog is still open",
        );

        // Locked again: after Cancel the autosave goes on.
        await staysUnwritten(join(wsRoot, "notes.md"), unlock, originalNotes);
        lockFile(join(wsRoot, "notes.md"));
        // Cancel keeps both tabs — and still one pane.
        await dialog.getByRole("button", /cancel/i).tap();
        await waitForDom(
          tauri,
          `[...document.querySelectorAll('.tab-bar-item .tab-bar-item-name')].some((el) => el.textContent === 'notes.md') && [...document.querySelectorAll('.tab-bar-item .tab-bar-item-name')].some((el) => el.textContent === 'guide.adoc')`,
          "both tabs still open after Cancel",
        );
        await waitForDom(
          tauri,
          `document.querySelectorAll('.pane-view').length === 1`,
          "still a single pane after Cancel",
        );
      } finally {
        unlock();
        rmSync(wsRoot, { recursive: true, force: true });
      }
    },
  );
});

/** How many times `ch` occurs in `text` — the typed-character oracle of the
 *  single-close spec (the workspace text already contains an "x" inside
 *  "example.com", so the count must MOVE, not merely include). */
const countOf = (text: string, ch: string): number => text.split(ch).length - 1;

describe("close one tab unsaved (MRK-134)", () => {
  test(
    "the tab's own Close button asks Save and close / Discard / Cancel and writes the file before closing",
    { platforms: ["tauri"] },
    async ({ app, screen, tauri }) => {
      // A throwaway copy of the sample workspace in the project's .tmp
      // (brief: temporaries live there), removed in finally.
      const wsRoot = join(
        PROJECT_ROOT,
        ".tmp",
        "close-tabs-unsaved",
        `e2e-single-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
      );
      cpSync(SAMPLE, wsRoot, { recursive: true });
      const unlock = lockFile(join(wsRoot, "notes.md"));
      // The baseline the whole test hinges on: nothing may be written until
      // the user picks Save and close.
      const originalNotes = readFileSync(join(wsRoot, "notes.md"), "utf8");
      try {
        await app.clearState();
        await openFolder(tauri, wsRoot);
        await waitForDom(
          tauri,
          `document.querySelectorAll('.workspace-root-header').length >= 1`,
          "the workspace root open",
        );

        // ── Make notes.md deterministically dirty (the file's technique) ──
        const nav = screen.getByRole("navigation");
        await nav.getByText("notes.md").tap();
        await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
        await screen.getByRole("tab", "Edit").tap();
        const editor = screen
          .getByRole("textbox")
          .filter({ hasText: "Sample notes" });
        await editor.pressSequentially("x");
        // The file is read-only, so the edit stays unsaved with no timing race.
        await screen.getByRole("tab", "Preview").tap();
        // The ACTIVE tab's marker reads the tab record, which catches up
        // with the live buffer only on a tab switch (pane-view.tsx
        // activeTabDirty): pin notes.md, open guide.adoc in a second tab,
        // then come back to notes.md — its marker and the untouched file on
        // disk are the two proofs before the gesture, so a race with
        // autosave fails loudly instead of passing silently.
        await pinTab(tauri, "notes.md");
        await nav.getByText("guide.adoc").tap();
        await waitForDom(tauri, tabOpen("guide.adoc"), "the guide.adoc tab open");
        // Back to notes.md: an inactive tab exposes no "Close Tab" button, so
        // tabButton() cannot single it out from the tree row of the same
        // name — click the tab item itself (its onClick activates it).
        await tauri.evalJs(
          `document.querySelector('div.tab-bar-item[aria-label="notes.md"]').click(); 'activated'`,
        );
        await waitForDom(
          tauri,
          `document.querySelector('div.tab-bar-item-active[aria-label="notes.md"]') !== null`,
          "the notes.md tab active again",
        );
        await waitForDom(
          tauri,
          dirtyMarkerOf("notes.md"),
          "the notes.md tab showing its unsaved marker",
        );
        expect(readFileSync(join(wsRoot, "notes.md"), "utf8")).toBe(originalNotes);

        // ── The tab's own Close button ─────────────────────────────────
        // Only the active tab renders its "Close Tab" button, and a dirty
        // tab reveals it on hover (index.css .tab-bar-item-close-dirty);
        // hover the tab first, then tap the button.
        // On 616d82d the prompt here is the old Discard-only confirm(): the
        // heading is "Close Tab" and there is NO "Save and close" button,
        // so the wait below times out — this test fails without the fix.
        // A dirty tab shows its unsaved dot in place of the close button
        // until hovered, so the button is not in the accessibility tree:
        // click the active notes.md tab's own close button in the DOM (its
        // production onClick → onCloseTab → handleCloseTab).
        await backToNotes(tauri, screen);
        unlock();
        await typeAndAsk(
          tauri,
          `document.querySelector('div.tab-bar-item-active[aria-label="notes.md"] button.tab-bar-item-close').click();`,
        );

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

        // ── Save and close: the write lands, then the tab closes ───────
        await staysUnwritten(join(wsRoot, "notes.md"), unlock, originalNotes);
        await dialog.getByRole("button", /save and close/i).tap();

        await waitForDom(
          tauri,
          `!document.querySelector('.tab-bar-item[aria-label="notes.md"]')`,
          "the notes.md tab closed after Save and close",
        );
        await waitForDom(
          tauri,
          `!document.querySelector('[role="alertdialog"]')`,
          "the confirmation dialog closed after Save and close",
        );
        // The file on disk holds the two typed characters, "x" and the "y" of
        // typeAndAsk, and nothing else more than the baseline (the
        // write is async — poll readFileSync, never a fixed sleep).
        const deadline = Date.now() + 10_000;
        let saved = "";
        while (Date.now() < deadline) {
          saved = readFileSync(join(wsRoot, "notes.md"), "utf8");
          if (saved !== originalNotes) break;
          await new Promise((r) => setTimeout(r, 100));
        }
        expect(saved).not.toBe(originalNotes);
        expect(saved.length).toBe(originalNotes.length + 2);
        for (const typed of ["x", "y"]) expect(countOf(saved, typed)).toBe(countOf(originalNotes, typed) + 1);
      } finally {
        unlock();
        rmSync(wsRoot, { recursive: true, force: true });
      }
    },
  );
});
