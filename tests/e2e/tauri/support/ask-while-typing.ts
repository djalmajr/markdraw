// A question that opens before the autosave had its turn.
//
// One second after the last key the autosave tries, and a disk that refuses is not
// asked again: from then on nothing writes, whatever the app does with an open
// question. So the last key and the question go in one script, over a file that
// accepts writes.
import { expect } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { settled } from "./settled.ts";

type Tauri = TauriFixtures["tauri"];

/** Page code: the pane in use. Only a split marks it. */
const PANE = `(document.querySelector('.pane-view-active') ?? document)`;

/** Waits until the autosave of a file that is still locked gave up, also the try it
 *  makes when the person comes back to the editor. Call it before the unlock. */
export async function autosaveGaveUp(tauri: Tauri): Promise<void> {
  const notice = await settled(
    () => tauri.evalJs(`(() => ${PANE}.querySelector('[data-slot="pane-notice"] .pane-notice-text')?.textContent ?? null)()`),
    { quietMs: 1_500 },
  );
  expect(notice).toMatch(/could not be saved/);
}

/** Page code, for `typeAndAsk`: the item of an open menu. */
export const pickItem = (name: string) =>
  `(await until(${JSON.stringify(name)}, () => [...document.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent.trim() === ${JSON.stringify(name)}))).click();`;

/** Types "y" in the editor of the active pane and runs `ask`, page code that opens
 *  the question. `until(what, find)` waits for an element, `type(text)` types in the
 *  shown document that has `text`. */
export async function typeAndAsk(tauri: Tauri, ask: string): Promise<void> {
  const took = Number(await tauri.evalJs(`(async () => {
    const until = async (what, find) => {
      const end = performance.now() + 2000;
      for (;;) {
        const found = find();
        if (found) return found;
        if (performance.now() > end) throw new Error('not found: ' + what);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    const type = async (text = '') => {
      const editor = await until('the editor', () => [...${PANE}.querySelectorAll('.cm-content')]
        .find((el) => el.getClientRects().length > 0 && el.textContent.includes(text)));
      editor.focus();
      if (!document.execCommand('insertText', false, 'y')) throw new Error('nothing was typed');
      await new Promise((resolve) => setTimeout(resolve, 50));
    };
    const start = performance.now();
    await type();
    ${ask}
    await until('the question', () => [...document.querySelectorAll('[role="alertdialog"] button')].find((el) => el.textContent.trim() === 'Save and close'));
    return String(performance.now() - start);
  })()`));
  // Otherwise the autosave had its turn before the question, and this proves nothing.
  expect(took).toBeLessThan(1_000);
}
