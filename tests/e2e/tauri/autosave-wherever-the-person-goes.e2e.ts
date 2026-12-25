// MRK-250 — a text is saved a second after the last key, wherever the person goes.
//
// The timer looked only at the active pane, and leaving it (or going to Preview)
// stopped the save: the file kept the old text for as long as the app ran. Only
// the real app shows it with real clicks, real files and the watchers of the
// system. Every other way out, the two texts of one file and the outside changes
// are in packages/ui/src/components/pane-notice.vtest.tsx.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { settled } from "./support/settled.ts";

type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TestFixtures & TauriFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "autosave-wherever");

const test = base.extend<{ root: string }>({
  root: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    writeFileSync(join(root, "notes.md"), "first notes\n");
    writeFileSync(join(root, "other.md"), "second document\n");
    try {
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await screen.getByRole("navigation").getByText("notes.md").doubleTap();
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
      await screen.getByRole("tab", "Edit").tap();
      await expect.poll(() => firstLine(tauri), { timeout: 10_000 }).toBe("first notes");
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

const firstLine = (tauri: Tauri) =>
  tauri.evalJs(`(() => document.querySelector('[data-pane-index="0"] .cm-line')?.textContent ?? null)()`);

/** Types in pane 1 and runs `leave` in the same script: a round trip of the test
 *  between the two could take longer than the second of the autosave. Returns how
 *  long it took, in ms. */
const typeAndLeave = async (tauri: Tauri, leave: string) =>
  Number(await tauri.evalJs(`(async () => {
    document.querySelector('[data-pane-index="0"] .cm-content').focus();
    const start = performance.now();
    if (!document.execCommand('insertText', false, 'typed ')) throw new Error('nothing was typed');
    await new Promise((resolve) => setTimeout(resolve, 50));
    ${leave}
    return String(performance.now() - start);
  })()`));

/** Page code: a click as the person makes it, which a pane takes at the press. */
const CLICK = `const click = (el) => {
  if (!el) throw new Error('nothing to click');
  for (const type of ['mousedown', 'mouseup', 'click']) el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, detail: 1 }));
};`;

const activePane = async (tauri: Tauri) =>
  Number(await tauri.evalJs(`(() => String([...document.querySelectorAll('[data-pane-index]')].findIndex((pane) => pane.classList.contains('pane-view-active'))))()`));

const dirtyDots = async (tauri: Tauri) =>
  Number(await tauri.evalJs(`(() => String(document.querySelectorAll('.tab-bar-item-dirty').length))()`));

describe("edit-save-document: the autosave after the person left (MRK-250)", () => {
  test(
    "edit-save-document: with two panes, a text left for the other pane reaches its file, and only its file",
    { platforms: ["tauri"] },
    async ({ screen, tauri, root }) => {
      const notes = join(root, "notes.md");
      await screen.getByRole("button", /split editor/i).tap();
      await screen.getByRole("navigation").getByText("other.md").doubleTap();
      await expect.poll(
        () => tauri.evalJs(`(() => document.querySelector('[data-pane-index="1"]')?.textContent.includes('second document') ?? false)()`),
        { timeout: 10_000 },
      ).toBe(true);
      // Pane 1 has the focus, as when the person types there.
      await tauri.evalJs(`(() => { ${CLICK} click(document.querySelector('[data-pane-index="0"] .cm-content')); return 'focused'; })()`);
      await expect.poll(() => activePane(tauri), { timeout: 10_000 }).toBe(0);

      const took = await typeAndLeave(tauri, `${CLICK} click(document.querySelector('[data-pane-index="1"] .content-panels > *'));`);
      // Otherwise the text was saved before the person left, and this proves nothing.
      expect(took).toBeLessThan(1_000);
      expect(readFileSync(notes, "utf8")).toBe("first notes\n");
      await expect.poll(() => activePane(tauri), { timeout: 10_000 }).toBe(1);

      await expect.poll(() => readFileSync(notes, "utf8").includes("typed "), { timeout: 10_000 }).toBe(true);
      expect(await settled(async () => readFileSync(join(root, "other.md"), "utf8"), { quietMs: 2_000 })).toBe("second document\n");
      await expect.poll(() => dirtyDots(tauri), { timeout: 10_000 }).toBe(0);
      expect(await activePane(tauri)).toBe(1);
    },
  );

  test(
    "edit-save-document: a text left for Preview reaches the file, with no return to Edit",
    { platforms: ["tauri"] },
    async ({ tauri, root }) => {
      const notes = join(root, "notes.md");
      const took = await typeAndLeave(tauri, `
        const preview = [...document.querySelectorAll('[role="tab"]')].find((tab) => (tab.getAttribute('aria-label') ?? tab.textContent).trim() === 'Preview');
        if (!preview) throw new Error('no Preview tab');
        preview.click();
      `);
      expect(took).toBeLessThan(1_000);
      expect(readFileSync(notes, "utf8")).toBe("first notes\n");
      await expect.poll(() => readFileSync(notes, "utf8").includes("typed "), { timeout: 10_000 }).toBe(true);
      // Still in Preview: the editor is hidden.
      expect(await tauri.evalJs(`(() => {
        const editor = document.querySelector('[data-pane-index="0"] .cm-content');
        return !editor || getComputedStyle(editor).visibility !== 'visible' || editor.getClientRects().length === 0;
      })()`)).toBe(true);
      await expect.poll(() => dirtyDots(tauri), { timeout: 10_000 }).toBe(0);
    },
  );
});
