// MRK-203: with the find bar of the preview open, an edit of the document in
// Edit & Preview took all the highlights away, and the counter kept the old
// number. The results are the ones of the text on the screen, the current one
// stays where it was, and the document does not scroll.
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";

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
      `find-after-edit-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
    );
    cpSync(SAMPLE, root, { recursive: true });
    // The results are below the fold in any size of the window: the preview has a way to go.
    const readme = join(root, "README.md"), text = readFileSync(readme, "utf8");
    writeFileSync(readme, text.replace("\n\n", `\n\n${"One paragraph more.\n\n".repeat(16)}`));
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

/** What the bar of the preview counts, what the article shows, and its scroll. */
const readResults = async (tauri: TauriFixtures["tauri"]) =>
  JSON.parse(
    String(
      await tauri.evalJs(`(() => {
        const panel = document.querySelector('[data-pane-index="0"] .preview-panel');
        const marks = Array.from(panel.querySelectorAll('.doc-body mark.search-highlight'));
        return JSON.stringify({
          counter: panel.querySelector('.search-overlay-preview .search-count').textContent.trim(),
          marks: marks.map((mark) => mark.textContent),
          current: marks.findIndex((mark) => mark.classList.contains('search-active')),
          scrollTop: panel.querySelector('.content').scrollTop,
        });
      })()`),
    ),
  ) as { counter: string; marks: string[]; current: number; scrollTop: number };

/** Types on the last line of the editor, where the document ends. */
const typeAtTheEnd = (tauri: TauriFixtures["tauri"], text: string) =>
  tauri.evalJs(`(async () => {
    const content = document.querySelector('[data-pane-index="0"] .cm-content');
    content.focus();
    // The editor draws only the lines near the screen.
    const scroller = content.closest('.cm-scroller');
    scroller.scrollTop = scroller.scrollHeight;
    await new Promise((resolve) => setTimeout(resolve, 200));
    getSelection().selectAllChildren([...content.querySelectorAll('.cm-line')].at(-1));
    getSelection().collapseToEnd();
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (!document.execCommand('insertText', false, ${JSON.stringify(text)})) throw new Error('nothing was typed');
    return 'typed';
  })()`);

describe("bugbash MRK-203 preview find after an edit", () => {
  test(
    "the results of the preview follow an edit, and the current one stays",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("navigation").getByText("README.md").tap();
      // Mode tabs stay disabled while the file converts; poll until enabled.
      await expect(screen.getByRole("tab", "Edit & Preview")).toBeEnabled();
      await screen.getByRole("tab", "Edit & Preview").tap();
      // With it on, the preview follows the caret of the editor: not the search.
      const sync = screen.getByRole("button", "Sync scroll");
      await sync.tap();
      await expect
        .poll(() => tauri.evalJs(`localStorage.getItem('markdraw-editor-sync-scroll')`))
        .toBe("false");
      await screen.getByRole("button", /find in preview/i).tap();
      const field = screen.getByPlaceholder("Find in page...");
      await field.fill("small");
      await expect
        .poll(() => readResults(tauri))
        .toMatchObject({ counter: "1/2", marks: ["small", "small"], current: 0 });
      await field.press("Enter");
      await expect
        .poll(() => readResults(tauri))
        .toMatchObject({ counter: "2/2", current: 1 });
      // The way to a result is animated.
      let scrollTop = -1;
      await expect
        .poll(async () => {
          const before = scrollTop;
          ({ scrollTop } = await readResults(tauri));
          return scrollTop > 0 && scrollTop === before;
        }, { intervals: [300] })
        .toBe(true);

      await typeAtTheEnd(tauri, "one more small thing");

      await expect
        .poll(() => readResults(tauri), { timeout: 10_000 })
        .toEqual({
          counter: "2/3",
          marks: ["small", "small", "small"],
          current: 1,
          scrollTop,
        });
    },
  );
});
