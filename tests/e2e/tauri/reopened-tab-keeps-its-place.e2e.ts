// MRK-261 — a closed tab that is reopened shows the same place of the text.
//
// The place was only on the screen: closing the tab threw it away, and the
// reopened tab started at the top (11496 -> 0 in Preview, 10185 -> 0 in Edit).
// The oracle is the first line on the screen, not the pixels: the editor guesses
// the height of the lines it has not drawn yet.
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { Screen, TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { fileTabs } from "./support/locators.ts";
import { lockFile } from "./support/lock-file.ts";
import { settled } from "./support/settled.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const SAMPLE = join(PROJECT_ROOT, "apps/desktop/e2e/fixtures/sample-workspace");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "reopened-tab-keeps-its-place");

const LONG = { name: "aaa-long.md", title: "Long one" };
const OTHER = { name: "aab-other.md", title: "The other one" };
const paragraphs = (count: number) =>
  Array.from({ length: count }, (_, index) => `Paragraph number ${index + 1}.`).join("\n\n");

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    try {
      cpSync(SAMPLE, root, { recursive: true });
      for (const { name, title } of [LONG, OTHER]) writeFileSync(join(root, name), `# ${title}\n\n${paragraphs(400)}\n`);
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByRole("navigation").getByText("aaa-long.md")).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

type Mode = "Edit" | "Preview";
const VIEW = {
  Edit: { scroller: ".cm-scroller", lines: ".cm-line" },
  Preview: { scroller: ".preview-panel .content", lines: ".doc-body > *" },
} as const;

interface View {
  tab: string | null;
  /** First paragraph on the screen, and how far the view is scrolled. */
  first: number | null;
  top: number;
}

const readView = async (tauri: TauriFixtures["tauri"], mode: Mode): Promise<View> =>
  JSON.parse(
    String(
      await tauri.evalJs(
        `(() => {
          const scroller = document.querySelector(${JSON.stringify(VIEW[mode].scroller)});
          const edge = scroller?.getBoundingClientRect().top ?? 0;
          const first = Array.from(scroller?.querySelectorAll(${JSON.stringify(VIEW[mode].lines)}) ?? [])
            .find((el) => el.getBoundingClientRect().bottom > edge + 1 && /number \\d+/.test(el.textContent));
          return JSON.stringify({
            tab: document.querySelector('.tab-bar-item-active')?.getAttribute('aria-label') ?? null,
            first: first ? Number(first.textContent.match(/number (\\d+)/)[1]) : null,
            top: Math.round(scroller?.scrollTop ?? 0),
          });
        })()`,
      ),
    ),
  ) as View;

const scrollTo = async (tauri: TauriFixtures["tauri"], mode: Mode, top: number): Promise<View> => {
  await tauri.evalJs(
    `(() => { document.querySelector(${JSON.stringify(VIEW[mode].scroller)}).scrollTop = ${top}; return 'ok'; })()`,
  );
  await expect.poll(async () => (await readView(tauri, mode)).top).toBeGreaterThan(1_000);
  return settled(() => readView(tauri, mode));
};

const openIn = async (screen: Screen, tauri: TauriFixtures["tauri"], file: typeof LONG, mode: Mode) => {
  await screen.getByRole("navigation").getByText(file.name).doubleTap();
  await expect.poll(async () => (await readView(tauri, mode)).tab, { timeout: 15_000 }).toBe(file.name);
  // The mode of the tab before stays, so both are chosen.
  await expect(screen.getByRole("tab", mode, { exact: true })).toBeEnabled();
  await screen.getByRole("tab", mode, { exact: true }).tap();
  await expect.poll(async () => (await readView(tauri, mode)).first).toBe(1);
};

const press = (screen: Screen, keys: string) => screen.getByRole("navigation").press(keys);

const expectPlace = async (tauri: TauriFixtures["tauri"], mode: Mode, file: typeof LONG, place: View) => {
  await expect.poll(async () => (await readView(tauri, mode)).tab, { timeout: 15_000 }).toBe(file.name);
  await expect.poll(async () => (await readView(tauri, mode)).first ?? 0, { timeout: 15_000 }).toBeGreaterThan(1);
  const view = await settled(() => readView(tauri, mode));
  expect(Math.abs(view.first! - place.first!)).toBeLessThanOrEqual(1);
};

describe("close-and-reopen-tab: the place of the text (MRK-261)", () => {
  for (const mode of ["Edit", "Preview"] as const) {
    test(
      `close-and-reopen-tab: a tab closed in ${mode} and reopened with Ctrl+Shift+T shows the same place`,
      { platforms: ["tauri"] },
      async ({ screen, tauri, wsRoot }) => {
        void wsRoot;
        await openIn(screen, tauri, LONG, mode);
        const place = await scrollTo(tauri, mode, 6_000);
        await press(screen, "Control+w");
        await expect(fileTabs(screen, LONG.name)).toHaveCount(0);
        await press(screen, "Control+Shift+t");
        await expectPlace(tauri, mode, LONG, place);
      },
    );
  }

  test(
    "close-and-reopen-tab: two tabs reopened in a row are each at their own place",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await openIn(screen, tauri, LONG, "Preview");
      const long = await scrollTo(tauri, "Preview", 6_000);
      await openIn(screen, tauri, OTHER, "Preview");
      const other = await scrollTo(tauri, "Preview", 2_500);
      await press(screen, "Control+w");
      await press(screen, "Control+w");
      await expect(fileTabs(screen, LONG.name)).toHaveCount(0);
      await press(screen, "Control+Shift+t");
      await press(screen, "Control+Shift+t");
      // OTHER closed first, so it comes back last and ends up on the screen.
      await expectPlace(tauri, "Preview", OTHER, other);
      await fileTabs(screen, LONG.name).tap();
      await expectPlace(tauri, "Preview", LONG, long);
    },
  );

  test(
    "close-and-reopen-tab: a tab closed in Preview shows in Edit the last place the person saw there",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await openIn(screen, tauri, LONG, "Edit");
      await scrollTo(tauri, "Edit", 6_000);
      // Another tab and back: the tab keeps this first place.
      await openIn(screen, tauri, OTHER, "Preview");
      await fileTabs(screen, LONG.name).tap();
      await expect.poll(async () => (await readView(tauri, "Edit")).tab).toBe(LONG.name);
      const last = await scrollTo(tauri, "Edit", 2_500);
      await screen.getByRole("tab", "Preview", { exact: true }).tap();
      await expect(screen.getByRole("heading", LONG.title)).toBeVisible();
      await press(screen, "Control+w");
      await expect(fileTabs(screen, LONG.name)).toHaveCount(0);
      await press(screen, "Control+Shift+t");
      await expect(screen.getByRole("heading", LONG.title)).toBeVisible();
      await screen.getByRole("tab", "Edit", { exact: true }).tap();
      await expectPlace(tauri, "Edit", LONG, last);
    },
  );

  test(
    "close-and-reopen-tab: a file that became shorter opens near its end, with no error",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      await openIn(screen, tauri, LONG, "Edit");
      await scrollTo(tauri, "Edit", 6_000);
      await press(screen, "Control+w");
      await expect(fileTabs(screen, LONG.name)).toHaveCount(0);
      writeFileSync(join(wsRoot, LONG.name), `# ${LONG.title}\n\n${paragraphs(100)}\n`);
      await press(screen, "Control+Shift+t");
      await expect.poll(async () => (await readView(tauri, "Edit")).first ?? 0, { timeout: 15_000 }).toBeGreaterThan(50);
      expect((await settled(() => readView(tauri, "Edit"))).tab).toBe(LONG.name);
    },
  );

  test(
    "close-and-reopen-tab: a text that was discarded does not come back (MRK-165)",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      const names = () => tauri.evalJs(`[...document.querySelectorAll('.tab-bar-item')].map((el) => el.getAttribute('aria-label'))`);
      // A file that refuses writes keeps the text unsaved, with no race with the autosave.
      const unlock = lockFile(join(wsRoot, OTHER.name));
      try {
        await openIn(screen, tauri, OTHER, "Edit");
        await screen.getByRole("textbox").filter({ hasText: OTHER.title }).pressSequentially("typed and given up ");
        await expect.poll(() => tauri.evalJs(`document.querySelector('.tab-bar-item-dirty') !== null`)).toBe(true);
        await press(screen, "Control+w");
        await screen.getByRole("button", "Discard").tap();
        await expect.poll(names).toEqual([]);
      } finally {
        unlock();
      }
      // The file is open again when the closed tab is asked for.
      await openIn(screen, tauri, OTHER, "Edit");
      await press(screen, "Control+Shift+t");
      expect(await settled(names)).toEqual([OTHER.name]);
      expect(await tauri.evalJs(`document.querySelector('.cm-content').textContent.includes('typed and given up')`)).toBe(false);
    },
  );
});
