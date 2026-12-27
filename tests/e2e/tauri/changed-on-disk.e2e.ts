// MRK-198 and MRK-239 — a save never erases what changed on the disk, nor the
// line ends.
//
// Only the real app shows that the watchers of the system bring the change of
// another program to the notice, that our own saves never do, and that the three
// buttons fit a narrow pane. Every order of saves, choices, panes and texts is in
// packages/ui/src/components/pane-notice.vtest.tsx, and the ones of a drawing in
// drawing-notice.vtest.tsx.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { drawRectangle, elementIds, WITH_FRAME } from "./support/drawing.ts";
import { settled } from "./support/settled.ts";

type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TestFixtures & TauriFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "changed-on-disk");
const START = "one\r\ntwo\r\n";

const test = base.extend<{ doc: string }>({
  doc: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    const doc = join(root, "notes.md");
    writeFileSync(doc, START);
    try {
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await screen.getByRole("navigation").getByText("notes.md").doubleTap();
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
      await screen.getByRole("tab", "Edit").tap();
      await expect.poll(() => lines(tauri), { timeout: 10_000 }).toEqual(["one", "two", ""]);
      await use(doc);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

const NOTICE = `[data-pane-index="0"] [data-slot="pane-notice"]`;
const CHANGED = "“notes.md” could not be saved. The file was changed somewhere else after the last save. Your text is still here.";
const SLOW = "“notes.md” is still being saved. The disk is taking longer than usual.";

/** The lines the editor shows. */
const lines = async (tauri: Tauri) =>
  JSON.parse(String(await tauri.evalJs(
    `(() => JSON.stringify([...document.querySelectorAll('[data-pane-index="0"] .cm-line')].map((line) => line.textContent)))()`,
  ))) as string[];
const notice = (tauri: Tauri) => tauri.evalJs(`(() => document.querySelector('${NOTICE} [role="alert"]')?.textContent ?? null)()`);
const buttons = async (tauri: Tauri) =>
  JSON.parse(String(await tauri.evalJs(
    `(() => JSON.stringify([...document.querySelectorAll('${NOTICE} button')].map((button) => button.textContent)))()`,
  ))) as string[];

/** Types at the start of the document. */
const type = async (tauri: Tauri, text: string) => {
  expect(await tauri.evalJs(`(() => {
    document.querySelector('[data-pane-index="0"] .cm-content').focus();
    return document.execCommand('insertText', false, ${JSON.stringify(text)});
  })()`)).toBe(true);
};
const firstLine = async (tauri: Tauri) => (await lines(tauri))[0];

/** Unsaved text here, and another program writes the file before the autosave,
 *  which waits 1 s after the last key. */
async function conflict(tauri: Tauri, doc: string): Promise<string> {
  await type(tauri, "X");
  writeFileSync(doc, "outside\r\n");
  await expect.poll(() => notice(tauri), { timeout: 10_000 }).toBe(CHANGED);
  expect(readFileSync(doc, "utf8")).toBe("outside\r\n");
  const mine = await firstLine(tauri);
  expect(mine).toContain("X");
  return mine!;
}

describe("edit-save-document: the file changed on the disk (MRK-198, MRK-239)", () => {
  test(
    "edit-save-document: typing alone saves by itself with no notice, and one letter changes one line of the file",
    { platforms: ["tauri"] },
    async ({ tauri, doc }) => {
      await tauri.evalJs(`(() => {
        window.__notices = [];
        new MutationObserver(() => {
          const text = document.querySelector('[data-slot="pane-notice"] .pane-notice-text')?.textContent;
          if (text && !window.__notices.includes(text)) window.__notices.push(text);
        }).observe(document.body, { childList: true, subtree: true, characterData: true });
        return 'watching';
      })()`);
      for (const key of ["a", "b", "c"]) {
        await type(tauri, key);
        await expect.poll(async () => readFileSync(doc, "utf8") === `${await firstLine(tauri)}\r\ntwo\r\n`, { timeout: 10_000 }).toBe(true);
      }
      // A write that takes over 5 s on a busy computer says so, and it is right.
      const notices = JSON.parse(String(await tauri.evalJs("JSON.stringify(window.__notices)"))) as string[];
      expect(notices.filter((text) => text !== SLOW)).toEqual([]);
    },
  );

  test(
    "edit-save-document: Keep my text writes it over the change, and the next edits are saved alone",
    { platforms: ["tauri"] },
    async ({ screen, tauri, doc }) => {
      const mine = await conflict(tauri, doc);
      expect(await buttons(tauri)).toEqual(["Keep my text", "Use the one on disk", "Save a copy…"]);
      await screen.getByRole("button", "Keep my text").tap();
      await expect.poll(() => readFileSync(doc, "utf8"), { timeout: 10_000 }).toBe(`${mine}\r\ntwo\r\n`);
      await expect.poll(() => notice(tauri), { timeout: 10_000 }).toBeNull();
      await type(tauri, "Y");
      await expect.poll(() => readFileSync(doc, "utf8").includes("Y"), { timeout: 10_000 }).toBe(true);
      expect(await notice(tauri)).toBeNull();
    },
  );

  test(
    "edit-save-document: Use the one on disk shows it, and Undo brings the text back",
    { platforms: ["tauri"] },
    async ({ screen, tauri, doc }) => {
      const mine = await conflict(tauri, doc);
      await screen.getByRole("button", "Use the one on disk").tap();
      await expect.poll(() => lines(tauri), { timeout: 10_000 }).toEqual(["outside", ""]);
      await expect.poll(() => notice(tauri), { timeout: 10_000 }).toBeNull();
      await screen.getByRole("button", "Undo").tap();
      await expect.poll(() => lines(tauri), { timeout: 10_000 }).toEqual([mine, "two", ""]);
      await expect.poll(() => readFileSync(doc, "utf8"), { timeout: 10_000 }).toBe(`${mine}\r\ntwo\r\n`);
    },
  );

  test(
    "edit-save-document: the notice leaves when the other program puts the last saved text back",
    { platforms: ["tauri"] },
    async ({ tauri, doc }) => {
      const mine = await conflict(tauri, doc);
      writeFileSync(doc, START);
      await expect.poll(() => notice(tauri), { timeout: 10_000 }).toBeNull();
      await expect.poll(() => readFileSync(doc, "utf8"), { timeout: 10_000 }).toBe(`${mine}\r\ntwo\r\n`);
    },
  );

  test(
    "edit-save-document: our own last text, taken away and put back by another program, is not replaced",
    { platforms: ["tauri"] },
    async ({ tauri, doc }) => {
      await type(tauri, "V");
      await expect.poll(() => readFileSync(doc, "utf8") === START, { timeout: 10_000 }).toBe(false);
      const ours = readFileSync(doc, "utf8");
      // `git stash`: the clean tab shows the older text.
      writeFileSync(doc, START);
      await expect.poll(() => lines(tauri), { timeout: 10_000 }).toEqual(["one", "two", ""]);
      await type(tauri, "X");
      // `git stash pop`, before the autosave.
      writeFileSync(doc, ours);
      await expect.poll(() => notice(tauri), { timeout: 10_000 }).toBe(CHANGED);
      expect(await settled(async () => readFileSync(doc, "utf8"), { quietMs: 2_000 })).toBe(ours);
      expect(await firstLine(tauri)).toContain("X");
    },
  );

  test(
    "edit-save-document: the three buttons fit a pane of 360 px",
    { platforms: ["tauri"] },
    async ({ tauri, doc }) => {
      await conflict(tauri, doc);
      const seen = JSON.parse(String(await tauri.evalJs(`(() => {
        const strip = document.querySelector('${NOTICE}');
        const pane = strip.closest('.pane-view');
        const style = pane.getAttribute('style');
        pane.style.flex = '0 0 360px';
        try {
          const box = pane.getBoundingClientRect();
          const parts = [strip.querySelector('p'), ...strip.querySelectorAll('button')].map((el) => el.getBoundingClientRect());
          return JSON.stringify({
            parts: parts.length,
            inside: parts.every((part) => part.width > 0 && part.height > 0 && part.left >= box.left && part.right <= box.right),
            cut: strip.scrollWidth > strip.clientWidth,
          });
        } finally {
          if (style === null) pane.removeAttribute('style'); else pane.setAttribute('style', style);
        }
      })()`)));
      expect(seen).toEqual({ parts: 4, inside: true, cut: false });
    },
  );
});

describe("open-media-and-diagram-files: the file of a drawing changed on the disk (MRK-198)", () => {
  const scene = (id: string) => JSON.stringify({
    type: "excalidraw", version: 2, source: "somebody else", appState: { viewBackgroundColor: "#ffffff" }, files: {},
    elements: [{
      id, type: "rectangle", x: 20, y: 20, width: 60, height: 40, angle: 0,
      strokeColor: "#1e1e1e", backgroundColor: "transparent", fillStyle: "solid",
      strokeWidth: 2, strokeStyle: "solid", roughness: 1, opacity: 100, groupIds: [],
      frameId: null, index: "a0", roundness: null, seed: 1, version: 1, versionNonce: 1,
      isDeleted: false, boundElements: [], updated: 1, link: null, locked: false,
    }],
  });

  test(
    "open-media-and-diagram-files: strokes save alone; over an outside change they wait, and each button does what it says",
    { platforms: ["tauri"] },
    async ({ screen, tauri, doc }) => {
      const path = join(dirname(doc), "sketch.excalidraw");
      writeFileSync(path, scene("original"));
      const row = screen.getByRole("navigation").getByText("sketch.excalidraw");
      await expect(row).toBeVisible({ timeout: 10_000 });
      await row.doubleTap();
      await expect
        .poll(() => tauri.evalJs(`(() => { ${WITH_FRAME} return !!frame?.contentDocument.querySelector('canvas.interactive'); })()`), { timeout: 30_000 })
        .toBe(true);

      // Two strokes in a row, with the events of our own writes between them.
      await drawRectangle(tauri);
      await expect.poll(() => elementIds(path).length, { timeout: 10_000 }).toBe(2);
      await drawRectangle(tauri);
      await expect.poll(() => elementIds(path).length, { timeout: 10_000 }).toBe(3);
      expect(await notice(tauri)).toBeNull();

      writeFileSync(path, scene("outside"));
      await drawRectangle(tauri);
      await expect.poll(() => notice(tauri), { timeout: 10_000 }).toBe(
        "“sketch.excalidraw” could not be saved. The file was changed somewhere else after the last save. Your drawing is still here.",
      );
      expect(elementIds(path)).toEqual(["outside"]);
      expect(await buttons(tauri)).toEqual(["Keep mine", "Use the one on disk", "Save a copy…"]);
      await screen.getByRole("button", "Keep mine").tap();
      await expect.poll(() => elementIds(path).length, { timeout: 10_000 }).toBe(4);
      await expect.poll(() => notice(tauri), { timeout: 10_000 }).toBeNull();

      writeFileSync(path, scene("outside again"));
      await drawRectangle(tauri);
      await expect.poll(() => notice(tauri), { timeout: 10_000 }).toContain("sketch.excalidraw");
      await screen.getByRole("button", "Use the one on disk").tap();
      await screen.getByRole("button", "Drop the changes").tap();
      await expect.poll(() => notice(tauri), { timeout: 10_000 }).toBeNull();
      // The canvas shows the file: the next stroke is added to it.
      await drawRectangle(tauri);
      await expect.poll(() => elementIds(path).length, { timeout: 10_000 }).toBe(2);
      expect(elementIds(path)[0]).toBe("outside again");
    },
  );
});
