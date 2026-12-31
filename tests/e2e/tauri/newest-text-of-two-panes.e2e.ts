// MRK-256 — with one file in both panes, a click never writes the older text over
// the newer one.
//
// Only the real app shows it with real clicks, two real editors and the watcher
// of the system. Every other way back to the older text, the tabs of one pane, the
// questions and what happens to the file meanwhile are in
// packages/ui/src/components/pane-notice.vtest.tsx.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { settled } from "./support/settled.ts";

type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TestFixtures & TauriFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "newest-text-of-two-panes");
const CHANGED = "“notes.md” could not be saved. The file was changed somewhere else after the last save. Your text is still here.";

/** notes.md in both panes, both in Edit, with nothing unsaved. */
const test = base.extend<{ doc: string }>({
  doc: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    const doc = join(root, "notes.md");
    writeFileSync(doc, "start\n");
    try {
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      const row = screen.getByRole("navigation").getByText("notes.md");
      await row.doubleTap();
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
      await screen.getByRole("tab", "Edit").tap();
      await expect.poll(() => firstLine(tauri, 0), { timeout: 10_000 }).toBe("start");
      await screen.getByRole("button", /split editor/i).tap();
      await row.doubleTap();
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
      await screen.getByRole("tab", "Edit").tap();
      await expect.poll(() => firstLine(tauri, 1), { timeout: 10_000 }).toBe("start");
      await use(doc);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

const firstLine = (tauri: Tauri, pane: number) =>
  tauri.evalJs(`(() => document.querySelector('[data-pane-index="${pane}"] .cm-line')?.textContent ?? null)()`);
const notice = (tauri: Tauri, pane: number) =>
  tauri.evalJs(`(() => document.querySelector('[data-pane-index="${pane}"] [data-slot="pane-notice"] .pane-notice-text')?.textContent ?? null)()`);
const activePane = async (tauri: Tauri) =>
  Number(await tauri.evalJs(`(() => String([...document.querySelectorAll('[data-pane-index]')].findIndex((pane) => pane.classList.contains('pane-view-active'))))()`));

/** Page code: a click in the text of a pane, as the person makes it, and typing. */
const PERSON = `
  const text = (pane) => document.querySelector('[data-pane-index="' + pane + '"] .cm-content');
  const pause = () => new Promise((resolve) => setTimeout(resolve, 50));
  const click = async (pane) => {
    // At the start of the line. With the default \`detail\` of 0 the editor takes the
    // press for a triple click, and the next typing replaces the line.
    const line = text(pane).querySelector('.cm-line');
    const box = line.getBoundingClientRect();
    const aimed = { bubbles: true, cancelable: true, button: 0, detail: 1, clientX: box.left + 1, clientY: box.top + box.height / 2 };
    for (const type of ['mousedown', 'mouseup', 'click']) line.dispatchEvent(new MouseEvent(type, aimed));
    text(pane).focus();
    await pause();
  };
  const type = async (pane, typed) => {
    await click(pane);
    if (!document.execCommand('insertText', false, typed)) throw new Error('nothing was typed');
    await pause();
  };`;

/** "one" in pane 1, "two" in pane 2 and a click in pane 1, in one script: the
 *  round trips of the test could take longer than the second of the autosave. */
async function typeInBothAndClickBack(tauri: Tauri, doc: string): Promise<void> {
  const took = Number(await tauri.evalJs(`(async () => {
    ${PERSON}
    const start = performance.now();
    await type(0, 'one ');
    await type(1, 'two ');
    await click(0);
    return String(performance.now() - start);
  })()`));
  // Otherwise a text was saved before the click, and this proves nothing.
  expect(took).toBeLessThan(1_000);
  expect(readFileSync(doc, "utf8")).toBe("start\n");
  await expect.poll(() => activePane(tauri), { timeout: 10_000 }).toBe(0);
  // Each text was added to the line, and no click took anything away.
  expect([await firstLine(tauri, 0), await firstLine(tauri, 1)]).toEqual(["one start", "two start"]);
}

describe("edit-save-document: one file in two panes, with a text in each (MRK-256)", () => {
  test(
    "edit-save-document: a click in the pane with the older text writes nothing; the newer is saved, and the older asks",
    { platforms: ["tauri"] },
    async ({ tauri, doc }) => {
      await typeInBothAndClickBack(tauri, doc);
      await expect.poll(() => notice(tauri, 0), { timeout: 10_000 }).toBe(CHANGED);
      expect(readFileSync(doc, "utf8")).toBe("two start\n");
      // Another click, now with the notice there.
      await tauri.evalJs(`(async () => { ${PERSON} await click(1); await click(0); return 'clicked'; })()`);
      expect(await settled(async () => readFileSync(doc, "utf8"), { quietMs: 2_500 })).toBe("two start\n");
      expect([await firstLine(tauri, 0), await firstLine(tauri, 1)]).toEqual(["one start", "two start"]);
      expect([await notice(tauri, 0), await notice(tauri, 1)]).toEqual([CHANGED, null]);
    },
  );

  test(
    "edit-save-document: typing again in the older text does not replace the newer one; \"Keep my text\" does",
    { platforms: ["tauri"] },
    async ({ screen, tauri, doc }) => {
      await typeInBothAndClickBack(tauri, doc);
      await expect.poll(() => readFileSync(doc, "utf8"), { timeout: 10_000 }).toBe("two start\n");
      await tauri.evalJs(`(async () => { ${PERSON} await type(0, 'more '); return 'typed'; })()`);
      await expect.poll(() => notice(tauri, 0), { timeout: 10_000 }).toBe(CHANGED);
      expect(await settled(async () => readFileSync(doc, "utf8"), { quietMs: 2_500 })).toBe("two start\n");
      expect([await firstLine(tauri, 0), await firstLine(tauri, 1)]).toEqual(["more one start", "two start"]);
      await screen.getByRole("button", "Keep my text").tap();
      await expect.poll(() => readFileSync(doc, "utf8"), { timeout: 10_000 }).toBe("more one start\n");
      await expect.poll(() => notice(tauri, 0), { timeout: 10_000 }).toBeNull();
    },
  );

  // The notice comes about a second after the save of the newer text. The key has
  // to arrive before it, so the page says when that text is saved, and what was on
  // the screen at the key.
  test(
    "edit-save-document: Ctrl+S in the older text, just after the newer was saved, writes nothing and asks",
    { platforms: ["tauri"] },
    async ({ screen, tauri, doc }) => {
      await typeInBothAndClickBack(tauri, doc);
      await tauri.evalJs(`(async () => {
        window.__noticeAtSave = null;
        window.addEventListener('keydown', (event) => {
          if (event.key.toLowerCase() !== 's' || !event.ctrlKey) return;
          window.__noticeAtSave = !!document.querySelector('[data-pane-index="0"] [data-slot="pane-notice"]');
        }, true);
        const unsaved = () => document.querySelector('[data-pane-index="1"] .tab-bar-item-dirty');
        if (!unsaved()) throw new Error('the newer text was saved too early');
        const limit = performance.now() + 10_000;
        while (unsaved()) {
          if (performance.now() > limit) throw new Error('the newer text was not saved');
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        return 'saved';
      })()`);
      await screen.getByRole("navigation").press("Control+s");
      // True: the key came too late, and this proves nothing.
      expect(await tauri.evalJs("window.__noticeAtSave")).toBe(false);
      await expect.poll(() => notice(tauri, 0), { timeout: 10_000 }).toBe(CHANGED);
      expect(await settled(async () => readFileSync(doc, "utf8"), { quietMs: 2_500 })).toBe("two start\n");
      expect([await firstLine(tauri, 0), await firstLine(tauri, 1)]).toEqual(["one start", "two start"]);
      expect([await activePane(tauri), await notice(tauri, 1)]).toEqual([0, null]);
    },
  );
});

describe("split-panes: one file in two panes, each with its own steps to undo (MRK-420)", () => {
  test(
    "split-panes: after both are saved, Undo and Redo of a pane act on what was written in it",
    { platforms: ["tauri"] },
    async ({ tauri, doc }) => {
      const both = async () => [await firstLine(tauri, 0), await firstLine(tauri, 1)];
      const saved = (line: string) => expect.poll(
        async () => [readFileSync(doc, "utf8"), ...await both()], { timeout: 15_000 },
      ).toEqual([`${line}\n`, line, line]);
      const press = async (pane: number, name: "Redo" | "Undo") => {
        const button = `document.querySelector('[data-pane-index="${pane}"] button[aria-label="${name}"]')`;
        await expect.poll(() => tauri.evalJs(`String(${button}?.disabled)`), { timeout: 10_000 }).toBe("false");
        await tauri.evalJs(`(() => { ${button}.click(); return 'pressed'; })()`);
      };
      const type = (pane: number, text: string) =>
        tauri.evalJs(`(async () => { ${PERSON} await type(${pane}, ${JSON.stringify(text)}); return 'typed'; })()`);

      await type(0, "one ");
      await saved("one start");
      await type(1, "two ");
      await saved("two one start");
      await press(0, "Undo");
      await saved("two start");
      await press(1, "Undo");
      await saved("start");
      await press(0, "Redo");
      await saved("one start");
    },
  );
});
