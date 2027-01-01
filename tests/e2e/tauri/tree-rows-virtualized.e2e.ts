// MRK-408 stage 2: the tree draws only the blocks near the screen. With 40
// folders of 30 files expanded, End reaches the last file, Enter opens it,
// Home goes back to the top, and a link to a file in the middle shows its row.
// Unit proof: packages/ui/src/components/tree-rows.vtest.tsx.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { Screen, TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { openFolder } from "./support/tree.ts";
import { openWorkspaceMenu } from "./support/workspace-menu.ts";

const base = baseTest as unknown as TestAPI<TestFixtures & TauriFixtures, WorkerFixtures>;
const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "tree-rows-virtualized");

const FOLDERS = 40;
const PER_FOLDER = 30;

const test = base.extend<{ root: string }>({
  root: async ({ app, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    try {
      for (let d = 0; d < 40; d += 1) {
        const folder = `d${String(d).padStart(2, "0")}`;
        mkdirSync(join(root, folder), { recursive: true });
        for (let f = 0; f < 30; f += 1) writeFileSync(join(root, folder, `f${String(f).padStart(2, "0")}.md`), `# File ${d}-${f}\n`);
      }
      writeFileSync(
        join(root, "index.md"),
        `# Start\n\n[middle file](d20/f15.md)\n`,
      );
      await app.clearState();
      await openFolder(tauri, root);
      await expect(
        String(await tauri.evalJs(`String(document.querySelector('nav.file-tree .tree-item[data-path="index.md"]') !== null)`)),
      ).toBe("true");
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

/** The focused row, and whether it is all inside the list. */
const focused = async (tauri: TauriFixtures["tauri"]) => JSON.parse(String(await tauri.evalJs(`(() => {
  const row = document.querySelector('nav.file-tree .tree-item.focused');
  if (!row) return "null";
  const r = row.getBoundingClientRect(), l = document.querySelector('nav.file-tree .file-tree-list').getBoundingClientRect();
  return JSON.stringify({ path: row.dataset.path, onScreen: r.top >= l.top - 1 && r.bottom <= l.bottom + 1 });
})()`))) as { onScreen: boolean; path: string } | null;
/** How many rows the page has, and how many of three places of the list have none. */
const drawn = async (tauri: TauriFixtures["tauri"]) => JSON.parse(String(await tauri.evalJs(`(() => {
  const list = document.querySelector('nav.file-tree .file-tree-list'), box = list.getBoundingClientRect();
  return JSON.stringify({ gaps: [0.1, 0.5, 0.9].filter((part) => document.elementFromPoint(box.left + 60, box.top + box.height * part)?.closest('.tree-rows-gap')).length, rows: list.querySelectorAll('.tree-item').length });
})()`))) as { gaps: number; rows: number };

async function pressTree(tauri: TauriFixtures["tauri"], key: string): Promise<void> {
  await tauri.evalJs(
    `(function(){
      const nav = document.querySelector('nav.file-tree');
      nav.focus();
      return String(nav.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true })));
    })()`,
  );
}

describe("tree rows near the screen", () => {
  test(
    "open-file-from-tree: Expand All, End, Enter, Home and a link to a far file",
    { platforms: ["tauri"] },
    async ({ root, screen, tauri }) => {
      const nav = screen.getByRole("navigation");
      await openWorkspaceMenu(screen, tauri);
      await screen.getByRole("menu").getByRole("menuitem", "Expand All").tap();
      // 1,241 rows in all.
      const list = "document.querySelector('nav.file-tree .file-tree-list')";
      await expect.poll(async () => Number(await tauri.evalJs(`${list}.scrollHeight`)), { timeout: 10_000 }).toBeGreaterThan(30_000);
      for (const place of ["0", "scrollHeight / 2", "scrollHeight"]) {
        await tauri.evalJs(`(() => { const list = ${list}; list.scrollTop = ${place === "0" ? "0" : `list.${place}`}; })()`);
        await expect.poll(() => drawn(tauri), { timeout: 10_000 }).toMatchObject({ gaps: 0 });
        expect((await drawn(tauri)).rows).toBeLessThan(400);
      }
      await tauri.evalJs(`${list}.scrollTop = 0`);

      await pressTree(tauri, "End");
      await expect.poll(() => focused(tauri), { timeout: 10_000 }).toEqual({ path: "index.md", onScreen: true });
      await pressTree(tauri, "ArrowUp");
      await expect.poll(() => focused(tauri), { timeout: 10_000 }).toEqual({ path: "d39/f29.md", onScreen: true });
      await pressTree(tauri, "Enter");
      await expect(screen.getByRole("heading", "File 39-29")).toBeVisible();
      // The first row is the header of the workspace.
      await pressTree(tauri, "Home");
      await expect.poll(() => tauri.evalJs(`String(document.querySelector('nav.file-tree .workspace-root-header')?.classList.contains('focused'))`), { timeout: 10_000 }).toBe("true");
      await pressTree(tauri, "ArrowDown");
      await expect.poll(() => focused(tauri), { timeout: 10_000 }).toEqual({ path: "d00", onScreen: true });
      await pressTree(tauri, "End");

      // Open index.md from its row and follow the link to a file in the middle.
      await nav.getByText("index.md", { exact: true }).tap();
      await expect(screen.getByRole("heading", "Start")).toBeVisible();
      await screen.getByRole("link", "middle file").tap();
      await expect(screen.getByRole("heading", "File 20-15")).toBeVisible();
      await expect.poll(() => focused(tauri), { timeout: 10_000 }).toEqual({ path: "d20/f15.md", onScreen: true });
      // The side bar that comes back makes the tree again: also then only the rows near the screen.
      await tauri.evalJs(`(() => {
        window.__most = 0;
        new MutationObserver(() => { window.__most = Math.max(window.__most, document.querySelectorAll('nav.file-tree .tree-item').length); }).observe(document.body, { childList: true, subtree: true });
      })()`);
      await screen.getByRole("button", "Toggle sidebar").tap();
      await expect.poll(() => tauri.evalJs("document.querySelector('nav.file-tree') === null"), { timeout: 10_000 }).toBe(true);
      await screen.getByRole("button", "Toggle sidebar").tap();
      await expect.poll(async () => (await drawn(tauri)).rows, { timeout: 10_000 }).toBeGreaterThan(5);
      await expect.poll(() => drawn(tauri), { timeout: 10_000 }).toMatchObject({ gaps: 0 });
      expect(Number(await tauri.evalJs("window.__most"))).toBeLessThan(400);
      void root;
    },
  );
});
