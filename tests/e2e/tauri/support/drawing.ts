// The drawing editor of a `.excalidraw` file runs in its own page, in an iframe
// inside shadow roots: these reach its document and the file it writes.
import { readFileSync } from "node:fs";
import type { TauriFixtures } from "e2e-tauri";

/** Finds the Excalidraw iframe through any shadow root, as `frame`. */
export const WITH_FRAME = `const find = (root) => { for (const el of root.querySelectorAll('*')) { if (el.tagName === 'IFRAME' && el.contentDocument?.querySelector('.excalidraw')) return el; const inner = el.shadowRoot && find(el.shadowRoot); if (inner) return inner; } return null; }; const frame = find(document);`;

/**
 * The ids of the elements in the file. The app writes a file in place (MRK-204),
 * so a read can meet it empty for an instant: that is a value like any other,
 * which `settled` waits to pass and which fails the test when it stays.
 */
export const elementIds = (path: string): string[] => {
  const text = readFileSync(path, "utf8");
  if (text === "") return ["(empty file)"];
  return (JSON.parse(text) as { elements: { id: string }[] }).elements.map((element) => element.id);
};

/**
 * Draws a rectangle in the guest with its own tool and pointer handlers: the
 * rectangle of the toolbar, then press, move and release on the canvas. The
 * engine's pointer does not reach a canvas inside the frame, so the events are
 * dispatched in the guest's document. Pointer capture is refused for a pointer
 * the browser does not know, so it is a no-op here. `after` is code of the page
 * that runs right after the release, before the drawing is written.
 *
 * The guest does not report what is drawn in the first 600 ms after it loads
 * a file (MRK-187), so the drawing starts later than that.
 */
export const drawRectangle = (tauri: TauriFixtures["tauri"], after = "") =>
  tauri.evalJs(
    `(async () => { ${WITH_FRAME}
      if (!frame) throw new Error('no Excalidraw frame');
      const doc = frame.contentDocument, win = frame.contentWindow;
      const canvas = doc.querySelector('canvas.interactive');
      if (!canvas) throw new Error('no interactive canvas');
      await new Promise((resolve) => setTimeout(resolve, 1000));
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
      ${after}
      return 'drawn';
    })()`,
  );
