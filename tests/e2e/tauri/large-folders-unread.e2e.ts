// A heavy folder is read when it is opened: `.git` and `node_modules`
// show closed, and only the chevron reads their first level. With
// "Respect .gitignore" on again, an ignored folder that is open hides.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { Screen, TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { expandRow, openFolder } from "./support/tree.ts";

const base = baseTest as unknown as TestAPI<TestFixtures & TauriFixtures, WorkerFixtures>;
const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "large-folders-unread");

const test = base.extend<{ root: string }>({
  root: async ({ app, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    try {
      writeFileSync(join(root, "top.md"), "# Top\n");
      writeFileSync(join(root, ".gitignore"), "ignored/\n");
      mkdirSync(join(root, ".git", "refs", "heads"), { recursive: true });
      writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
      writeFileSync(join(root, ".git", "refs", "heads", "main"), "0123456789abcdef\n");
      mkdirSync(join(root, "node_modules"), { recursive: true });
      writeFileSync(join(root, "node_modules", "pkg.json"), "{}\n");
      mkdirSync(join(root, "ignored"), { recursive: true });
      writeFileSync(join(root, "ignored", "inside.md"), "# Inside\n");
      await app.clearState();
      await openFolder(tauri, root);
      await expect(String(await tauri.evalJs(`String(document.querySelector('nav.file-tree .tree-item[data-path="top.md"]') !== null)`))).toBe("true");
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

async function setRespectGitignore(screen: Screen, tauri: TauriFixtures["tauri"], on: boolean): Promise<void> {
  await screen.getByRole("button", "Tree options").tap();
  const toggle = screen.getByRole("menuitemcheckbox", "Respect .gitignore");
  if ((await toggle.getAttribute("data-state")) !== (on ? "checked" : "unchecked")) await toggle.tap();
  await tauri.press("Escape");
}

describe("open-file-from-tree: an unread folder is read when opened", () => {
  test(
    "open-file-from-tree: .git and node_modules come closed, and the chevron reads the first level",
    { platforms: ["tauri"] },
    async ({ root, screen, tauri }) => {
      const nav = screen.getByRole("navigation");
      // Respect .gitignore off: node_modules and ignored show closed.
      await setRespectGitignore(screen, tauri, false);
      const says = () => tauri.evalJs(`(() => { const row = document.querySelector('nav.file-tree .tree-item[data-path="node_modules"]'); return row ? row.getAttribute("role") + " " + row.getAttribute("aria-expanded") : "no row"; })()`);
      await expect.poll(says).toBe("button false");
      await expandRow(tauri, "node_modules");
      await expect(nav.getByText("pkg.json", { exact: true })).toBeVisible();
      expect(await says()).toBe("button true");
      await expandRow(tauri, ".git");
      await expect(nav.getByText("HEAD", { exact: true })).toBeVisible();
      // The levels inside open too, each one by its own chevron.
      await expandRow(tauri, ".git/refs");
      await expandRow(tauri, ".git/refs/heads");
      await expect(nav.getByText("main", { exact: true })).toBeVisible();
      await expect(nav.getByText("ignored", { exact: true })).toBeVisible();
      await expandRow(tauri, "ignored");
      await expect(nav.getByText("inside.md", { exact: true })).toBeVisible();
      // Respect .gitignore on again: the open ignored folder hides.
      await setRespectGitignore(screen, tauri, true);
      await expect(nav.getByText("ignored", { exact: true })).toBeHidden();
      await expect(nav.getByText("inside.md", { exact: true })).toBeHidden();
      await expect(nav.getByText("node_modules", { exact: true })).toBeHidden();
      await expect(nav.getByText("top.md", { exact: true })).toBeVisible();
    },
  );
});
