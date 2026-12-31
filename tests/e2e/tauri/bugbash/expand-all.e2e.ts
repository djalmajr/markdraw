// Bugbash F4 (stage C2 triage), MRK-48: "Expand All" in Workspace actions
// expanded only `partials`; `diagramas` and `media` stayed collapsed while the
// menu flipped to "Collapse All". Each folder wrote the expanded set of its
// workspace by itself, in the same batch: every write started from the set of
// before the command, and only the last one stayed. The command is one write
// now, and its name comes from the folders that are open.
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { settled } from "../support/settled.ts";
import { openWorkspaceMenu } from "../support/workspace-menu.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "..",
  "..",
  "..",
  "..",
);
const SAMPLE = join(
  PROJECT_ROOT,
  "apps/desktop/e2e/fixtures/sample-workspace",
);

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    const root = join(
      PROJECT_ROOT,
      ".tmp",
      "bugbash",
      `f4-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
    );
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

describe("bugbash F4 Expand All", () => {
  test(
    "Expand All expands every folder in the tree",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");

      // Finding precondition: hide and show the sidebar (collapses
      // every folder), then Expand All from Workspace actions.
      const toggle = screen.getByRole("button", /toggle sidebar/i);
      await toggle.tap();
      await expect(nav.getByText("notes.md")).toBeHidden();
      await toggle.tap();
      await expect(nav.getByText("notes.md")).toBeVisible();

      await openWorkspaceMenu(screen, tauri);
      await expect(screen.getByRole("menuitem", /expand all/i)).toBeVisible();
      await screen.getByRole("menuitem", /expand all/i).tap();

      const topFolders = async () =>
        JSON.parse(
          String(
            await tauri.evalJs(
              `JSON.stringify(Object.fromEntries(Array.from(document.querySelectorAll('.tree-item.directory'), (row) => [row.dataset.path, row.dataset.expanded]).filter(([path]) => !path.includes('/'))))`,
            ),
          ),
        ) as Record<string, string>;
      expect(await settled(topFolders)).toEqual({
        diagramas: "true",
        media: "true",
        partials: "true",
      });
      await expect(nav.getByText("arquitetura")).toBeVisible();
      await expect(nav.getByText("sample.avif")).toBeVisible();
      await expect(nav.getByText("intro.adoc")).toBeVisible();

      await openWorkspaceMenu(screen, tauri);
      await screen.getByRole("menuitem", /collapse all/i).tap();
      expect(await settled(topFolders)).toEqual({
        diagramas: "false",
        media: "false",
        partials: "false",
      });
      await openWorkspaceMenu(screen, tauri);
      await expect(screen.getByRole("menuitem", /expand all/i)).toBeVisible();
    },
  );

  function expandAllOnManyFiles(files: number) {
    test(
      `Expand All on a tree of ${files} files opens the 60 folders and the page answers`,
      { platforms: ["tauri"], tags: ["bugbash"] },
      async ({ screen, tauri, wsRoot }) => {
        for (let i = 0; i < files; i += 1) {
          const folder = join(wsRoot, "many", `d${i % 10}`, `s${i % 50}`);
          mkdirSync(folder, { recursive: true });
          writeFileSync(join(folder, `f${i}.md`), `# ${i}\n`);
        }
        await tauri.evalJs(`await window.__DEV__.openFolder(${JSON.stringify(join(wsRoot, "many"))}); 'opened'`);
        const block = `Array.from(document.querySelectorAll('.workspace-root-block')).find((el) => el.querySelector('.workspace-root-name').textContent.trim() === 'many')`;
        await expect.poll(async () => String(await tauri.evalJs(`String((${block})?.querySelectorAll('.tree-item.directory').length ?? 0)`)), { timeout: 15_000 }).toBe("10");
        await tauri.evalJs(`(${block}).querySelector('.workspace-root-btn').click(); 'open'`);
        await expect(screen.getByRole("menuitem", /expand all/i)).toBeVisible();
        // From the click to the page with every row laid out, and its next task. The
        // click comes after the answer: the page does not answer while it draws, and
        // on a busy computer that takes longer than a command may wait.
        await tauri.evalJs(
          `(() => { const item = Array.from(document.querySelectorAll('[role="menuitem"]')).find((el) => /expand all/i.test(el.textContent)); setTimeout(() => { const start = performance.now(); item.click(); setTimeout(() => { document.querySelector('.file-tree-list').getBoundingClientRect(); setTimeout(() => { window.__expandAllTook = performance.now() - start; }, 0); }, 0); }, 50); return 'asked'; })()`,
        );
        const measured = async () => Number(await tauri.evalJs(`(() => String(window.__expandAllTook ?? 0))()`).catch(() => 0));
        await expect.poll(measured, { timeout: 25_000 }).toBeGreaterThan(0);
        const took = await measured();
        console.log(`Expand All, ${files} files: ${Math.round(took)} ms`);
        // The page has only the rows near the screen (MRK-408): the others are the height that they take.
        const shown = async () => JSON.parse(String(await tauri.evalJs(
          `(() => {
            const root = ${block};
            const tops = Array.from(root.querySelectorAll('.tree-item'), (row) => row.getBoundingClientRect().top).sort((a, b) => a - b);
            const row = Math.min(...tops.slice(1).map((top, i) => top - tops[i]).filter((space) => space > 1));
            const far = Array.from(root.querySelectorAll('.tree-rows-gap')).reduce((sum, gap) => sum + gap.getBoundingClientRect().height, 0);
            return JSON.stringify({ closed: root.querySelectorAll('.tree-item.directory[data-expanded="false"]').length, isShort: tops.length < 500, rows: Math.round(tops.length + far / row) });
          })()`,
        )));
        expect(await settled(shown)).toEqual({ closed: 0, isShort: true, rows: 60 + files });
        // Measured in the page as it is published, on Linux: 0.3 s with 1,000 files and
        // 1.2 s with 5,000. In a development build, 1.5 s and 7 s (MRK-272).
        // The limit only catches a page that hangs.
        expect(took).toBeLessThan(20_000);
      },
    );
  }
  expandAllOnManyFiles(1000);
  expandAllOnManyFiles(5000);
});
