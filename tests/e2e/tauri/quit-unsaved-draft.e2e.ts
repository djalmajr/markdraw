// MRK-150 — quitting asks before it drops a draft of the INACTIVE pane.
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
import { cpSync, rmSync } from "node:fs";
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

      // Pane 2, active after the split: a new draft from the command palette.
      await screen.getByRole("button", /split editor/i).tap();
      await expect
        .poll(() => readPanes(tauri), { timeout: 10_000 })
        .toEqual([
          { active: false, tabs: ["notes.md"], editor: null },
          { active: true, tabs: [], editor: null },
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
      const draftName = (await readPanes(tauri))[1]!.tabs[0]!;
      expect(draftName).toMatch(/^Untitled-\d+\.md$/);

      // The first textbox is the sidebar filter and pane 1's editor is hidden, so
      // the second one is the draft's; the read by pane below proves it.
      await screen.getByRole("textbox").nth(1).pressSequentially(DRAFT_TEXT);

      // Click inside pane 1: the draft is now in the inactive pane.
      await screen.getByRole("heading", "Sample notes").tap();
      const beforeClose: PaneState[] = [
        { active: true, tabs: ["notes.md"], editor: null },
        { active: false, tabs: [draftName], editor: DRAFT_TEXT },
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
        dialog.getByRole("heading", "Rascunhos não salvos"),
      ).toBeVisible();
      await expect(dialog.getByRole("button", "Sair")).toBeVisible();
      await dialog.getByRole("button", "Cancelar").tap();
      await expect(screen.getByRole("alertdialog")).toHaveCount(0);

      // The app is still open once the screen rests: same panes, same active
      // pane, same draft text, and the window is on screen.
      expect(await settled(() => readPanes(tauri))).toEqual(beforeClose);
      expect(
        await tauri.invoke("plugin:window|is_visible", { label: "main" }),
      ).toBe(true);
    },
  );
});
