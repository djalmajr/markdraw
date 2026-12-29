// MRK-214: a save interrupted by a crash leaves the document's two contents
// as a named `.tmp` and `.bak` pair, and the app offers the document back
// when the folder opens. The rules of the pair and the recovery are in
// apps/desktop/src-tauri/src/crash_recovery.rs; this proves the question
// reaches the person and Recover puts both contents in the folder.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";

type TauriTestFixtures = TestFixtures & TauriFixtures;
type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "recover-crashed-save");

const test = base.extend<{ folder: string }>({
  folder: async ({ app, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    try {
      // The pair a crash between the two renames of a save left behind:
      // the document itself is not in the folder.
      writeFileSync(join(root, ".markdraw-save-0123456789abcdef-notes.md.tmp"), "the new content");
      writeFileSync(join(root, ".markdraw-save-0123456789abcdef-notes.md.bak"), "the old content");
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

async function waitForDialog(tauri: Tauri) {
  await expect.poll(
    () =>
      tauri.evalJs(
        `(() => document.querySelectorAll('[role="alertdialog"]').length === 1 && (document.querySelector('[role="alertdialog"]')?.textContent ?? '').includes('notes.md'))()`,
      ),
    { timeout: 10_000 },
  ).toBe(true);
}

describe("recover-crashed-save: a document that lost its name comes back (MRK-214)", () => {
  test(
    "recover-crashed-save: Recover puts the new content in place and keeps the old beside it",
    { platforms: ["tauri"] },
    async ({ screen, tauri, folder }) => {
      // Nothing changed on the disk before the answer.
      expect(readdirSync(folder).sort()).toEqual([
        ".markdraw-save-0123456789abcdef-notes.md.bak",
        ".markdraw-save-0123456789abcdef-notes.md.tmp",
      ]);
      await waitForDialog(tauri);
      const dialog = screen.getByRole("alertdialog");
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole("button", /^Recover$/)).toBeVisible();
      await expect(dialog.getByRole("button", /^Not now$/)).toBeVisible();
      await dialog.getByRole("button", /^Recover$/).tap();
      // The document is in the tree at once, with the new content, and the
      // old content is a visible file beside it.
      await expect(screen.getByRole("navigation").getByText("notes.md")).toBeVisible();
      await expect.poll(() => readdirSync(folder).sort()).toEqual([
        "notes (before the save).md",
        "notes.md",
      ]);
      expect(readFileSync(join(folder, "notes.md"), "utf8")).toBe("the new content");
      expect(readFileSync(join(folder, "notes (before the save).md"), "utf8")).toBe("the old content");
    },
  );

  test(
    "recover-crashed-save: Not now changes nothing",
    { platforms: ["tauri"] },
    async ({ screen, tauri, folder }) => {
      await waitForDialog(tauri);
      await screen.getByRole("alertdialog").getByRole("button", /^Not now$/).tap();
      await expect.poll(() =>
        tauri.evalJs(`(() => document.querySelector('[role="alertdialog"]') === null)()`),
        { timeout: 5_000 },
      ).toBe(true);
      expect(readdirSync(folder).sort()).toEqual([
        ".markdraw-save-0123456789abcdef-notes.md.bak",
        ".markdraw-save-0123456789abcdef-notes.md.tmp",
      ]);
      expect(readFileSync(join(folder, ".markdraw-save-0123456789abcdef-notes.md.tmp"), "utf8")).toBe("the new content");
      expect(readFileSync(join(folder, ".markdraw-save-0123456789abcdef-notes.md.bak"), "utf8")).toBe("the old content");
    },
  );
});
