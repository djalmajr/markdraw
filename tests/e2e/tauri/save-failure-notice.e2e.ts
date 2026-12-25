// MRK-219 — the app says when a document could not be saved.
//
// Only the real app shows that the answer of the disk reaches the page, and
// that the strip fits a narrow pane. The orders of the answers, the tabs, the
// dialog and the renames are in packages/ui/src/components/pane-notice.vtest.tsx
// and apps/desktop/src/lib/folder.test.ts.
//
// The document is read-only as well as its folder: a file that accepts writes
// is written in place when its folder refuses new files (safe_write.rs), so the
// folder alone refuses nothing.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { settled } from "./support/settled.ts";

type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TestFixtures & TauriFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "save-failure-notice");

interface Folder { doc: string; lock: () => void; unlock: () => void }

const test = base.extend<{ folder: Folder }>({
  folder: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    const doc = join(root, "notes.md");
    writeFileSync(doc, "start");
    const folder = {
      doc,
      lock: () => { chmodSync(doc, 0o444); chmodSync(root, 0o555); },
      unlock: () => { chmodSync(root, 0o755); if (existsSync(doc)) chmodSync(doc, 0o644); },
    };
    try {
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await screen.getByRole("navigation").getByText("notes.md").doubleTap();
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
      await screen.getByRole("tab", "Edit").tap();
      await expect.poll(() => editorText(tauri), { timeout: 10_000 }).toBe("start");
      await use(folder);
    } finally {
      // Also when the test fails: a locked folder could not be removed.
      folder.unlock();
      rmSync(root, { recursive: true, force: true });
    }
  },
});

const editorText = async (tauri: Tauri) =>
  String(await tauri.evalJs(`(() => document.querySelector('.cm-content')?.textContent ?? '')()`));

/** Types where the cursor is, without giving the focus to the editor first. */
const typeHere = async (tauri: Tauri, text: string) =>
  expect(await tauri.evalJs(`(() => document.execCommand('insertText', false, ${JSON.stringify(text)}))()`)).toBe(true);

const type = async (tauri: Tauri, text: string) => {
  await tauri.evalJs(`(() => { document.querySelector('.cm-content').focus(); return 'focused'; })()`);
  await typeHere(tauri, text);
};

const NOTICE = `[data-slot="pane-notice"]`;
const noticeTexts = async (tauri: Tauri) =>
  JSON.parse(String(await tauri.evalJs(
    `(() => JSON.stringify([...document.querySelectorAll('${NOTICE} [role="alert"]')].map((el) => el.textContent)))()`,
  ))) as string[];

const REFUSED = "“notes.md” could not be saved. The file or its folder is read-only, or you do not have permission to write there. Your text is still here.";
const CHANGED = "“notes.md” could not be saved. The file was changed somewhere else after the last save. Your text is still here.";

describe("edit-save-document: a save that fails (MRK-219)", () => {
  test(
    "edit-save-document: a folder without write permission shows one notice, and Try again saves when the permission is back",
    { platforms: ["tauri"] },
    async ({ screen, tauri, folder }) => {
      folder.lock();
      await type(tauri, "1");
      const first = await editorText(tauri);
      expect(first).not.toBe("start");
      // Autosave waits 1 s after the last key.
      await expect.poll(() => noticeTexts(tauri), { timeout: 10_000 }).toEqual([REFUSED]);

      // The next refused save leaves the same strip there, and the focus in the text.
      await tauri.evalJs(`(() => {
        const strip = document.querySelector('${NOTICE}');
        window.__notice = { strip, changes: 0 };
        const observer = new MutationObserver((records) => { window.__notice.changes += records.length; });
        observer.observe(strip, { childList: true, subtree: true, characterData: true, attributes: true });
        observer.observe(strip.parentElement, { childList: true });
        return 'watching';
      })()`);
      await type(tauri, "2");
      await expect.poll(() => editorText(tauri), { timeout: 5_000 }).not.toBe(first);
      const text = await editorText(tauri);
      const state = () => tauri.evalJs(`(() => JSON.stringify({
        changes: window.__notice.changes,
        same: document.querySelector('${NOTICE}') === window.__notice.strip,
        inText: document.querySelector('.cm-content').contains(document.activeElement),
      }))()`);
      expect(JSON.parse(String(await settled(state, { quietMs: 3_000 })))).toEqual({ changes: 0, same: true, inText: true });
      expect(await noticeTexts(tauri)).toEqual([REFUSED]);
      expect(readFileSync(folder.doc, "utf8")).toBe("start");

      folder.unlock();
      await screen.getByRole("button", "Try again").tap();
      await expect.poll(() => readFileSync(folder.doc, "utf8"), { timeout: 10_000 }).toBe(text);
      await expect.poll(() => tauri.evalJs(`document.querySelectorAll('${NOTICE}').length`), { timeout: 10_000 }).toBe(0);

      // The button had the focus and is gone: the person goes on typing.
      await expect.poll(
        () => tauri.evalJs(`(() => document.querySelector('.cm-content').contains(document.activeElement))()`),
        { timeout: 5_000 },
      ).toBe(true);
      await typeHere(tauri, "3");
      await expect.poll(() => editorText(tauri), { timeout: 5_000 }).not.toBe(text);
      const last = await editorText(tauri);
      await expect.poll(() => readFileSync(folder.doc, "utf8"), { timeout: 10_000 }).toBe(last);
      expect(await noticeTexts(tauri)).toEqual([]);
    },
  );

  test(
    "edit-save-document: with the document in two panes, the notice stays with the text that is not on the disk",
    { platforms: ["tauri"] },
    async ({ screen, tauri, folder }) => {
      /** The editor text and the notice of each pane. */
      const panes = async () => JSON.parse(String(await tauri.evalJs(
        `(() => JSON.stringify([...document.querySelectorAll('[data-pane-index]')].map((pane) => ({
          text: pane.querySelector('.cm-content')?.textContent ?? null,
          notice: pane.querySelector('${NOTICE} p')?.textContent ?? null,
        }))))()`,
      ))) as { text: string | null; notice: string | null }[];

      folder.lock();
      await type(tauri, "1");
      await expect.poll(() => noticeTexts(tauri), { timeout: 10_000 }).toEqual([REFUSED]);
      const refused = await editorText(tauri);

      await screen.getByRole("button", /split editor/i).tap();
      await expect.poll(async () => (await panes()).length, { timeout: 10_000 }).toBe(2);
      await screen.getByRole("navigation").getByText("notes.md").doubleTap();
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
      await screen.getByRole("tab", "Edit").tap();
      await expect.poll(panes, { timeout: 10_000 }).toEqual([
        { text: refused, notice: REFUSED },
        { text: "start", notice: null },
      ]);

      folder.unlock();
      await tauri.evalJs(`(() => { document.querySelector('[data-pane-index="1"] .cm-content').focus(); return 'focused'; })()`);
      await typeHere(tauri, "2");
      await expect.poll(async () => (await panes())[1]?.text, { timeout: 5_000 }).not.toBe("start");
      const saved = (await panes())[1]!.text!;
      await expect.poll(() => readFileSync(folder.doc, "utf8"), { timeout: 10_000 }).toBe(saved);
      // Longer than the delay of both watchers.
      // The other text is on the disk now: the older one says so and replaces nothing.
      expect(await settled(panes, { quietMs: 2_000 })).toEqual([
        { text: refused, notice: CHANGED },
        { text: saved, notice: null },
      ]);
    },
  );

  test(
    "edit-save-document: two texts of the document as two tabs of one pane, and Try again saves the one on the screen",
    { platforms: ["tauri"] },
    async ({ screen, tauri, folder }) => {
      const tabCount = () => tauri.evalJs(`document.querySelectorAll('[data-pane-index="0"] [data-tab-id]').length`);
      folder.lock();
      await type(tauri, "1");
      await expect.poll(() => noticeTexts(tauri), { timeout: 10_000 }).toEqual([REFUSED]);
      const first = await editorText(tauri);

      await screen.getByRole("button", /split editor/i).tap();
      await expect.poll(() => tauri.evalJs(`document.querySelectorAll('[data-pane-index]').length`), { timeout: 10_000 }).toBe(2);
      await screen.getByRole("navigation").getByText("notes.md").doubleTap();
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
      await screen.getByRole("tab", "Edit").tap();
      const secondText = () => tauri.evalJs(`(() => document.querySelector('[data-pane-index="1"] .cm-content')?.textContent ?? '')()`);
      await expect.poll(secondText, { timeout: 10_000 }).toBe("start");
      await tauri.evalJs(`(() => { document.querySelector('[data-pane-index="1"] .cm-content').focus(); return 'focused'; })()`);
      await typeHere(tauri, "2");
      await expect.poll(() => tauri.evalJs(`document.querySelectorAll('${NOTICE}').length`), { timeout: 10_000 }).toBe(2);
      const second = String(await secondText());
      expect(second).not.toBe(first);

      // The split closes: the app keeps both texts, as two tabs.
      await screen.getByRole("button", /split editor/i).tap();
      await expect.poll(tabCount, { timeout: 10_000 }).toBe(2);
      await tauri.evalJs(`(() => { document.querySelectorAll('[data-pane-index="0"] .tab-bar-item')[1].click(); return 'shown'; })()`);
      await expect.poll(() => editorText(tauri), { timeout: 10_000 }).toBe(second);
      await expect.poll(() => noticeTexts(tauri), { timeout: 10_000 }).toEqual([REFUSED]);

      folder.unlock();
      await screen.getByRole("button", "Try again").tap();
      await expect.poll(() => readFileSync(folder.doc, "utf8"), { timeout: 10_000 }).toBe(second);
      await expect.poll(() => noticeTexts(tauri), { timeout: 10_000 }).toEqual([]);
      await tauri.evalJs(`(() => { document.querySelectorAll('[data-pane-index="0"] .tab-bar-item')[0].click(); return 'shown'; })()`);
      await expect.poll(() => editorText(tauri), { timeout: 10_000 }).toBe(first);
      expect(await noticeTexts(tauri)).toEqual([REFUSED]);
    },
  );

  test(
    "edit-save-document: the notice fits a pane of 360 px, in light and dark",
    { platforms: ["tauri"] },
    async ({ tauri, folder }) => {
      folder.lock();
      await type(tauri, "1");
      await expect.poll(() => noticeTexts(tauri), { timeout: 10_000 }).toEqual([REFUSED]);
      const seen = JSON.parse(String(await tauri.evalJs(`(() => {
        const strip = document.querySelector('${NOTICE}');
        const pane = strip.closest('.pane-view');
        const root = document.documentElement;
        const [style, dark] = [pane.getAttribute('style'), root.classList.contains('dark')];
        pane.style.flex = '0 0 360px';
        try {
          return JSON.stringify([false, true].map((on) => {
            root.classList.toggle('dark', on);
            const box = pane.getBoundingClientRect();
            const parts = [strip.querySelector('p'), ...strip.querySelectorAll('button')].map((el) => el.getBoundingClientRect());
            return {
              width: Math.round(box.width),
              inside: parts.every((part) => part.width > 0 && part.height > 0 && part.left >= box.left && part.right <= box.right),
              below: parts.slice(1).every((part) => part.top >= parts[0].bottom),
              cut: strip.scrollWidth > strip.clientWidth,
              editor: pane.querySelector('.cm-editor').getBoundingClientRect().height > 100,
              color: getComputedStyle(strip).color,
            };
          }));
        } finally {
          root.classList.toggle('dark', dark);
          if (style === null) pane.removeAttribute('style'); else pane.setAttribute('style', style);
        }
      })()`))) as { color: string }[];
      const fits = { width: 360, inside: true, below: true, cut: false, editor: true };
      expect(seen).toEqual(seen.map(({ color }) => ({ ...fits, color })));
      expect(seen).toHaveLength(2);
      expect(seen[0]!.color).not.toBe(seen[1]!.color);
    },
  );
});
