// MRK-167 — an open document always belongs to its own folder.
//
// Opening a second folder selects it in the tree, and the app used to take that
// selection for the folder of the open document. A drawing of the first folder
// was then saved over the file with the same name in the second one, and
// closing the second folder emptied the document of the first: the next
// character typed there replaced the whole file on disk.
//
// The tests read the files on disk, never only the screen. The same rules
// with every consumer of the folder are in
// packages/ui/src/composables/document-root.vtest.ts.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { fileTabs } from "./support/locators.ts";
import { settled } from "./support/settled.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "document-keeps-its-folder");

const NOTES_A = "# Notes of the first folder\n\nText that must survive.\n";
const NOTES_B = "# Notes of the second folder\n\nAnother text.\n";

const sceneFile = (id: string) =>
  JSON.stringify({
    type: "excalidraw",
    version: 2,
    source: "markdraw",
    appState: { viewBackgroundColor: "#ffffff" },
    elements: [
      {
        id, type: "rectangle", x: 20, y: 20, width: 60, height: 40, angle: 0,
        strokeColor: "#1e1e1e", backgroundColor: "transparent", fillStyle: "solid",
        strokeWidth: 2, strokeStyle: "solid", roughness: 1, opacity: 100, groupIds: [],
        frameId: null, index: "a0", roundness: null, seed: 1, version: 1, versionNonce: 1,
        isDeleted: false, boundElements: [], updated: 1, link: null, locked: false,
      },
    ],
    files: {},
  });

interface Folders {
  a: string;
  b: string;
}

const openFolder = (tauri: Tauri, path: string) =>
  tauri.evalJs(
    `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(path)}); 'opened'`,
  );

/** The names of the open folders, in the order of the tree. */
const folderNames = async (tauri: Tauri): Promise<string[]> =>
  JSON.parse(
    String(
      await tauri.evalJs(
        `(() => JSON.stringify(Array.from(document.querySelectorAll('.workspace-root-name')).map((el) => el.textContent.trim())))()`,
      ),
    ),
  ) as string[];

/** The folder the status bar gives to the open document. */
const statusFolder = async (tauri: Tauri): Promise<string> =>
  String(await tauri.evalJs(`(() => document.querySelector('.status-root')?.textContent ?? '')()`));

const test = base.extend<{ folders: Folders }>({
  folders: async ({ app, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    const folders = { a: join(root, "folder-one"), b: join(root, "folder-two") };
    try {
      for (const [path, notes, scene] of [
        [folders.a, NOTES_A, "from-one"],
        [folders.b, NOTES_B, "from-two"],
      ] as const) {
        mkdirSync(path);
        writeFileSync(join(path, "notes.md"), notes);
        writeFileSync(join(path, "sketch.excalidraw"), sceneFile(scene));
      }
      writeFileSync(join(folders.a, "other.md"), "# Other document\n");
      mkdirSync(join(folders.a, "docs"));
      writeFileSync(join(folders.a, "docs", "page.md"), "# Page with a picture\n\n![picture](picture.svg)\n\nEnd");
      writeFileSync(join(folders.a, "docs", "picture.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>');
      await app.clearState();
      await openFolder(tauri, folders.a);
      await expect.poll(() => folderNames(tauri), { timeout: 10_000 }).toEqual(["folder-one"]);
      await use(folders);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

/** Finds the Excalidraw iframe through any shadow root, as `frame`. */
const WITH_FRAME = `const find = (root) => { for (const el of root.querySelectorAll('*')) { if (el.tagName === 'IFRAME' && el.contentDocument?.querySelector('.excalidraw')) return el; const inner = el.shadowRoot && find(el.shadowRoot); if (inner) return inner; } return null; }; const frame = find(document);`;

/** Ids of the elements in a `.excalidraw` file on disk. */
const elementIds = (path: string): string[] =>
  (JSON.parse(readFileSync(path, "utf8")) as { elements: { id: string }[] }).elements.map((el) => el.id);

/**
 * Draws a rectangle in the guest with its own tool and pointer handlers: the
 * rectangle of the toolbar, then press, move and release on the canvas. The
 * engine's pointer does not reach a canvas inside the frame, so the events are
 * dispatched in the guest's document. Pointer capture is refused for a pointer
 * the browser does not know, so it is a no-op here.
 */
const drawRectangle = (tauri: Tauri) =>
  tauri.evalJs(
    `(async () => { ${WITH_FRAME}
      if (!frame) throw new Error('no Excalidraw frame');
      const doc = frame.contentDocument, win = frame.contentWindow;
      const canvas = doc.querySelector('canvas.interactive');
      if (!canvas) throw new Error('no interactive canvas');
      canvas.setPointerCapture = () => {};
      canvas.releasePointerCapture = () => {};
      const pause = () => new Promise((resolve) => setTimeout(resolve, 60));
      doc.querySelector('[data-testid="toolbar-rectangle"]').click();
      await pause();
      const box = canvas.getBoundingClientRect();
      const fire = (target, type, x, y, buttons) => target.dispatchEvent(new win.PointerEvent(type, { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: type === 'pointermove' ? -1 : 0, buttons, clientX: box.left + x, clientY: box.top + y, bubbles: true, cancelable: true, view: win }));
      const x = box.width / 2, y = box.height / 2;
      fire(canvas, 'pointermove', x, y, 0); await pause();
      fire(canvas, 'pointerdown', x, y, 1); await pause();
      fire(canvas, 'pointermove', x + 60, y + 40, 1); await pause();
      fire(canvas, 'pointermove', x + 120, y + 80, 1); await pause();
      fire(canvas, 'pointerup', x + 120, y + 80, 0);
      return 'drawn';
    })()`,
  );

describe("open-file-from-tree: an open document belongs to its own folder", () => {
  test(
    "open-file-from-tree: a drawing is saved in its own folder after another folder with the same file opens",
    { platforms: ["tauri"] },
    async ({ screen, tauri, folders }) => {
      const sketchA = join(folders.a, "sketch.excalidraw");
      const sketchB = join(folders.b, "sketch.excalidraw");
      const originalB = readFileSync(sketchB, "utf8");

      const canvasReady = () =>
        expect
          .poll(() => tauri.evalJs(`(() => { ${WITH_FRAME} return !!frame?.contentDocument.querySelector('canvas.interactive'); })()`), { timeout: 30_000 })
          .toBe(true);

      await screen.getByRole("navigation").getByText("sketch.excalidraw").tap();
      await canvasReady();
      await tauri.evalJs(`(() => { ${WITH_FRAME} frame.contentWindow.__sameGuest = true; })()`);

      await openFolder(tauri, folders.b);
      await expect.poll(() => folderNames(tauri), { timeout: 10_000 }).toEqual(["folder-one", "folder-two"]);
      const sameGuest = await settled(() =>
        tauri.evalJs(`(() => { ${WITH_FRAME} return frame?.contentWindow.__sameGuest === true; })()`),
      );
      await canvasReady();
      await drawRectangle(tauri);

      // The drawing of the first folder keeps what it had and gains one shape.
      // The write is debounced by 400 ms: `settled` waits longer than that.
      const onDisk = async () => ({
        one: elementIds(sketchA).map((id) => (id === "from-one" ? id : "drawn")),
        twoUntouched: readFileSync(sketchB, "utf8") === originalB,
      });
      expect(await settled(onDisk, { quietMs: 2_000 })).toEqual({ one: ["from-one", "drawn"], twoUntouched: true });
      // The canvas the user was looking at is the one that is still there.
      expect(sameGuest).toBe(true);
      expect(await statusFolder(tauri)).toBe("folder-one");

      // The shape just drawn is selected: "add to chat" finds the open diagram.
      await screen.getByRole("navigation").press("Control+i");
      await expect
        .poll(() => tauri.evalJs(`(() => document.body.textContent.includes('sketch.excalidraw:sel'))()`), { timeout: 10_000 })
        .toBe(true);
    },
  );

  test(
    "open-file-from-tree: closing another folder keeps the open document and its text on disk",
    { platforms: ["tauri"] },
    async ({ screen, tauri, folders }) => {
      const notesA = join(folders.a, "notes.md");
      const tree = screen.getByRole("navigation");
      await tree.getByText("other.md").doubleTap();
      await expect(screen.getByRole("heading", "Other document")).toBeVisible();
      await tree.getByText("notes.md").doubleTap();
      await expect(screen.getByRole("heading", "Notes of the first folder")).toBeVisible();

      await openFolder(tauri, folders.b);
      await expect.poll(() => folderNames(tauri), { timeout: 10_000 }).toEqual(["folder-one", "folder-two"]);
      const statusWithBoth = await statusFolder(tauri);

      // The actions of a folder rest at opacity 0 until its header is hovered,
      // which the engine's pointer never does (support/workspace-menu.ts).
      await tauri.evalJs(
        `(() => { const headers = Array.from(document.querySelectorAll('.workspace-root-header')).filter((el) => el.querySelector('.workspace-root-name')?.textContent.trim() === 'folder-two'); if (headers.length !== 1) throw new Error('expected one folder-two, found ' + headers.length); const actions = headers[0].querySelector('.workspace-root-actions'); actions.style.opacity = '1'; actions.style.pointerEvents = 'auto'; })()`,
      );
      const actions = screen.getByRole("button", "Workspace actions");
      await expect(actions).toHaveCount(1);
      await actions.tap();
      await screen.getByRole("menuitem", "Close Workspace").tap();
      await expect.poll(() => folderNames(tauri), { timeout: 10_000 }).toEqual(["folder-one"]);

      await fileTabs(screen, "other.md").tap();
      await expect(screen.getByRole("heading", "Other document")).toBeVisible();
      await fileTabs(screen, "notes.md").tap();
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
      await screen.getByRole("tab", "Edit").tap();
      // The first textbox is the filter of the sidebar.
      const editor = screen.getByRole("textbox").nth(1);
      await editor.press("Control+End");
      await editor.pressSequentially("x");

      await expect.poll(() => readFileSync(notesA, "utf8"), { timeout: 10_000 }).not.toBe(NOTES_A);
      expect(readFileSync(notesA, "utf8")).toBe(`${NOTES_A}x`);
      expect(readFileSync(join(folders.b, "notes.md"), "utf8")).toBe(NOTES_B);
      expect(statusWithBoth).toBe("folder-one");
    },
  );

  test(
    "open-file-from-tree: with another folder selected, a picture comes from the document's folder and a new file goes to the selected one",
    { platforms: ["tauri"] },
    async ({ screen, tauri, folders }) => {
      const tree = screen.getByRole("navigation");
      await tauri.evalJs(
        `(() => { const el = document.querySelector('.tree-item[data-path="docs"] .tree-chevron'); if (!el) throw new Error('folder row docs not found'); el.click(); })()`,
      );
      await tree.getByText("page.md").tap();
      await expect(screen.getByRole("heading", "Page with a picture")).toBeVisible();
      await expect(screen.getByRole("tab", "Edit & Preview")).toBeEnabled();
      await screen.getByRole("tab", "Edit & Preview").tap();
      await openFolder(tauri, folders.b);
      await expect.poll(() => folderNames(tauri), { timeout: 10_000 }).toEqual(["folder-one", "folder-two"]);

      // A second picture, typed now that folder-two is the selected one.
      const editor = screen.getByRole("textbox").nth(1);
      await editor.press("Control+End");
      await editor.pressSequentially(" ![second](picture.svg)");
      await expect.poll(() => readFileSync(join(folders.a, "docs", "page.md"), "utf8"), { timeout: 10_000 }).toMatch(/End !\[second\]\(picture\.svg\)$/);
      const picture = async () =>
        decodeURIComponent(String(await tauri.evalJs(`(() => document.querySelector('img[alt="second"]')?.src ?? '')()`)));
      await expect.poll(picture, { timeout: 10_000 }).not.toBe("");
      expect((await picture()).endsWith(join(folders.a, "docs", "picture.svg"))).toBe(true);

      await tree.press("Control+n");
      const name = tree.getByPlaceholder("name.md");
      await expect(name).toBeVisible();
      await name.fill("fresh.md");
      await name.press("Enter");
      await expect.poll(() => existsSync(join(folders.b, "fresh.md")), { timeout: 10_000 }).toBe(true);
      expect(existsSync(join(folders.a, "docs", "fresh.md"))).toBe(false);
    },
  );
});
