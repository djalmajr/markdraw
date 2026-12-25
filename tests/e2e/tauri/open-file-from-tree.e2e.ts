// MRK-215 and MRK-216 — files opened one after the other from the tree.
//
// MRK-215: an image and then a PDF (or back) in the same tab left "Unable to
// display" on the screen, because the new file was tried with the address of
// the one before. The workspace is under a dot folder (`.tmp`), so the media
// come through `blob:` addresses, the ones that are revoked.
//
// MRK-191: the same keys on a folder open or close it.
//
// MRK-260: the files opened in tabs of "+" are not taken by the next click.
//
// MRK-216: after a click the focus stays on the clicked row. Enter there
// picked that file up to drag it, and a second Enter dropped it, into another
// folder when the arrows had moved it over one.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { Screen, TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { settled } from "./support/settled.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const SAMPLE = join(PROJECT_ROOT, "apps/desktop/e2e/fixtures/sample-workspace");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "open-file-from-tree");

/** Two files next to each other in the tree, the first right below a folder. */
const FIRST = { name: "aaa-first.md", title: "First of the two" };
const SECOND = { name: "aaa-second.md", title: "Second of the two" };

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    try {
      cpSync(SAMPLE, root, { recursive: true });
      for (const { name, title } of [FIRST, SECOND]) writeFileSync(join(root, name), `# ${title}\n`);
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByRole("navigation").getByText(FIRST.name)).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

interface ViewerState {
  file: string | null;
  messages: string[];
  /** Real width of the image on the screen: 0 when it did not load. */
  image: number | null;
  pages: number;
  /** The toolbar's text, which has the zoom. */
  zoom: string;
}

const readViewer = async (tauri: TauriFixtures["tauri"]): Promise<ViewerState> =>
  JSON.parse(
    String(
      await tauri.evalJs(
        `(() => {
          const viewer = document.querySelector('.media-viewer');
          return JSON.stringify({
            file: viewer?.querySelector('.media-filename')?.textContent ?? null,
            messages: Array.from(viewer?.querySelectorAll('.media-message') ?? []).map((el) => el.textContent),
            image: viewer?.querySelector('img.media-image')?.naturalWidth ?? null,
            pages: viewer?.querySelectorAll('canvas.media-pdf-page').length ?? 0,
            zoom: viewer?.querySelector('.media-toolbar')?.textContent ?? '',
          });
        })()`,
      ),
    ),
  ) as ViewerState;

interface TreeState {
  focus: string | null;
  marked: string | null;
  /** The label that follows a dragged row. */
  dragged: string | null;
  status: string;
}

const readTree = async (tauri: TauriFixtures["tauri"]): Promise<TreeState> =>
  JSON.parse(
    String(
      await tauri.evalJs(
        `(() => JSON.stringify({
          focus: document.activeElement?.dataset?.path ?? null,
          marked: document.querySelector('nav.file-tree .tree-item.focused')?.dataset.path ?? null,
          dragged: document.querySelector('.workspace-root-overlay')?.textContent ?? null,
          status: Array.from(document.querySelectorAll('[id^="dnd-kit-announcement"]')).map((el) => el.textContent).join(''),
        }))()`,
      ),
    ),
  ) as TreeState;

/** The row of a file: the first button with its name inside the tree. */
const rowOf = (screen: Screen, name: string) =>
  // The row holds its "More options" button, so the name goes on after the file's.
  screen.getByRole("navigation").getByRole("button", new RegExp(`^${name.replaceAll(".", "\\.")}( |$)`)).first();

/** A key for whatever has the focus now, as a person's. `press` of the engine
 *  needs an element, and refuses Space on one that is not a button or a field. */
const pressFocused = (tauri: TauriFixtures["tauri"], code: string) =>
  tauri.evalJs(
    `(() => { document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(code === "Space" ? " " : code)}, code: ${JSON.stringify(code)}, bubbles: true, cancelable: true })); return 'ok'; })()`,
  );

/** The tabs in order; a temporary one is in brackets. */
const readTabs = async (tauri: TauriFixtures["tauri"]): Promise<string[]> =>
  JSON.parse(
    String(
      await tauri.evalJs(
        `(() => JSON.stringify(Array.from(document.querySelectorAll('.tab-bar-item')).map((tab) => {
          const name = tab.getAttribute('aria-label');
          return tab.dataset.preview === 'true' ? '[' + name + ']' : name;
        })))()`,
      ),
    ),
  ) as string[];

// MRK-260: a file opened in a tab of "+" entered as a temporary tab, and the next
// click in the tree took the place of the first of them.
describe("open-file-from-tree: the tabs of + stay (MRK-260)", () => {
  test(
    "open-file-from-tree: a click in the tree leaves every file opened in a tab of + where it is",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const tree = screen.getByRole("navigation");
      await tree.getByText("media").doubleTap();
      await expect(tree.getByText("sample.pdf")).toBeVisible();
      const opened: string[] = [];
      for (const name of ["notes.md", "README.md", "sample.png"]) {
        await screen.getByRole("button", "New Tab").last().tap();
        await expect.poll(() => readTabs(tauri)).toEqual([...opened, "New Tab"]);
        await rowOf(screen, name).tap();
        opened.push(name);
        await expect.poll(() => readTabs(tauri)).toEqual(opened);
      }
      await rowOf(screen, "sample.pdf").tap();
      await expect.poll(() => readTabs(tauri)).toEqual([...opened, "[sample.pdf]"]);
      await rowOf(screen, FIRST.name).tap();
      await expect.poll(() => readTabs(tauri)).toEqual([...opened, `[${FIRST.name}]`]);
    },
  );
});

describe("open-file-from-tree: media, and the keys after a click", () => {
  test(
    "open-file-from-tree: an image, a PDF and an image again in the same tab each show their own content",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const tree = screen.getByRole("navigation");
      await tree.getByText("media").doubleTap();
      await expect(tree.getByText("sample.pdf")).toBeVisible();

      const expectShown = async (name: string) => {
        await expect.poll(async () => (await readViewer(tauri)).file, { timeout: 20_000 }).toBe(name);
        const pdf = name.endsWith(".pdf");
        await expect
          .poll(async () => {
            const { image, pages } = await readViewer(tauri);
            return pdf ? pages > 0 : (image ?? 0) > 0;
          }, { timeout: 20_000 })
          .toBe(true);
        // The late answer of the file before must not change the screen either.
        const shown = await settled(() => readViewer(tauri));
        expect(shown.file).toBe(name);
        expect(shown.messages).toEqual([]);
        expect(pdf ? shown.image : shown.pages).toBe(pdf ? null : 0);
      };

      for (const name of ["sample.png", "sample.pdf", "sample.gif"]) {
        await tree.getByText(name).tap();
        await expectShown(name);
      }
      // And with no wait between the clicks.
      for (const names of [["sample.pdf", "sample.png"], ["sample.gif", "sample.pdf"]]) {
        for (const name of names) await tree.getByText(name).tap();
        await expectShown(names.at(-1)!);
      }
    },
  );

  test(
    "open-file-from-tree: a click on the broken image that is open tries it again, and one on a good PDF keeps its zoom",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      const tree = screen.getByRole("navigation");
      const image = join(wsRoot, "media", "sample.png");
      const good = readFileSync(image);
      writeFileSync(image, "not an image");
      await tree.getByText("media").doubleTap();
      await tree.getByText("sample.png").tap();
      await expect
        .poll(async () => (await readViewer(tauri)).messages, { timeout: 20_000 })
        .toEqual(["Unable to display sample.png"]);

      writeFileSync(image, good);
      await tree.getByText("sample.png").tap();
      await expect.poll(async () => (await readViewer(tauri)).image ?? 0, { timeout: 20_000 }).toBeGreaterThan(0);
      expect((await readViewer(tauri)).messages).toEqual([]);

      await tree.getByText("sample.pdf").tap();
      await expect.poll(async () => (await readViewer(tauri)).pages, { timeout: 20_000 }).toBeGreaterThan(0);
      const before = (await settled(() => readViewer(tauri))).zoom;
      await screen.getByRole("button", "Zoom in").tap();
      await expect.poll(async () => (await readViewer(tauri)).zoom).not.toBe(before);
      const zoomed = await settled(() => readViewer(tauri));
      await tree.getByText("sample.pdf").tap();
      expect(await settled(() => readViewer(tauri))).toEqual(zoomed);
    },
  );

  test(
    "open-file-from-tree: after a click and an arrow, Enter and Space open the marked file and pick nothing up",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await rowOf(screen, FIRST.name).tap();
      await expect(screen.getByRole("heading", FIRST.title)).toBeVisible();
      await expect.poll(async () => (await readTree(tauri)).focus).toBe(FIRST.name);

      await rowOf(screen, FIRST.name).press("ArrowDown");
      await expect.poll(async () => (await readTree(tauri)).marked).toBe(SECOND.name);
      await rowOf(screen, FIRST.name).press("Enter");
      await expect(screen.getByRole("heading", SECOND.title)).toBeVisible();

      await rowOf(screen, FIRST.name).press("ArrowUp");
      await expect.poll(async () => (await readTree(tauri)).marked).toBe(FIRST.name);
      await rowOf(screen, FIRST.name).press("Space");
      await expect(screen.getByRole("heading", FIRST.title)).toBeVisible();

      const tree = await settled(() => readTree(tauri));
      expect(tree.dragged).toBeNull();
      expect(tree.status).toBe("");
    },
  );

  test(
    "open-file-from-tree: Enter and Space on the row of a folder open and close it, and pick nothing up",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      const nav = screen.getByRole("navigation");
      await nav.getByText("media").tap();
      await expect.poll(async () => (await readTree(tauri)).marked).toBe("media");
      // A click on a folder gives the focus to the tree itself.
      await nav.press("Enter");
      await expect(nav.getByText("sample.pdf")).toBeVisible();
      await nav.press("Enter");
      await expect(nav.getByText("sample.pdf")).toBeHidden();
      await pressFocused(tauri, "Space");
      await expect(nav.getByText("sample.pdf")).toBeVisible();
      await pressFocused(tauri, "Space");
      await expect(nav.getByText("sample.pdf")).toBeHidden();

      const tree = await settled(() => readTree(tauri));
      expect(tree.marked).toBe("media");
      expect(tree.dragged).toBeNull();
      expect(tree.status).toBe("");
      expect(existsSync(join(wsRoot, "media", "sample.pdf"))).toBe(true);
    },
  );

  test(
    "open-file-from-tree: closing the folder of the clicked file with Enter leaves the arrows working",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("partials").doubleTap();
      await rowOf(screen, "intro.adoc").tap();
      await expect.poll(async () => (await readTree(tauri)).focus).toBe("partials/intro.adoc");

      // Its only file: the folder is the row right above.
      await rowOf(screen, "intro.adoc").press("ArrowUp");
      await expect.poll(async () => (await readTree(tauri)).marked).toBe("partials");
      await rowOf(screen, "intro.adoc").press("Enter");
      await expect(nav.getByText("intro.adoc")).toBeHidden();

      await pressFocused(tauri, "ArrowDown");
      await expect.poll(async () => (await readTree(tauri)).marked).toBe(FIRST.name);
      await pressFocused(tauri, "ArrowUp");
      await expect.poll(async () => (await readTree(tauri)).marked).toBe("partials");
      await pressFocused(tauri, "Enter");
      await expect(nav.getByText("intro.adoc")).toBeVisible();
    },
  );

  test(
    "open-file-from-tree: Enter, arrows over the folders and Enter again leave the file in its folder",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      await rowOf(screen, FIRST.name).tap();
      await expect(screen.getByRole("heading", FIRST.title)).toBeVisible();
      await rowOf(screen, FIRST.name).press("Enter");
      for (let step = 0; step < 4; step += 1) await rowOf(screen, FIRST.name).press("ArrowUp");
      await rowOf(screen, FIRST.name).press("Enter");

      const tree = await settled(() => readTree(tauri));
      expect(tree.dragged).toBeNull();
      expect(tree.status).toBe("");
      expect(readFileSync(join(wsRoot, FIRST.name), "utf8")).toBe(`# ${FIRST.title}\n`);
      for (const folder of ["diagramas", "media", "partials"]) {
        expect(existsSync(join(wsRoot, folder, FIRST.name))).toBe(false);
      }
    },
  );
});
