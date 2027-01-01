// MRK-161 — collapsing the split keeps the text of the pane that closes.
//
// The editor used to be given only the saved text of a tab: after a collapse,
// the merged tab opened without its unsaved text (empty for a draft), and the
// next keystroke replaced the whole document with that one character. With a
// file on disk, autosave then wrote the loss.
//
// MRK-164 — the same collapse while the pane that stays still reads the file.
import { cpSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { lockFile } from "./support/lock-file.ts";
import { settled } from "./support/settled.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(
  fileURLToPath(new URL(".", import.meta.url)),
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
      "e2e",
      `mrk161-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

interface PaneState {
  active: boolean;
  tabs: string[];
  /** Text of the pane's editor; null when none is visible (Preview hides the
   *  editor, it does not remove it). */
  editor: string | null;
}

/** Every pane on screen, in order. */
const readPanes = async (
  tauri: TauriFixtures["tauri"],
): Promise<PaneState[]> =>
  JSON.parse(
    String(
      await tauri.evalJs(
        `(() => JSON.stringify(Array.from(document.querySelectorAll('[data-pane-index]')).map((pane) => {
          const editor = Array.from(pane.querySelectorAll('.cm-content')).find((el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible');
          return {
            active: pane.classList.contains('pane-view-active'),
            tabs: Array.from(pane.querySelectorAll('[data-tab-id]')).map((tab) => tab.getAttribute('aria-label')),
            editor: editor ? editor.textContent : null,
          };
        })))()`,
      ),
    ),
  ) as PaneState[];

/** Typed in pane 2 and never present in the fixture documents. */
const TYPED = "mrk161";

const PANE_ONE = { tabs: ["notes.md"], editor: null };

/** Pane 1 shows a saved file in Preview (its editor is hidden); pane 2 is
 *  open with the same document (MRK-207), also in Preview, and active. */
async function openSplit(
  screen: TauriTestFixtures["screen"],
  tauri: TauriFixtures["tauri"],
) {
  await screen.getByRole("navigation").getByText("notes.md").doubleTap();
  await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();
  await screen.getByRole("button", /split editor/i).tap();
  await expect
    .poll(() => readPanes(tauri), { timeout: 10_000 })
    .toEqual([
      { active: false, ...PANE_ONE },
      { active: true, ...PANE_ONE },
    ]);
}

/** Focus pane 1 by clicking its document, then collapse the split. */
async function collapseFromPaneOne(
  screen: TauriTestFixtures["screen"],
  tauri: TauriFixtures["tauri"],
  mergedTab: string,
) {
  await screen.getByRole("heading", "Sample notes").tap();
  await screen.getByRole("button", /split editor/i).tap();
  await expect
    .poll(
      async () =>
        (await readPanes(tauri)).map(({ tabs, editor }) => ({ tabs, editor })),
      { timeout: 10_000 },
    )
    .toEqual([{ tabs: ["notes.md", mergedTab], editor: null }]);
}

const visibleText = async (tauri: TauriFixtures["tauri"]) =>
  (await readPanes(tauri)).map((pane) => pane.editor);

/** Keeps the answer of every `read_file` of `name` until `release`: the slow
 *  read. The app's commands travel through the webview's own `fetch`. */
async function holdReads(tauri: TauriFixtures["tauri"], name: string) {
  await tauri.evalJs(
    `(() => {
      const original = window.fetch;
      const gate = Promise.withResolvers();
      const slow = { held: 0, release() { window.fetch = original; gate.resolve(); } };
      window.__slowRead = slow;
      window.fetch = (input, init) => {
        const answer = original.call(window, input, init);
        const body = init?.body;
        if (!String(input?.url ?? input).endsWith('/read_file') || typeof body !== 'string' || !JSON.parse(body).path.endsWith(${JSON.stringify(`/${name}`)})) return answer;
        slow.held += 1;
        return gate.promise.then(() => answer);
      };
      return 'holding';
    })()`,
  );
  return {
    held: async () =>
      Number(await tauri.evalJs("(() => String(window.__slowRead.held))()")),
    release: () =>
      tauri.evalJs("(() => { window.__slowRead.release(); return 'released'; })()"),
  };
}

/** The visible editor: the first textbox is the sidebar filter. */
const editor = (screen: TauriTestFixtures["screen"]) =>
  screen.getByRole("textbox").nth(1);

describe("collapse the split with unsaved text (MRK-161)", () => {
  test(
    "split-panes: a draft of the pane that closes keeps its text, and typing adds to it",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await openSplit(screen, tauri);
      await screen.getByRole("navigation").press("Control+Shift+p");
      const palette = screen.getByPlaceholder("Type a command…");
      await expect(palette).toBeVisible();
      await palette.fill("New Scratch: Markdown");
      await screen
        .getByRole("option", { name: /New Scratch: Markdown/ })
        .tap();
      await expect(palette).toBeHidden();
      await expect
        .poll(async () => (await readPanes(tauri))[1]?.editor, {
          timeout: 10_000,
        })
        .toBe("");
      const draftName = (await readPanes(tauri))[1]!.tabs[1]!;
      expect(draftName).toMatch(/^Untitled-\d+\.md$/);
      await editor(screen).pressSequentially(TYPED);
      await expect
        .poll(async () => (await readPanes(tauri))[1]?.editor, {
          timeout: 10_000,
        })
        .toBe(TYPED);

      await collapseFromPaneOne(screen, tauri, draftName);
      await screen.getByRole("button", draftName).tap();
      expect(await settled(() => visibleText(tauri))).toEqual([TYPED]);

      await editor(screen).press("Control+End");
      await editor(screen).pressSequentially("X");
      expect(await settled(() => visibleText(tauri))).toEqual([`${TYPED}X`]);
    },
  );

  test(
    "split-panes: an unsaved edit of a saved file survives the collapse, on screen and on disk",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      const path = join(wsRoot, "README.md");
      const original = readFileSync(path, "utf8");
      await openSplit(screen, tauri);
      await screen.getByRole("navigation").getByText("README.md").doubleTap();
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
      await screen.getByRole("tab", "Edit").tap();
      await expect
        .poll(async () => (await readPanes(tauri))[1]?.editor ?? "", {
          timeout: 10_000,
        })
        .toContain("Sample workspace");
      const before = (await readPanes(tauri))[1]!.editor!;
      const unlock = lockFile(path);
      try {
        await editor(screen).press("Control+End");
        await editor(screen).pressSequentially(TYPED);

        // The disk refuses the autosave: the edit stays unsaved.
        await collapseFromPaneOne(screen, tauri, "README.md");
        expect(await settled(async () => readFileSync(path, "utf8"))).toBe(
          original,
        );

        // The tree has a README.md of its own, before the tab strip.
        await screen.getByRole("button", "README.md").last().tap();
        expect(await settled(() => visibleText(tauri))).toEqual([
          `${before}${TYPED}`,
        ]);
      } finally {
        unlock();
      }

      await editor(screen).press("Control+End");
      await editor(screen).pressSequentially("X");
      await expect
        .poll(() => readFileSync(path, "utf8"), { timeout: 10_000 })
        .toBe(`${original}${TYPED}X`);
      expect(await settled(() => visibleText(tauri))).toEqual([
        `${before}${TYPED}X`,
      ]);
    },
  );

  test(
    "split-panes: an unsaved edit survives a collapse made while the other pane still reads the same file",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      const path = join(wsRoot, "README.md");
      const original = readFileSync(path, "utf8");
      const treeFile = screen.getByRole("navigation").getByText("README.md");
      await openSplit(screen, tauri);
      await treeFile.doubleTap();
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
      await screen.getByRole("tab", "Edit").tap();
      await expect
        .poll(async () => (await readPanes(tauri))[1]?.editor ?? "", {
          timeout: 10_000,
        })
        .toContain("Sample workspace");
      const before = (await readPanes(tauri))[1]!.editor!;
      const unlock = lockFile(path);
      try {
        await editor(screen).press("Control+End");
        await editor(screen).pressSequentially(TYPED);
        // The disk refuses the autosave: the edit stays unsaved.
        await screen.getByRole("heading", "Sample notes").tap();
        await expect
          .poll(async () => (await readPanes(tauri)).map((pane) => pane.active), {
            timeout: 10_000,
          })
          .toEqual([true, false]);

        const read = await holdReads(tauri, "README.md");
        try {
          await treeFile.doubleTap();
          // A double click may ask for the file twice: the tab stays unread while
          // every answer is held.
          await expect
            .poll(async () => (await read.held()) > 0, { timeout: 10_000 })
            .toBe(true);
          expect(readFileSync(path, "utf8")).toBe(original);
          await screen.getByRole("button", /split editor/i).tap();
          await expect
            .poll(
              async () =>
                (await readPanes(tauri)).map(({ tabs, editor }) => ({ tabs, editor })),
              { timeout: 10_000 },
            )
            .toEqual([
              {
                tabs: ["notes.md", "README.md"],
                editor: `${before}${TYPED}`,
              },
            ]);
        } finally {
          await read.release();
        }
        expect(await settled(() => visibleText(tauri))).toEqual([
          `${before}${TYPED}`,
        ]);
      } finally {
        unlock();
      }

      await editor(screen).press("Control+End");
      await editor(screen).pressSequentially("X");
      await expect
        .poll(() => readFileSync(path, "utf8"), { timeout: 10_000 })
        .toBe(`${original}${TYPED}X`);
      expect(await settled(() => visibleText(tauri))).toEqual([
        `${before}${TYPED}X`,
      ]);
    },
  );
});
