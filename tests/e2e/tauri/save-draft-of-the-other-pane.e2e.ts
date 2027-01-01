// MRK-151 — a draft closed by the keyboard in the pane that is not the active one
// is saved, and the file opens in that pane. It used to open in the active one.
//
// The system's save dialog is out of reach of the webview: its answer is given
// at the webview's own `fetch`, where the app's commands travel.
import { cpSync, mkdirSync, mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { Screen, TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { fileTabs } from "./support/locators.ts";
import { settled } from "./support/settled.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const SAMPLE = join(PROJECT_ROOT, "apps/desktop/e2e/fixtures/sample-workspace");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "save-draft-of-the-other-pane");

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    try {
      cpSync(SAMPLE, root, { recursive: true });
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByRole("navigation").getByText("notes.md")).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

interface PaneState {
  active: boolean;
  tabs: string[];
  shown: string | null;
}

const readPanes = async (tauri: TauriFixtures["tauri"]): Promise<PaneState[]> =>
  JSON.parse(
    String(
      await tauri.evalJs(
        `(() => JSON.stringify(Array.from(document.querySelectorAll('[data-pane-index]')).map((pane) => ({
          active: pane.classList.contains('pane-view-active'),
          tabs: Array.from(pane.querySelectorAll('.tab-bar-item')).map((tab) => tab.getAttribute('aria-label')),
          shown: pane.querySelector('.tab-bar-item-active')?.getAttribute('aria-label') ?? null,
        }))))()`,
      ),
    ),
  ) as PaneState[];

const answerSaveDialog = (tauri: TauriFixtures["tauri"], path: string) =>
  tauri.evalJs(
    `(() => {
      const original = window.fetch;
      window.fetch = (input, init) => {
        if (!String(input?.url ?? input).endsWith('/save_file_dialog')) return original.call(window, input, init);
        window.fetch = original;
        return Promise.resolve(new Response(${JSON.stringify(JSON.stringify(path))}, {
          headers: { 'Content-Type': 'application/json', 'Tauri-Response': 'ok' },
        }));
      };
      return 'answering';
    })()`,
  );

/** Tab from the tab of the draft to its ×, as the person does. The button is
 *  transparent until it has the focus, so a locator does not find it. */
async function focusCloseOf(tauri: TauriFixtures["tauri"], name: string) {
  await tauri.evalJs(
    `(() => {
      const tab = Array.from(document.querySelectorAll('[data-pane-index="1"] .tab-bar-item')).find((el) => el.getAttribute('aria-label') === ${JSON.stringify(name)});
      tab.focus();
      return 'ok';
    })()`,
  );
  await tauri.press("Tab");
  await expect
    .poll(async () =>
      JSON.parse(
        String(
          await tauri.evalJs(
            `(() => {
              const el = document.activeElement;
              return JSON.stringify({
                close: el.classList.contains('tab-bar-item-close'),
                tab: el.closest('.tab-bar-item')?.getAttribute('aria-label') ?? null,
                opacity: getComputedStyle(el).opacity,
              });
            })()`,
          ),
        ),
      ),
    )
    .toEqual({ close: true, tab: name, opacity: "1" });
}

const TEXT = "mrk151 draft of pane two";

/** `notes.md` in pane 1, which is active; the split (MRK-207) copies it
 *  to pane 2, which then gets a draft. */
async function openDraftInPaneTwo(screen: Screen, tauri: TauriFixtures["tauri"]): Promise<string> {
  const nav = screen.getByRole("navigation");
  await nav.getByText("notes.md").doubleTap();
  await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();
  await screen.getByRole("button", /split editor/i).tap();
  await expect.poll(async () => (await readPanes(tauri)).map((pane) => pane.active)).toEqual([false, true]);
  await nav.press("Control+Shift+p");
  const palette = screen.getByPlaceholder("Type a command…");
  await expect(palette).toBeVisible();
  await palette.fill("New Scratch: Markdown");
  await screen.getByRole("option", { name: /New Scratch: Markdown/ }).tap();
  await expect(palette).toBeHidden();
  await expect.poll(async () => (await readPanes(tauri))[1]?.tabs.length).toBe(2);
  // The first textbox is the sidebar filter; the two notes.md tabs are in Preview.
  await screen.getByRole("textbox").nth(1).pressSequentially(TEXT);
  await screen.getByRole("heading", "Sample notes").tap();
  await expect.poll(async () => (await readPanes(tauri)).map((pane) => pane.active)).toEqual([true, false]);
  return (await readPanes(tauri))[1]!.tabs[1]!;
}

describe("split-panes: the keyboard in the pane that is not active (MRK-151)", () => {
  test(
    "split-panes: a draft closed with Enter on its × and saved opens as a file in its own pane",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      const draft = await openDraftInPaneTwo(screen, tauri);
      const path = join(wsRoot, "saved-draft.md");
      await answerSaveDialog(tauri, path);
      await focusCloseOf(tauri, draft);
      await tauri.press("Enter");
      const dialog = screen.getByRole("alertdialog");
      await expect(dialog).toBeVisible();
      await dialog.getByRole("button", "Save", { exact: true }).tap();

      await expect
        .poll(() => readPanes(tauri), { timeout: 15_000 })
        .toEqual([
          { active: false, tabs: ["notes.md"], shown: "notes.md" },
          { active: true, tabs: ["notes.md", "saved-draft.md"], shown: "saved-draft.md" },
        ]);
      expect(await settled(async () => (await readPanes(tauri)).map((pane) => pane.tabs))).toEqual([["notes.md"], ["notes.md", "saved-draft.md"]]);
      expect(readFileSync(path, "utf8")).toBe(TEXT);

      // A fixed tab: the next click in the tree leaves it. The notes.md
      // copy of the split is the pane's preview slot, so README takes
      // its place, and the saved draft stays where it is.
      await screen.getByRole("navigation").getByText("README.md").tap();
      await expect.poll(async () => (await readPanes(tauri))[1]?.tabs).toEqual(["README.md", "saved-draft.md"]);
    },
  );

  test(
    "split-panes: Enter on the + of the other pane opens the new tab there",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const draft = await openDraftInPaneTwo(screen, tauri);
      await screen.getByRole("button", "New Tab").last().press("Enter");
      await expect
        .poll(() => readPanes(tauri), { timeout: 10_000 })
        .toEqual([
          { active: false, tabs: ["notes.md"], shown: "notes.md" },
          { active: true, tabs: ["notes.md", draft, "New Tab"], shown: "New Tab" },
        ]);
    },
  );
});
