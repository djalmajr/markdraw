// MRK-204 — a save writes the new text beside the file and replaces it.
//
// What only the real app shows: the frontend gets the same events as before (the
// document, never the file of the save), still knows its own save from a change
// made by another program, and still follows the document after it was replaced.
// The folder is opened through a link, which must stay a link. The rules of the
// write itself are in apps/desktop/src-tauri/src/safe_write.rs.
import {
  lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { settled } from "./support/settled.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "save-replaces-file");

const test = base.extend<{ folder: { real: string; link: string } }>({
  folder: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    const folder = { real: join(root, "real"), link: join(root, "link") };
    try {
      mkdirSync(folder.real);
      writeFileSync(join(folder.real, "notes.md"), "start");
      writeFileSync(join(folder.real, ".hidden.md"), "hidden");
      symlinkSync(folder.real, folder.link, "dir");
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(folder.link)}); 'opened'`,
      );
      await expect(screen.getByRole("navigation").getByText("notes.md")).toBeVisible();
      await use(folder);
    } finally {
      await tauri.evalJs(`(() => { window.__saveProbe?.stop(); return 'stopped'; })()`);
      rmSync(root, { recursive: true, force: true });
    }
  },
});

/** Records every path the app is told about and every name the page shows. */
const START_PROBE = `(async () => {
  const seen = { paths: new Set(), temporary: false };
  const look = () => { if (document.body.textContent.includes('.markdraw-save-')) seen.temporary = true; };
  const observer = new MutationObserver(look);
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  const offs = [];
  for (const name of ['fs-change', 'fs-tree-change']) {
    offs.push(await window.__TAURI__.event.listen(name, (event) => event.payload.paths.forEach((path) => seen.paths.add(name + ' ' + path))));
  }
  window.__saveProbe = { seen, stop: () => { observer.disconnect(); offs.forEach((off) => off()); } };
  return 'started';
})()`;

const probe = async (tauri: Tauri) =>
  JSON.parse(
    String(
      await tauri.evalJs(
        `(() => { const { seen } = window.__saveProbe; return JSON.stringify({ paths: [...seen.paths].sort(), temporary: seen.temporary }); })()`,
      ),
    ),
  ) as { paths: string[]; temporary: boolean };

const editorText = async (tauri: Tauri) =>
  String(await tauri.evalJs(`(() => document.querySelector('.cm-content')?.textContent ?? '')()`));

const type = async (tauri: Tauri, text: string) =>
  expect(
    await tauri.evalJs(
      `(() => { document.querySelector('.cm-content').focus(); return document.execCommand('insertText', false, ${JSON.stringify(text)}); })()`,
    ),
  ).toBe(true);

describe("edit-save-document: a save replaces the file in one step (MRK-204)", () => {
  test(
    "edit-save-document: two saves through a linked folder report only the document, and a change from outside still arrives",
    { platforms: ["tauri"] },
    async ({ screen, tauri, folder }) => {
      const doc = join(folder.real, "notes.md");
      // Hidden files are shown by default: the file of the save would be too.
      await expect(screen.getByRole("navigation").getByText(".hidden.md")).toBeVisible();
      await screen.getByRole("navigation").getByText("notes.md").doubleTap();
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
      await screen.getByRole("tab", "Edit").tap();
      await expect.poll(() => editorText(tauri), { timeout: 10_000 }).toBe("start");
      expect(await tauri.evalJs(START_PROBE)).toBe("started");

      let text = "start";
      for (const typed of ["1", "2"]) {
        const before = statSync(doc, { bigint: true }).ino;
        await type(tauri, typed);
        await expect.poll(() => editorText(tauri), { timeout: 5_000 }).not.toBe(text);
        text = await editorText(tauri);
        // Autosave waits 1 s after the last key.
        await expect.poll(() => readFileSync(doc, "utf8"), { timeout: 10_000 }).toBe(text);
        expect(statSync(doc, { bigint: true }).ino).not.toBe(before);
        // Longer than the delay of both watchers: the echo changed nothing.
        expect(await settled(() => editorText(tauri), { quietMs: 2_000 })).toBe(text);
      }

      const path = join(folder.link, "notes.md");
      expect(await probe(tauri)).toEqual({
        paths: [`fs-change ${path}`, `fs-tree-change ${path}`],
        temporary: false,
      });
      expect(readdirSync(folder.real).sort()).toEqual([".hidden.md", "notes.md"]);
      expect(lstatSync(folder.link).isSymbolicLink()).toBe(true);

      writeFileSync(doc, "from another program");
      await expect.poll(() => editorText(tauri), { timeout: 10_000 }).toBe("from another program");
    },
  );

  // The page calls and does not wait, as an autosave followed by Ctrl+S or by a
  // rename. The rules are tested in apps/desktop/src-tauri/src/file_queue.rs;
  // only the real webview shows that its calls arrive in the order it made them.
  test(
    "edit-save-document: calls made in a row take effect in the order the page made them",
    { platforms: ["tauri"] },
    async ({ tauri, folder }) => {
      // The 50 rounds go on in the page, and the test asks for the answer: on a
      // busy disk they take longer than one command may wait.
      expect(await tauri.evalJs(`(() => { window.__savesInARow = null; void (async () => {
        const { invoke } = window.__TAURI__.core;
        const root = ${JSON.stringify(folder.real)};
        const wrong = [];
        for (let round = 0; round < 50; round++) {
          const from = 'order-' + round + '.md';
          const to = 'moved-' + round + '.md';
          const calls = [];
          // The older texts are longer, so they take longer to reach the disk.
          for (let i = 0; i < 8; i++) {
            calls.push(invoke('write_file', { path: root + '/' + from, content: round + '-' + i + 'x'.repeat((7 - i) * 20000) }));
          }
          calls.push(invoke('rename_file', { root, oldRelative: from, newRelative: to }));
          await Promise.all(calls);
          const text = await invoke('read_file', { path: root + '/' + to });
          if (text !== round + '-7') wrong.push(round + ': ' + text.slice(0, 8));
        }
        return wrong;
      })().then((wrong) => { window.__savesInARow = JSON.stringify(wrong); }, (error) => { window.__savesInARow = 'failed: ' + error; }); return 'started'; })()`)).toBe("started");
      await expect.poll(() => tauri.evalJs(`(() => window.__savesInARow)()`), { timeout: 30_000 }).toBe("[]");
      const names = readdirSync(folder.real);
      expect(names.filter((name) => name.startsWith("order-"))).toEqual([]);
      expect(names.filter((name) => name.startsWith("moved-"))).toHaveLength(50);
    },
  );
});
