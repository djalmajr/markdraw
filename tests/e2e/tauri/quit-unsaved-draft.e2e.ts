// MRK-150 — quitting asks before it drops a draft of the INACTIVE pane.
// MRK-160 — a second close keeps the one question, and an update asks before it
// downloads. The tray and the native menu are drawn by the system, out of reach
// of the webview: `desktop-leaving.vtest.ts` calls their handlers.
//
// The close request used to look for drafts in the active pane only, so with
// a split screen a draft in the other pane was lost without a question. The
// dev build this suite drives always takes the "exit" path of the close
// request (app.tsx onCloseRequested), so no window preference is needed.
//
// The close is asked with the call of the app's own X button
// (window-controls.tsx: `getCurrentWindow().close()`), which emits the real
// close request. This test NEVER confirms the exit: that would kill the app
// the suite shares. Without the fix the app quits at the close request and
// every step after it fails.
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { settled } from "./support/settled.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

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

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    const root = join(
      PROJECT_ROOT,
      ".tmp",
      "e2e",
      `mrk150-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
    );
    cpSync(SAMPLE, root, { recursive: true });
    try {
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByText("notes.md")).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

interface PaneState {
  active: boolean;
  tabs: string[];
  /** Text of the pane's editor; null when none is visible (Preview hides the
   *  editor, it does not remove it). */
  editor: string | null;
}

/** Every pane on screen, in order. */
const readPanes = async (
  tauri: TauriFixtures["tauri"],
): Promise<PaneState[]> =>
  JSON.parse(
    String(
      await tauri.evalJs(
        `(() => JSON.stringify(Array.from(document.querySelectorAll('[data-pane-index]')).map((pane) => {
          const editor = Array.from(pane.querySelectorAll('.cm-content')).find((el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible');
          return {
            active: pane.classList.contains('pane-view-active'),
            tabs: Array.from(pane.querySelectorAll('[data-tab-id]')).map((tab) => tab.getAttribute('aria-label')),
            editor: editor ? editor.textContent : null,
          };
        })))()`,
      ),
    ),
  ) as PaneState[];

/** Unique to this test: never present in the fixture documents. */
const DRAFT_TEXT = "mrk150 draft of pane two";

type Screen = TauriTestFixtures["screen"];

/** The sample file in preview (its editor is hidden) and, in a second tab, a
 *  draft with `text`. Returns what the pane holds then. */
const openDraft = async (
  screen: Screen,
  tauri: TauriFixtures["tauri"],
  text: string,
): Promise<PaneState[]> => {
  const nav = screen.getByRole("navigation");
  await nav.getByText("notes.md").doubleTap();
  await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();
  await nav.press("Control+Shift+p");
  const palette = screen.getByPlaceholder("Type a command…");
  await expect(palette).toBeVisible();
  await palette.fill("New Scratch: Markdown");
  await screen.getByRole("option", { name: /New Scratch: Markdown/ }).tap();
  await expect(palette).toBeHidden();
  await expect
    .poll(async () => (await readPanes(tauri))[0]?.editor, { timeout: 10_000 })
    .toBe("");
  // The first textbox is the sidebar filter.
  await screen.getByRole("textbox").nth(1).pressSequentially(text);
  await expect
    .poll(async () => (await readPanes(tauri))[0]?.editor, { timeout: 10_000 })
    .toBe(text);
  const panes = await readPanes(tauri);
  expect(panes).toHaveLength(1);
  expect(panes[0]!.tabs).toHaveLength(2);
  return panes;
};

const askToClose = (tauri: TauriFixtures["tauri"]) =>
  tauri.evalJs(
    `(() => { void window.__TAURI__.window.getCurrentWindow().close(); return 'asked'; })()`,
  );

/** The titles of the dialogs on screen, in order. */
const openDialogs = async (
  tauri: TauriFixtures["tauri"],
): Promise<string[]> =>
  JSON.parse(
    String(
      await tauri.evalJs(
        `(() => JSON.stringify(Array.from(document.querySelectorAll('[role="alertdialog"]')).map((dialog) => dialog.querySelector('h1,h2,h3')?.textContent?.trim() ?? '')))()`,
      ),
    ),
  ) as string[];

const QUESTION = "Unsaved drafts";
const FILES_QUESTION = "Unsaved changes";
const OFFER = "Update available";

describe("quit with an unsaved draft (MRK-150)", () => {
  test(
    "split-panes: closing the window asks about a draft in the inactive pane, and Cancel keeps the app open with the draft",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");

      // Pane 1: a saved file, in preview (its default mode: the editor is hidden).
      await nav.getByText("notes.md").doubleTap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();

      // Pane 2, active after the split (it opens with notes.md too,
      // MRK-207): a new draft from the command palette.
      await screen.getByRole("button", /split editor/i).tap();
      await expect
        .poll(() => readPanes(tauri), { timeout: 10_000 })
        .toEqual([
          { active: false, tabs: ["notes.md"], editor: null },
          { active: true, tabs: ["notes.md"], editor: null },
        ]);
      await nav.press("Control+Shift+p");
      const palette = screen.getByPlaceholder("Type a command…");
      await expect(palette).toBeVisible();
      await palette.fill("New Scratch: Markdown");
      await screen
        .getByRole("option", { name: /New Scratch: Markdown/ })
        .tap();
      await expect(palette).toBeHidden();
      await expect
        .poll(async () => (await readPanes(tauri))[1]?.editor, {
          timeout: 10_000,
        })
        .toBe("");
      const draftName = (await readPanes(tauri))[1]!.tabs[1]!;
      expect(draftName).toMatch(/^Untitled-\d+\.md$/);

      // The first textbox is the sidebar filter and the two notes.md tabs are
      // in Preview (their editors are hidden), so the second one is the
      // draft's; the read by pane below proves it.
      await screen.getByRole("textbox").nth(1).pressSequentially(DRAFT_TEXT);

      // Click inside pane 1: the draft is now in the inactive pane.
      await screen.getByRole("heading", "Sample notes").tap();
      const beforeClose: PaneState[] = [
        { active: true, tabs: ["notes.md"], editor: null },
        { active: false, tabs: ["notes.md", draftName], editor: DRAFT_TEXT },
      ];
      await expect
        .poll(() => readPanes(tauri), { timeout: 10_000 })
        .toEqual(beforeClose);

      // Not awaited in the page: the answer must not depend on the dialog.
      await tauri.evalJs(
        `(() => { void window.__TAURI__.window.getCurrentWindow().close(); return 'asked'; })()`,
      );

      const dialog = screen.getByRole("alertdialog");
      await expect(dialog).toBeVisible();
      await expect(
        dialog.getByRole("heading", QUESTION),
      ).toBeVisible();
      await expect(dialog.getByRole("button", "Quit")).toBeVisible();
      await dialog.getByRole("button", "Cancel").tap();
      await expect(screen.getByRole("alertdialog")).toHaveCount(0);

      // The app is still open once the screen rests: same panes, same active
      // pane, same draft text, and the window is on screen.
      expect(await settled(() => readPanes(tauri))).toEqual(beforeClose);
      expect(
        await tauri.invoke("plugin:window|is_visible", { label: "main" }),
      ).toBe(true);
    },
  );

  test(
    "toolbar-menu-and-native-menu: closing the window again while the question is open keeps the one question and the app",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const before = await openDraft(screen, tauri, "mrk160 draft, two closes");

      await askToClose(tauri);
      await expect(
        screen.getByRole("alertdialog").getByRole("heading", QUESTION),
      ).toBeVisible();
      await askToClose(tauri);
      expect(await settled(() => openDialogs(tauri))).toEqual([QUESTION]);

      await screen.getByRole("alertdialog").getByRole("button", "Cancel").tap();
      expect(await settled(() => openDialogs(tauri))).toEqual([]);
      expect(await readPanes(tauri)).toEqual(before);
    },
  );

  test(
    "toolbar-menu-and-native-menu: closing with text typed over a file that changed on the disk names the file, and Cancel keeps both texts",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      const file = join(wsRoot, "notes.md");
      const newer = "# Newer\n\nwritten by another program\n";
      const typed = "mrk160 typed over ";
      const before = readFileSync(file, "utf8");
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").doubleTap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();
      await screen.getByRole("tab", "Edit & Preview").tap();
      await expect
        .poll(async () => (await readPanes(tauri))[0]?.editor ?? "", { timeout: 10_000 })
        .toContain("Sample notes");

      // The autosave writes a second after the last key, also in Preview: the
      // other program writes right after it, before anything else is asked.
      await tauri.evalJs(
        `const content = document.querySelector('[data-pane-index="0"] .cm-content');
        const preview = Array.from(document.querySelectorAll('[role="tab"]')).find((tab) => (tab.getAttribute('aria-label') ?? tab.textContent).trim() === 'Preview');
        if (!content || !preview) throw new Error('editor or Preview tab not found');
        content.focus();
        document.execCommand('insertText', false, ${JSON.stringify(typed)});
        await new Promise((resolve) => setTimeout(resolve, 50));
        preview.click();
        'typed'`,
      );
      expect(readFileSync(file, "utf8")).toBe(before);
      writeFileSync(file, newer);
      await expect
        .poll(async () => (await readPanes(tauri))[0]?.editor, { timeout: 10_000 })
        .toBe(null);

      await askToClose(tauri);
      const dialog = screen.getByRole("alertdialog");
      await expect(dialog.getByRole("heading", FILES_QUESTION)).toBeVisible();
      await expect(dialog.getByText(/will be lost if you quit: notes\.md\. Quit anyway\?/)).toBeVisible();
      await dialog.getByRole("button", "Cancel").tap();
      expect(await settled(() => openDialogs(tauri))).toEqual([]);

      await screen.getByRole("tab", "Edit & Preview").tap();
      await expect
        .poll(async () => (await readPanes(tauri))[0]?.editor ?? "", { timeout: 10_000 })
        .toContain(typed.trim());
      expect(await settled(async () => readFileSync(file, "utf8"))).toBe(newer);
    },
  );

  // `simulatePendingUpdate` shows the real offer; its install only logs, so
  // nothing is downloaded whatever the answer is.
  test(
    "about-and-updates: installing an update asks about the draft first, and Cancel keeps the offer and the draft",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const before = await openDraft(screen, tauri, "mrk160 draft, update");

      await tauri.evalJs(
        `(() => { window.__DEV__.simulatePendingUpdate('9.9.9', '1.0.0', 'Notes'); return 'offered'; })()`,
      );
      await expect(screen.getByRole("heading", OFFER)).toBeVisible();
      await screen
        .getByRole("alertdialog")
        .getByRole("button", "Install and restart")
        .tap();

      // The question lies over the offer: the tap below only works on top.
      await expect(screen.getByRole("heading", QUESTION)).toBeVisible();
      await screen.getByRole("button", "Cancel").tap();
      expect(await settled(() => openDialogs(tauri))).toEqual([OFFER]);

      await screen.getByRole("alertdialog").getByRole("button", "Later").tap();
      expect(await settled(() => openDialogs(tauri))).toEqual([]);
      expect(await readPanes(tauri)).toEqual(before);
    },
  );
});
