// MRK-276 — a draft stays on the screen when the last folder closes.
//
// With no folder open the app showed only pane 1: a draft of pane 2 left the
// screen with its text, and only a folder opened later brought it back. The
// other cases (pane 1, drawings, the focus on the other pane) are in the mounted
// app, packages/ui/src/composables/desktop-draft-without-folder.vtest.ts.
import { cpSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { settled } from "./support/settled.ts";
import { openWorkspaceMenu } from "./support/workspace-menu.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const SAMPLE = join(PROJECT_ROOT, "apps/desktop/e2e/fixtures/sample-workspace");

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    const root = join(PROJECT_ROOT, ".tmp", "e2e", `mrk276-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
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
  tabs: string[];
  /** Text of the pane's visible editor; null when there is none. */
  editor: string | null;
  startScreen: boolean;
}

/** Every pane on the screen, in order. */
const readPanes = async (tauri: TauriFixtures["tauri"]): Promise<PaneState[]> =>
  JSON.parse(
    String(
      await tauri.evalJs(
        `(() => JSON.stringify(Array.from(document.querySelectorAll('[data-pane-index]')).map((pane) => {
          const visible = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible';
          return {
            tabs: Array.from(pane.querySelectorAll('[data-tab-id]')).filter(visible).map((tab) => tab.getAttribute('aria-label')),
            editor: Array.from(pane.querySelectorAll('.cm-content')).find(visible)?.textContent ?? null,
            startScreen: Array.from(pane.querySelectorAll('.drop-zone')).some(visible),
          };
        })))()`,
      ),
    ),
  ) as PaneState[];

/** Answers the save dialog of the system, which no test can drive, with `path`.
 *  The app's commands travel through the webview's own `fetch`. */
const answerSaveDialog = (tauri: TauriFixtures["tauri"], path: string) =>
  tauri.evalJs(
    `(() => {
      const original = window.fetch;
      window.fetch = (input, init) => {
        if (!String(input?.url ?? input).endsWith('/save_file_dialog')) return original.call(window, input, init);
        window.fetch = original;
        return Promise.resolve(new Response(${JSON.stringify(JSON.stringify(path))}, { headers: { 'Content-Type': 'application/json', 'Tauri-Response': 'ok' } }));
      };
      return 'answering';
    })()`,
  );

const TYPED = "mrk276 draft";
const MORE = " typed further";

describe("a draft without a folder (MRK-276)", () => {
  test(
    "split-panes: a draft of pane 2 stays when the only folder closes, takes more text and is saved",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").doubleTap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();
      await screen.getByRole("button", /split editor/i).tap();
      await expect
        .poll(async () => (await readPanes(tauri)).map(({ tabs }) => tabs), { timeout: 10_000 })
        .toEqual([["notes.md"], ["notes.md"]]);

      await nav.press("Control+Shift+p");
      const palette = screen.getByPlaceholder("Type a command…");
      await expect(palette).toBeVisible();
      await palette.fill("New Scratch: Markdown");
      await screen.getByRole("option", { name: /New Scratch: Markdown/ }).tap();
      await expect(palette).toBeHidden();
      await expect
        .poll(async () => (await readPanes(tauri))[1]?.editor, { timeout: 10_000 })
        .toBe("");
      const draftName = (await readPanes(tauri))[1]!.tabs[1]!;
      expect(draftName).toMatch(/^Untitled-\d+\.md$/);
      // The first textbox is the sidebar filter; both notes.md tabs are in Preview.
      await screen.getByRole("textbox").nth(1).pressSequentially(TYPED);
      await expect
        .poll(async () => (await readPanes(tauri))[1]?.editor, { timeout: 10_000 })
        .toBe(TYPED);

      await openWorkspaceMenu(screen, tauri);
      await screen.getByRole("menuitem", "Close Workspace").tap();
      await expect
        .poll(() => tauri.evalJs(`(() => String(document.querySelectorAll('.workspace-root-header').length))()`), { timeout: 10_000 })
        .toBe("0");
      const start: PaneState = { tabs: [], editor: null, startScreen: true };
      expect(await settled(() => readPanes(tauri))).toEqual([
        start,
        { tabs: [draftName], editor: TYPED, startScreen: false },
      ]);

      const draft = screen.getByRole("textbox").filter({ hasText: TYPED });
      await draft.press("Control+End");
      await draft.pressSequentially(MORE);
      await expect
        .poll(() => readPanes(tauri), { timeout: 10_000 })
        .toEqual([start, { tabs: [draftName], editor: `${TYPED}${MORE}`, startScreen: false }]);

      const saved = join(wsRoot, "kept.md");
      await answerSaveDialog(tauri, saved);
      await draft.press("Control+s");
      await expect
        .poll(() => (existsSync(saved) ? readFileSync(saved, "utf8") : null), { timeout: 10_000 })
        .toBe(`${TYPED}${MORE}`);
      // The file takes the place of the draft, in the same pane.
      await expect
        .poll(async () => (await readPanes(tauri)).map(({ tabs }) => tabs), { timeout: 10_000 })
        .toEqual([[], ["kept.md"]]);
    },
  );
});
