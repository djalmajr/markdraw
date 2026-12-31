// MRK-122: hiding the sidebar and showing it again gives back what the
// person had — the text in the filter, the row the keyboard stands on,
// and the place of the scroll — without taking the focus from wherever
// the person moved. The view state lives beside the expansion store
// (packages/ui/src/composables/create-file-tree-expansion.ts), which is
// why closing the folders also clears it (the vitest cases in
// packages/ui/src/components/file-tree.vtest.tsx prove that half; this
// is the real window).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { settled } from "./support/settled.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "sidebar-gives-back");

interface TreeState {
  filter: string;
  focused: string | null;
  scroll: number;
  treeHasFocus: boolean;
}

/** What the tree shows now, read off the live DOM. */
const readTree = async (tauri: TauriFixtures["tauri"]): Promise<TreeState> =>
  JSON.parse(
    String(
      await tauri.evalJs(
        `(() => {
          const input = document.querySelector('.file-tree-search');
          const list = document.querySelector('.file-tree-list');
          const focused = document.querySelector('.tree-item.focused');
          return JSON.stringify({
            filter: input ? input.value : null,
            focused: focused ? focused.dataset.path : null,
            scroll: list ? list.scrollTop : -1,
            treeHasFocus: !!document.activeElement && document.activeElement.classList.contains('file-tree'),
          });
        })()`,
      ),
    ),
  ) as TreeState;

const test = base.extend<{ wsRoot: string }>({
  // A folder with enough files to scroll, the document of one of them
  // open: the state this test leaves in the tree and takes back.
  wsRoot: async ({ app, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    try {
      for (let i = 0; i < 60; i += 1) {
        writeFileSync(join(root, `f${String(i).padStart(2, "0")}.md`), `# File ${i}\n`);
      }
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

describe("the sidebar gives back what it had (MRK-122)", () => {
  test(
    "filter, row and scroll come back when the sidebar shows again, and the focus stays put",
    { platforms: ["tauri"], tags: ["tree"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const tree = screen.getByRole("navigation");
      await expect(tree.getByText("f00.md", { exact: true })).toBeVisible();

      // The person narrows the tree, opens a file low in it, and scrolls.
      await screen.getByRole("textbox", /filtrar|filter/i).fill("f");
      await tree.getByText("f30.md", { exact: true }).tap();
      await expect(screen.getByRole("heading", /30/)).toBeVisible();
      await tauri.evalJs(
        `(() => { const list = document.querySelector('.file-tree-list'); list.scrollTop = 60; return list.scrollTop; })()`,
      );
      const left = await settled(() => readTree(tauri));
      expect(left.focused).toBe("f30.md");
      expect(left.scroll).toBeGreaterThanOrEqual(40);

      // The sidebar goes away and the person keeps working on the document.
      await screen.getByRole("button", /toggle sidebar/i).tap();
      await expect(tree).toBeHidden();
      await screen.getByRole("heading", /30/).tap();

      // The sidebar comes back: the tree is as it was left.
      await screen.getByRole("button", /toggle sidebar/i).tap();
      await expect(tree).toBeVisible();
      const back = await settled(() => readTree(tauri));
      expect(back.filter).toBe("f");
      expect(back.focused).toBe("f30.md");
      expect(back.scroll).toBeGreaterThanOrEqual(40);
      // S5: showing the sidebar did not take the focus of the keyboard.
      expect(back.treeHasFocus).toBe(false);
    },
  );
});
