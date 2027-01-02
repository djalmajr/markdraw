// The keyboard stays where the person took it (MRK-442).
//
// With the caret where a long line wraps, the editor corrects the place of the caret
// a moment later, by changing the selection of the page. It did so without the focus
// too, and in WebKit a selection inside an editable element takes the focus with it:
// what the person typed next went to the document. Only a real web view shows it.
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

/** One line that wraps in any width of the editor. */
const LONG = `${"words of a long line ".repeat(40).trim()}\n`;
const TYPED = "mrk442-typed-423";

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    const root = join(
      PROJECT_ROOT,
      ".tmp",
      "e2e",
      `mrk442-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
    );
    cpSync(SAMPLE, root, { recursive: true });
    writeFileSync(join(root, "long.md"), LONG);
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

/** The caret at the end of the first row of the long line, where it wraps: the End key. */
async function caretWhereTheLineWraps(tauri: TauriFixtures["tauri"]): Promise<void> {
  // The editor comes a moment after the mode changed.
  await expect.poll(() => tauri.evalJs(
    `[...document.querySelectorAll('.cm-content')].some((el) => el.getClientRects().length > 0 && el.textContent.includes('words of a long line'))`,
  )).toBe(true);
  await tauri.evalJs(`(async () => {
    const editor = [...document.querySelectorAll('.cm-content')].find((el) => el.getClientRects().length > 0 && el.textContent.includes('words of a long line'));
    const line = editor.querySelector('.cm-line');
    if (line.getBoundingClientRect().height < 30) throw new Error('the line does not wrap');
    editor.focus();
    for (const key of ['Home', 'End']) {
      editor.dispatchEvent(new KeyboardEvent('keydown', { key, code: key, keyCode: key === 'End' ? 35 : 36, bubbles: true, cancelable: true }));
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return 'there';
  })()`);
}

/** What has the focus: the pane of an editor, or the tag of anything else. */
const focus = async (tauri: TauriFixtures["tauri"]): Promise<string> =>
  String(await tauri.evalJs(
    `(() => { const el = document.activeElement, pane = el?.closest('.cm-content')?.closest('[data-pane-index]')?.dataset.paneIndex; return pane ? 'editor ' + pane : String(el?.tagName); })()`,
  ));

describe("edit-save-document: the keyboard with the caret where a line wraps", () => {
  test(
    "edit-save-document: a press in the chat keeps the keyboard there, and the document does not change",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      await screen.getByRole("navigation").getByText("long.md").tap();
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
      await screen.getByRole("tab", "Edit").tap();
      const message = screen.getByPlaceholder(/ask about|ask anything/i);
      for (let round = 0; round < 3; round++) {
        await caretWhereTheLineWraps(tauri);
        expect(await focus(tauri)).toBe("editor 0");
        await message.tap();
        expect(await settled(() => focus(tauri), { quietMs: 600 })).toBe("TEXTAREA");
      }
      await message.pressSequentially(TYPED);
      await expect(message).toHaveValue(TYPED);
      expect(readFileSync(join(wsRoot, "long.md"), "utf8")).toBe(LONG);
    },
  );

  test(
    "edit-save-document: with the focus in the editor, the caret is still corrected, and the text goes to the end of the first row",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      await screen.getByRole("navigation").getByText("long.md").tap();
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
      await screen.getByRole("tab", "Edit").tap();
      // The editor puts the caret of the page on the first row with `modify`: the place
      // of the caret itself is the same for the page on both rows.
      await tauri.evalJs(`(() => {
        window.__corrected = 0;
        const was = Selection.prototype.modify;
        Selection.prototype.modify = function (...args) { window.__corrected++; return was.apply(this, args); };
        return 'counting';
      })()`);
      await caretWhereTheLineWraps(tauri);
      await expect.poll(async () => Number(await tauri.evalJs("window.__corrected"))).toBeGreaterThan(0);
      expect(await focus(tauri)).toBe("editor 0");
      await tauri.evalJs(`String(document.execCommand('insertText', false, ${JSON.stringify(TYPED)}))`);
      await expect.poll(() => readFileSync(join(wsRoot, "long.md"), "utf8").includes(TYPED), { timeout: 15_000 }).toBe(true);
      const at = readFileSync(join(wsRoot, "long.md"), "utf8").indexOf(TYPED);
      expect(at).toBeGreaterThan(20);
      expect(at).toBeLessThan(200);
    },
  );
});
