// MRK-130 #3: the counter must follow the actual document text through
// typing, tab switches and a split with the same file in both panes.
// The oracle is the fixture's ten words plus the typed word "eleven".
import { cpSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "../../../../tools/e2e-engine-tauri/src/index.ts";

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
const INITIAL_WORDS = "one two three four five six seven eight nine ten";
const EDITED_TEXT = `${INITIAL_WORDS} eleven`;

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    const root = join(
      PROJECT_ROOT,
      ".tmp",
      "bugbash",
      `mrk130-word-count-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
    );
    cpSync(SAMPLE, root, { recursive: true });
    try {
      writeFileSync(join(root, "count.md"), INITIAL_WORDS, "utf8");
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByText("count.md")).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

const editorText = async (
  tauri: TauriFixtures["tauri"],
): Promise<string> =>
  String(
    await tauri.evalJs(
      `(() => { const cm = document.querySelector('.cm-content'); return cm ? cm.textContent : ''; })()`,
    ),
  );

const paneEditorText = async (
  tauri: TauriFixtures["tauri"],
  paneIndex: number,
): Promise<string> =>
  String(
    await tauri.evalJs(
      `(() => { const cm = document.querySelector('[data-pane-index="${paneIndex}"] .cm-content'); return cm ? cm.textContent : ''; })()`,
    ),
  );

const panelText = async (
  tauri: TauriFixtures["tauri"],
): Promise<string> =>
  String(
    await tauri.evalJs(
      `(() => { const panels = document.querySelectorAll('.preview-panel, .editor-panel'); return Array.prototype.slice.call(panels).map(function (panel) { return panel.textContent || ''; }).join(''); })()`,
    ),
  );

const activeTabName = async (
  tauri: TauriFixtures["tauri"],
): Promise<string> =>
  String(
    await tauri.evalJs(
      `(() => { const tab = document.querySelector('.tab-bar-item-active'); return tab ? tab.getAttribute('aria-label') || '' : ''; })()`,
    ),
  );

async function clickTab(
  tauri: TauriFixtures["tauri"],
  name: string,
): Promise<void> {
  const result = await tauri.evalJs(
    `(() => { const tab = document.querySelector('.tab-bar-item[aria-label=${JSON.stringify(name)}]'); if (!(tab instanceof HTMLElement)) throw new Error('tab ${name} not found'); tab.click(); return 'clicked'; })()`,
  );
  if (result !== "clicked") {
    throw new Error(`clickTab failed for ${name}: ${JSON.stringify(result)}`);
  }
}

// Aim one real click at the end of the fixture line. The engine's generic
// fireClick cannot supply these coordinates to CodeMirror.
async function clickEditorLineEnd(
  tauri: TauriFixtures["tauri"],
  linePrefix: string,
): Promise<void> {
  const result = await tauri.evalJs(
    `(() => {
      const cm = document.querySelector('.cm-content');
      if (!cm) throw new Error('.cm-content not found');
      const lines = Array.prototype.slice.call(cm.querySelectorAll('.cm-line'));
      const line = lines.find(function (el) { return (el.textContent || '').indexOf(${JSON.stringify(linePrefix)}) === 0; });
      if (!line) throw new Error('fixture line not found');
      const range = document.createRange();
      range.selectNodeContents(line);
      const rects = range.getClientRects();
      const rect = rects[rects.length - 1];
      const x = rect.right + 1;
      const y = rect.top + rect.height / 2;
      const plain = { bubbles: true, cancelable: true };
      const aimed = { bubbles: true, cancelable: true, button: 0, detail: 1, clientX: x, clientY: y };
      line.dispatchEvent(new PointerEvent('pointerdown', plain));
      line.dispatchEvent(new MouseEvent('mousedown', aimed));
      line.dispatchEvent(new PointerEvent('pointerup', plain));
      line.dispatchEvent(new MouseEvent('mouseup', aimed));
      line.dispatchEvent(new MouseEvent('click', plain));
      return 'clicked';
    })()`,
  );
  if (result !== "clicked") {
    throw new Error(`clickEditorLineEnd failed: ${JSON.stringify(result)}`);
  }
}

describe("bugbash MRK-130 #3 word count follows edits", () => {
  test(
    "MRK-130 #3: word count stays at eleven after typing, tab switches and splitting",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      const words = screen.getByText(/^\d+ words?$/);
      await nav.getByText("count.md").tap();
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled({
        timeout: 10_000,
      });
      await screen.getByRole("tab", "Edit").tap();
      await expect(screen.getByRole("tab", "Edit")).toBeSelected({
        timeout: 10_000,
      });
      await expect
        .poll(() => editorText(tauri), { timeout: 10_000 })
        .toContain(INITIAL_WORDS);
      await expect(words).toHaveText("10 words", { timeout: 10_000 });

      await clickEditorLineEnd(tauri, INITIAL_WORDS);
      await screen
        .getByRole("textbox")
        .filter({ hasText: INITIAL_WORDS })
        .pressSequentially(" eleven");
      await expect
        .poll(() => editorText(tauri), { timeout: 10_000 })
        .toBe(EDITED_TEXT);

      // Poll past the autosave/conversion debounce rather than sleeping.
      const expectSettledEleven = async (since: number): Promise<void> => {
        await expect
          .poll(
            async () =>
              (await words.textContent()) === "11 words" &&
              Date.now() - since > 2_000,
            { timeout: 10_000 },
          )
          .toBe(true);
      };
      await expectSettledEleven(Date.now());

      await nav.getByText("guide.adoc").tap();
      await expect
        .poll(() => activeTabName(tauri), { timeout: 10_000 })
        .toBe("guide.adoc");
      await expect
        .poll(() => panelText(tauri), { timeout: 10_000 })
        .toContain("Sample guide");
      await clickTab(tauri, "count.md");
      await expect
        .poll(() => activeTabName(tauri), { timeout: 10_000 })
        .toBe("count.md");
      await expect
        .poll(() => editorText(tauri), { timeout: 10_000 })
        .toBe(EDITED_TEXT);
      await expectSettledEleven(Date.now());

      // Split creates an empty active pane. Opening count.md there puts the
      // same document in both panes; Edit makes both editor texts readable.
      await screen.getByRole("button", /split editor/i).tap();
      await nav.getByText("count.md").tap();
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled({
        timeout: 10_000,
      });
      await screen.getByRole("tab", "Edit").tap();
      await expect(screen.getByRole("tab", "Edit")).toBeSelected({
        timeout: 10_000,
      });
      await expect
        .poll(
          async () => [
            await paneEditorText(tauri, 0),
            await paneEditorText(tauri, 1),
          ],
          { timeout: 10_000 },
        )
        .toEqual([EDITED_TEXT, EDITED_TEXT]);
      await expectSettledEleven(Date.now());
    },
  );
});
