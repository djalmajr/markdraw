// MRK-356: "Go back" over a file that is gone, and one that got another name in the
// app. Only the real app has the system that tells about the file that left. The
// cases one by one are in packages/ui/src/components/desktop-folders-apart.vtest.tsx
// and packages/ui/src/composables/desktop-history.vtest.ts.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";

import { fileTabs } from "./support/locators.ts";

const base = baseTest as unknown as TestAPI<TestFixtures & TauriFixtures, WorkerFixtures>;

const TMP_BASE = join(fileURLToPath(new URL(".", import.meta.url)), "../../..", ".tmp", "go-back-over-a-gap");
const NAMES = ["first", "second", "third"];

const test = base.extend<{ root: string }>({
  root: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    for (const name of NAMES) writeFileSync(join(root, `${name}.md`), `# The ${name} file\n`);
    try {
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      for (const name of NAMES) {
        await screen.getByRole("navigation").getByText(`${name}.md`, { exact: true }).tap();
        await expect(screen.getByRole("heading", `The ${name} file`)).toBeVisible();
      }
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

describe("toolbar-menu-and-native-menu: the history over a file that is gone", () => {
  test(
    "toolbar-menu-and-native-menu: one Go back reaches the file before the gap, Go forward returns, and the button knows when nothing is left",
    { platforms: ["tauri"] },
    async ({ screen, root }) => {
      const tree = screen.getByRole("navigation");
      const back = screen.getByRole("button", { name: "Go back" });
      const forward = screen.getByRole("button", { name: "Go forward" });

      unlinkSync(join(root, "second.md"));
      await expect(tree.getByText("second.md", { exact: true })).toHaveCount(0);
      await back.tap();
      await expect(screen.getByRole("heading", "The first file")).toBeVisible();
      await expect(back).toBeDisabled();
      await forward.tap();
      await expect(screen.getByRole("heading", "The third file")).toBeVisible();
      await expect(forward).toBeDisabled();

      unlinkSync(join(root, "first.md"));
      await expect(back).toBeDisabled();
      // The same name again: the file is there, and so is the way to it.
      writeFileSync(join(root, "first.md"), "# The first file\n");
      await expect(back).toBeEnabled();
      await back.tap();
      await expect(screen.getByRole("heading", "The first file")).toBeVisible();
    },
  );
});

describe("open-file-from-tree: a file that the tree does not list", () => {
  test(
    "open-file-from-tree: a hidden file opened by Go back stays after a word is typed and saved, and after a click on its tab",
    { platforms: ["tauri"] },
    async ({ screen, tauri, root }) => {
      const tree = screen.getByRole("navigation");
      const hidden = join(root, ".hidden.md");
      const row = tree.getByText(".hidden.md", { exact: true });
      const toggleHidden = () => tauri.evalJs(`(async () => { await window.__DEV__.toggleShowHidden(); return 'toggled'; })()`);
      const editor = () => tauri.evalJs(
        `(() => { const text = document.querySelector('.cm-content'); return text ? text.textContent : 'no editor'; })()`,
      );

      // The tree shows hidden files until the person turns that off.
      writeFileSync(hidden, "# The hidden file\n");
      // A double click fixes the tab: another file opens beside it.
      await row.doubleTap();
      await expect(screen.getByRole("heading", "The hidden file")).toBeVisible();
      await tree.getByText("third.md", { exact: true }).tap();
      await expect(screen.getByRole("heading", "The third file")).toBeVisible();
      await toggleHidden();
      await expect(row).toHaveCount(0);

      await screen.getByRole("button", { name: "Go back" }).tap();
      await expect(screen.getByRole("heading", "The hidden file")).toBeVisible();
      await screen.getByRole("tab", "Edit").tap();
      await expect.poll(editor, { timeout: 10_000 }).toContain("The hidden file");
      await tauri.evalJs(`(() => {
        document.querySelector('.cm-content').focus();
        if (!document.execCommand('insertText', false, 'typed ')) throw new Error('nothing was typed');
        return 'typed';
      })()`);
      await expect.poll(() => readFileSync(hidden, "utf8"), { timeout: 10_000 }).toContain("typed ");
      // The system told about that save when the tree has a file made after it.
      writeFileSync(join(root, "after.md"), "# After\n");
      await expect(tree.getByText("after.md", { exact: true })).toBeVisible();
      expect(await editor()).toContain("typed ");

      await tree.getByText("third.md", { exact: true }).tap();
      await expect.poll(editor, { timeout: 10_000 }).not.toContain("typed ");
      await expect(fileTabs(screen, ".hidden.md")).toHaveCount(1);
      await fileTabs(screen, ".hidden.md").tap();
      await expect.poll(editor, { timeout: 10_000 }).toContain("typed ");
      expect(readFileSync(hidden, "utf8")).toContain("The hidden file");
    },
  );
});
