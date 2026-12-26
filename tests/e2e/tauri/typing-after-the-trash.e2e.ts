// MRK-235 — what is typed after the file went to the Trash is not saved in
// silence, nor lost in silence: the pane says it, and offers to save it again.
//
// Only the real app shows it with the real Trash, whose events also arrive from
// the watchers. The other ways out are in
// packages/ui/src/components/pane-notice.vtest.tsx.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { lockFile } from "./support/lock-file.ts";
import { settled } from "./support/settled.ts";

type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TestFixtures & TauriFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "typing-after-the-trash");
const START = "first notes\n";
const TRASHED = "“notes.md” was moved to the Trash. What you type is not being saved.";

const test = base.extend<{ doc: string }>({
  doc: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    const doc = join(root, "notes.md");
    writeFileSync(doc, START);
    writeFileSync(join(root, "other.md"), "second document\n");
    try {
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await screen.getByRole("navigation").getByText("notes.md").doubleTap();
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
      await screen.getByRole("tab", "Edit").tap();
      await expect.poll(() => tauri.evalJs(`(() => document.querySelector('[data-pane-index="0"] .cm-line')?.textContent ?? null)()`), { timeout: 10_000 }).toBe("first notes");
      await use(doc);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

const notice = (tauri: Tauri) =>
  tauri.evalJs(`(() => document.querySelector('[data-pane-index="0"] [data-slot="pane-notice"] .pane-notice-text')?.textContent ?? null)()`);

describe("create-rename-delete-in-tree: typing after the file went to the Trash (MRK-235)", () => {
  test(
    "create-rename-delete-in-tree: a text not saved stays in the other pane, which tells it, and \"Save it again\" makes the file",
    { platforms: ["tauri"] },
    async ({ screen, tauri, doc }) => {
      // The disk refuses the text, so it is not saved when the file leaves: a tab
      // with nothing to lose closes with its file (MRK-47).
      const unlock = lockFile(doc);
      try {
        expect(await tauri.evalJs(`(() => {
          document.querySelector('[data-pane-index="0"] .cm-content').focus();
          return document.execCommand('insertText', false, 'kept ');
        })()`)).toBe(true);
        await expect.poll(() => notice(tauri), { timeout: 10_000 }).toMatch(/could not be saved/);

        // The other pane is the active one.
        await screen.getByRole("button", /split editor/i).tap();
        await screen.getByRole("navigation").getByText("other.md").doubleTap();
        await expect.poll(
          () => tauri.evalJs(`(() => document.querySelector('[data-pane-index="1"]')?.textContent.includes('second document') ?? false)()`),
          { timeout: 10_000 },
        ).toBe(true);
      } finally {
        unlock();
      }
      await tauri.evalJs(
        `(() => { const row = document.querySelector('.tree-item[data-path="notes.md"]'); if (!row) throw new Error('no row'); row.dispatchEvent(new Event('tree-trash')); return 'asked'; })()`,
      );
      await screen.getByRole("alertdialog").getByRole("button", /move to trash/i).tap();
      await expect.poll(() => existsSync(doc), { timeout: 10_000 }).toBe(false);
      await expect.poll(() => notice(tauri), { timeout: 10_000 }).toBe(TRASHED);

      expect(await tauri.evalJs(`(() => {
        document.querySelector('[data-pane-index="0"] .cm-content').focus();
        return document.execCommand('insertText', false, 'typed ');
      })()`)).toBe(true);
      expect(await settled(async () => existsSync(doc), { quietMs: 2_500 })).toBe(false);
      expect(await notice(tauri)).toBe(TRASHED);

      await screen.getByRole("button", "Save it again").tap();
      await expect.poll(() => existsSync(doc) && ["kept ", "typed "].every((text) => readFileSync(doc, "utf8").includes(text)), { timeout: 10_000 }).toBe(true);
      await expect.poll(() => notice(tauri), { timeout: 10_000 }).toBe(null);

      // The tab saves alone again.
      await tauri.evalJs(`(() => {
        document.querySelector('[data-pane-index="0"] .cm-content').focus();
        return document.execCommand('insertText', false, 'more ');
      })()`);
      await expect.poll(() => readFileSync(doc, "utf8").includes("more "), { timeout: 10_000 }).toBe(true);
      expect(await notice(tauri)).toBe(null);
    },
  );
});
