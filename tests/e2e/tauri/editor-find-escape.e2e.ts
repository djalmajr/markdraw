// MRK-443: a new version of the editor changed when it reads and writes the selection.
// The unit tests have a page that tells of a new selection in the middle of the change;
// only here does it come from a real web view. Esc in the text closes the bar of the
// search, and what is typed next goes where the caret is.
import { cpSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";

type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TestFixtures & TauriFixtures, WorkerFixtures>;
const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..");
const SAMPLE = join(PROJECT_ROOT, "apps/desktop/e2e/fixtures/sample-workspace");

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    const root = join(PROJECT_ROOT, ".tmp", "e2e", `mrk443-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
    cpSync(SAMPLE, root, { recursive: true });
    writeFileSync(join(root, "words.md"), "first needle\n\nlast needle\n");
    try {
      await app.clearState();
      await tauri.evalJs(
        `const dev = window.__DEV__; if (!dev) throw new Error('__DEV__ not exposed'); await dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByText("words.md")).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

/** The errors that nobody caught, the bar of the editor, and the lines of the text. */
const state = async (tauri: Tauri) =>
  JSON.parse(String(await tauri.evalJs(`JSON.stringify({
    errors: window.__errors,
    bar: document.querySelectorAll('.search-overlay-editor:not(.search-overlay-hidden)').length,
    lines: [...document.querySelectorAll('.cm-content .cm-line')].map((line) => line.textContent),
  })`))) as { errors: string[]; bar: number; lines: string[] };

describe("the search of the editor (MRK-443)", () => {
  test(
    "Esc in the text closes the bar, and the typing goes where the caret is",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await tauri.evalJs(`window.__errors = []; window.addEventListener('error', (event) => window.__errors.push(event.message)); 'listening'`);
      await screen.getByRole("navigation").getByText("words.md").tap();
      await expect(screen.getByRole("tab", "Edit & Preview")).toBeEnabled();
      await screen.getByRole("tab", "Edit & Preview").tap();
      await expect.poll(async () => (await state(tauri)).lines[0]).toBe("first needle");
      await tauri.evalJs(`document.querySelector('.cm-content').focus(); 'focused'`);
      await tauri.press("Control+f");
      await expect.poll(async () => (await state(tauri)).bar).toBe(1);

      // The caret goes to the end of the first line, and the keyboard to the text.
      await tauri.evalJs(`(() => {
        document.querySelector('.cm-content').focus();
        getSelection().selectAllChildren(document.querySelector('.cm-content .cm-line'));
        getSelection().collapseToEnd();
        return 'placed';
      })()`);
      // The driver does not press Esc in an editable text.
      await tauri.evalJs(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true, cancelable: true })); 'pressed'`);
      await expect.poll(async () => (await state(tauri)).bar).toBe(0);
      await tauri.evalJs(`document.execCommand('insertText', false, ' typed') ? 'typed' : 'refused'`);
      await expect
        .poll(() => state(tauri))
        .toMatchObject({ errors: [], lines: ["first needle typed", "", "last needle", ""] });
    },
  );
});
