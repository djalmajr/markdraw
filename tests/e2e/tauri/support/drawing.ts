// The drawing editor of a `.excalidraw` file runs in its own page, in an iframe
// inside shadow roots: these reach its document and the file it writes.
import { readFileSync } from "node:fs";
import type { TauriFixtures } from "e2e-tauri";

/** Finds the Excalidraw iframe inside `root` (page code), through any shadow root, as `frame`. */
export const withFrameIn = (root: string) => `const find = (root) => { for (const el of root.querySelectorAll('*')) { if (el.tagName === 'IFRAME' && el.contentDocument?.querySelector('.excalidraw')) return el; const inner = el.shadowRoot && find(el.shadowRoot); if (inner) return inner; } return null; }; const frame = find(${root});`;
export const WITH_FRAME = withFrameIn("document");

/** Page code: a function that tells whether the canvas shows `count` shapes. */
const showsShapes = (count: number, root: string) => `(async () => { ${withFrameIn(root)}
  const host = frame?.closest('z-frame') ?? frame?.getRootNode().host;
  const scene = await host?.getScene?.().catch(() => null);
  return scene?.elements.length === ${count};
})`;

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
 * With `shown`, the drawing starts in the moment when the canvas shows that many
 * shapes. The wait is in the page: a round trip of the test takes longer. `root` is page
 * code for the element that has the canvas, when there are two.
 */
export const drawRectangle = (tauri: TauriFixtures["tauri"], after = "", shown?: number, root = "document") =>
  tauri.evalJs(
    `(async () => { ${shown === undefined ? "" : `const isShown = ${showsShapes(shown, root)};
      for (let i = 0; i < 2000 && !(await isShown()); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));`}
      ${withFrameIn(root)}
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
      ${after}
      return 'drawn';
    })()`,
  );
