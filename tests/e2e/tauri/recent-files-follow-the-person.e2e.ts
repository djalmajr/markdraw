// MRK-234 and MRK-262 — the recent files are the ones the person chose to keep
// open, and the search keys answer with no folder open.
//
// A file opened in the tree never reached "Open Recent" nor the top of Ctrl+P,
// and on the start screen Ctrl+P, Ctrl+Shift+F, Ctrl+Alt+O and Ctrl+Shift+O did
// nothing. The button "Open Folder" opens the window of the system, which this
// test cannot answer: the folder opens through `__DEV__.openFolder`, the same
// function that the button calls once the folder is chosen.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { Screen, TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { WITH_FRAME, drawRectangle } from "./support/drawing.ts";
import { settled } from "./support/settled.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const SAMPLE = join(PROJECT_ROOT, "apps/desktop/e2e/fixtures/sample-workspace");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "recent-files-follow-the-person");
const DROP_AREA = /drop a folder\/file here/i;

/** A copy of the sample folder. Storage is empty and no folder is open. */
const test = base.extend<{ folder: string }>({
  folder: async ({ app, screen }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    try {
      cpSync(SAMPLE, root, { recursive: true });
      await app.clearState();
      await expect(screen.getByText(DROP_AREA)).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

const openFolder = (tauri: Tauri, path: string) =>
  tauri.evalJs(
    `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(path)}); 'opened'`,
  );

/** A key with the focus where it is: the start screen has no tree to press on. */
const pressKeys = (tauri: Tauri, init: KeyboardEventInit) =>
  tauri.evalJs(
    `(() => { (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', ${JSON.stringify({ ...init, ctrlKey: true, bubbles: true, cancelable: true })})); return 'pressed'; })()`,
  );

const readJson = async <T>(tauri: Tauri, script: string): Promise<T> => JSON.parse(String(await tauri.evalJs(script))) as T;

/** The names in Quick Open, from the first row. */
const quickOpenNames = (tauri: Tauri) =>
  readJson<string[]>(
    tauri,
    `JSON.stringify(Array.from(document.querySelectorAll('.quick-open-panel [role="option"] .quick-open-row-name'), (el) => el.textContent))`,
  );

const recentPaths = (tauri: Tauri) =>
  readJson<string[]>(
    tauri,
    `JSON.stringify(JSON.parse(localStorage.getItem('markdraw-recent-files-v2') ?? '[]').map((file) => file.path))`,
  );

const SAMPLE_FILES = ["README.md", "guide.adoc", "notes.md"];
/** The files of the sample folder in the open menus, in their order. */
const filesInMenu = async (tauri: Tauri) =>
  (await readJson<string[]>(
    tauri,
    `JSON.stringify(Array.from(document.querySelectorAll('[role="menuitem"]'), (el) => el.textContent.trim()))`,
  )).filter((name) => SAMPLE_FILES.includes(name));

const inTree = (screen: Screen, name: string) => screen.getByRole("navigation").getByText(name);

describe("reopen-recent-folder: the recent files (MRK-234)", () => {
  test(
    "quick-open-file: single clicks record nothing; double clicks go first in Ctrl+P and in Open Recent",
    { platforms: ["tauri"] },
    async ({ folder, screen, tauri }) => {
      await openFolder(tauri, folder);
      const nav = screen.getByRole("navigation");
      const input = screen.getByRole("combobox");

      await inTree(screen, "guide.adoc").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();
      await inTree(screen, "notes.md").tap();
      await expect.poll(async () => String(await tauri.evalJs(
        `document.querySelector('.tab-bar-item-active')?.getAttribute('aria-label') ?? ''`,
      )), { timeout: 15_000 }).toBe("notes.md");
      expect(await settled(async () => String(await tauri.evalJs(`String(localStorage.getItem('markdraw-recent-files-v2'))`)))).toBe("null");

      await inTree(screen, "guide.adoc").doubleTap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();
      await inTree(screen, "notes.md").doubleTap();
      await expect.poll(async () => String(await tauri.evalJs(
        `document.querySelector('.tab-bar-item-active')?.getAttribute('aria-label') ?? ''`,
      )), { timeout: 15_000 }).toBe("notes.md");

      await screen.getByRole("button", "Menu").tap();
      await screen.getByRole("menuitem", "Open Recent").tap();
      await expect.poll(() => filesInMenu(tauri), { timeout: 10_000 }).toEqual(["notes.md", "guide.adoc"]);
      await screen.getByRole("menuitem", "guide.adoc").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();

      await nav.press("Control+p");
      await expect(input).toBeVisible();
      await expect.poll(async () => (await quickOpenNames(tauri)).slice(0, 2), { timeout: 10_000 }).toEqual(["guide.adoc", "notes.md"]);
      await input.press("Escape");
      await expect(input).toBeHidden();
    },
  );
});

describe("quick-open-file: a file that is gone (MRK-234)", () => {
  test(
    "a closed tab that comes back without its file is not a recent file, and returns to its place with the file",
    { platforms: ["tauri"] },
    async ({ folder, screen, tauri }) => {
      await openFolder(tauri, folder);
      await inTree(screen, "guide.adoc").doubleTap();
      await expect.poll(() => recentPaths(tauri), { timeout: 15_000 }).toEqual(["guide.adoc"]);
      await inTree(screen, "notes.md").doubleTap();
      await expect.poll(() => recentPaths(tauri), { timeout: 15_000 }).toEqual(["notes.md", "guide.adoc"]);
      await expect(screen.getByRole("heading", "Sample guide")).toBeHidden();
      await pressKeys(tauri, { key: "w" });
      const text = readFileSync(join(folder, "notes.md"));
      rmSync(join(folder, "notes.md"));
      await expect(inTree(screen, "notes.md")).toBeHidden();
      await pressKeys(tauri, { key: "T", shiftKey: true });
      await expect.poll(() => recentPaths(tauri), { timeout: 15_000 }).toEqual(["guide.adoc"]);

      writeFileSync(join(folder, "notes.md"), text);
      await expect(inTree(screen, "notes.md")).toBeVisible();
      await inTree(screen, "guide.adoc").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();
      await inTree(screen, "notes.md").tap();
      await expect.poll(() => recentPaths(tauri), { timeout: 15_000 }).toEqual(["notes.md", "guide.adoc"]);
    },
  );
});

describe("open-media-and-diagram-files: a drawing in a temporary tab (MRK-282)", () => {
  test(
    "to open a drawing records nothing; a stroke fixes its tab and records it",
    { platforms: ["tauri"] },
    async ({ folder, screen, tauri }) => {
      writeFileSync(join(folder, "aaa-sketch.excalidraw"), JSON.stringify({
        type: "excalidraw",
        version: 2,
        elements: [{ id: "original", type: "rectangle", x: 0, y: 0, width: 10, height: 10 }],
        appState: {},
        files: {},
      }));
      await openFolder(tauri, folder);
      await inTree(screen, "aaa-sketch.excalidraw").tap();
      await expect
        .poll(() => tauri.evalJs(`(() => { ${WITH_FRAME} return !!frame?.contentDocument.querySelector('canvas.interactive'); })()`), { timeout: 30_000 })
        .toBe(true);
      const isTemporary = `String(document.querySelector('[data-tab-id$="aaa-sketch.excalidraw"] [data-preview]') !== null)`;
      expect(await settled(async () => [String(await tauri.evalJs(isTemporary)), await recentPaths(tauri)], { quietMs: 2_000 })).toEqual(["true", []]);

      await drawRectangle(tauri);
      await expect.poll(() => recentPaths(tauri), { timeout: 15_000 }).toEqual(["aaa-sketch.excalidraw"]);
      expect(String(await tauri.evalJs(isTemporary))).toBe("false");
      // The next click in the tree leaves the drawing in its tab.
      await inTree(screen, "notes.md").tap();
      await expect.poll(async () => Number(await tauri.evalJs(`document.querySelectorAll('[data-tab-id]').length`)), { timeout: 15_000 }).toBe(2);
      expect(await recentPaths(tauri)).toEqual(["aaa-sketch.excalidraw"]);
    },
  );
});

describe("quick-open-file: the search keys on the start screen (MRK-262)", () => {
  const NEEDS_FOLDER = "Open a folder to search its files.";
  const searches: { keys: string; init: KeyboardEventInit; text: string }[] = [
    { keys: "Ctrl+P", init: { key: "p", code: "KeyP" }, text: NEEDS_FOLDER },
    { keys: "Ctrl+Shift+F", init: { key: "F", code: "KeyF", shiftKey: true }, text: NEEDS_FOLDER },
    { keys: "Ctrl+Alt+O", init: { key: "o", code: "KeyO", altKey: true }, text: NEEDS_FOLDER },
    { keys: "Ctrl+Shift+O", init: { key: "O", code: "KeyO", shiftKey: true }, text: "Open a document to see its symbols." },
  ];

  for (const { keys, init, text } of searches) {
    test(
      `${keys} says what is missing, and Escape closes it`,
      { platforms: ["tauri"] },
      async ({ folder, screen, tauri }) => {
        void folder;
        await tauri.evalJs(`document.querySelector('.empty-shortcuts-hint').focus(); 'focused'`);
        await pressKeys(tauri, init);
        const panel = screen.getByRole("dialog");
        await expect(panel.getByText(text)).toBeVisible();
        await expect(panel.getByRole("button", "Open Folder")).toBeVisible();
        await tauri.evalJs(
          `document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); 'pressed'`,
        );
        await expect(panel).toBeHidden();
        await expect
          .poll(async () => String(await tauri.evalJs(`String(document.activeElement.matches('.empty-shortcuts-hint'))`)), { timeout: 10_000 })
          .toBe("true");
      },
    );
  }

  test(
    "Ctrl+P stays while a folder opens, and shows its files",
    { platforms: ["tauri"] },
    async ({ folder, screen, tauri }) => {
      await pressKeys(tauri, { key: "p", code: "KeyP" });
      const panel = screen.getByRole("dialog");
      await expect(panel.getByText(NEEDS_FOLDER)).toBeVisible();
      await openFolder(tauri, folder);
      await expect(panel.getByText(NEEDS_FOLDER)).toBeHidden();
      await expect.poll(() => quickOpenNames(tauri), { timeout: 15_000 }).toContain("guide.adoc");
    },
  );
});
