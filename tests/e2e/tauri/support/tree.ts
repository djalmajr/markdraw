// The actions of the file tree, shared by the Tauri e2e tests that move
// entries: Cut and Paste by the row menu, and the pointer drag of a row onto
// another. The row's "More options" button rests at opacity 0 (hover only),
// so the engine's pointer never reveals it — the same reason the other tree
// tests click the button in the page (bugbash/cut-opens-file.e2e.ts,
// keyboard-controls.e2e.ts). What the button starts is the app's own menu;
// the choice in it goes through the engine, as a person's click does.
import { expect } from "e2e";
import type { Screen } from "e2e";
import type { TauriFixtures } from "e2e-tauri";

export type Tauri = TauriFixtures["tauri"];

/** Opens a folder as a workspace through the app's own surface. */
export async function openFolder(tauri: Tauri, path: string): Promise<void> {
  await tauri.evalJs(
    `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(path)}); 'opened'`,
  );
}

/** Every row of the tree that is on screen now, as its workspace-relative
 *  path, sorted. Rows inside a closed folder are not rendered, so expand
 *  first when a row inside one is expected. */
export async function treeRows(tauri: Tauri): Promise<string[]> {
  return (
    JSON.parse(
      String(
        await tauri.evalJs(
          `(() => JSON.stringify([...document.querySelectorAll('nav.file-tree .tree-item')].map((row) => row.dataset.path).filter((path) => path !== undefined).sort()))()`,
        ),
      ),
    ) as string[]
  );
}

/** Opens a folder by its chevron, the click a person makes on the arrow. One that
 *  is open stays: "Paste" opens the folder it pastes into. */
export async function expandRow(tauri: Tauri, path: string): Promise<void> {
  const isOpen = () => tauri.evalJs(`(() => {
    const row = document.querySelector('nav.file-tree .tree-item[data-path=${JSON.stringify(path)}]');
    return row?.dataset.expanded ?? 'no row';
  })()`);
  await expect.poll(isOpen, { timeout: 10_000 }).not.toBe("no row");
  if (await isOpen() !== "true") {
    await tauri.evalJs(`(() => {
      const row = document.querySelector('nav.file-tree .tree-item[data-path=${JSON.stringify(path)}]');
      const chevron = row?.querySelector('.tree-chevron');
      if (!(chevron instanceof HTMLElement)) throw new Error('no chevron for row ' + ${JSON.stringify(path)});
      chevron.click();
      return 'expanded';
    })()`);
  }
  await expect.poll(isOpen, { timeout: 10_000 }).toBe("true");
}

/** Opens the "More options" menu of one row of the tree. */
export async function openRowMenu(tauri: Tauri, path: string): Promise<void> {
  await tauri.evalJs(`(() => {
    const row = document.querySelector('nav.file-tree .tree-item[data-path=${JSON.stringify(path)}]');
    const button = row?.querySelector('button.tree-item-more');
    if (!(button instanceof HTMLElement)) throw new Error('no More options button for row ' + ${JSON.stringify(path)});
    button.click();
    return 'opened';
  })()`);
}

/** Chooses an item of the open menu, waiting for it to be on screen first. */
export async function chooseMenuItem(screen: Screen, name: RegExp): Promise<void> {
  const item = screen.getByRole("menu").getByRole("menuitem", name);
  await expect(item).toBeVisible();
  await item.tap();
}

/** "Cut" in the menu of a row: stages the entry on the move clipboard. The
 *  file stays where it is until a "Paste" happens. */
export async function cutEntry(tauri: Tauri, screen: Screen, path: string): Promise<void> {
  await openRowMenu(tauri, path);
  await chooseMenuItem(screen, /^Cut/);
}

/** "Paste" in the menu of a folder: moves (or copies) what "Cut" staged
 *  into that folder. The item only renders when the clipboard can land
 *  there, so a paste that must not happen is a menu with no such item. */
export async function pasteInto(tauri: Tauri, screen: Screen, folderPath: string): Promise<void> {
  await openRowMenu(tauri, folderPath);
  await chooseMenuItem(screen, /^Paste/);
}

/** Cut one entry, then Paste it into a folder — the whole move by the menu. */
export async function cutAndPaste(
  tauri: Tauri,
  screen: Screen,
  from: string,
  toFolder: string,
): Promise<void> {
  await cutEntry(tauri, screen, from);
  await pasteInto(tauri, screen, toFolder);
}

/** Whether the row is marked as staged on the move clipboard (Cut). */
export async function isCutPending(tauri: Tauri, path: string): Promise<boolean> {
  return (
    String(
      await tauri.evalJs(
        `(() => String(document.querySelector('nav.file-tree .tree-item[data-path=${JSON.stringify(path)}]')?.classList.contains('cut-pending') ?? false))()`,
      ),
    ) === "true"
  );
}

/**
 * Drags one row onto another with pointer events, the way the tree's
 * dnd-kit PointerSensor takes them (packages/ui/src/components/file-tree-item.tsx:
 * every row is draggable, folders and files are drop targets; the move is
 * dispatched from FileTree's onDragEnd). The engine has no mouse to move,
 * so the events go to the page at the rows' real centres, as the mounted
 * tree tests do it (file-tree.vtest.tsx: "the mouse still drags a file
 * into a folder"). It waits in the page for the drag to pick the row up
 * (the overlay label) and for the destination to take the drop highlight,
 * and refuses when neither happens: a drop that never engaged must fail
 * here, not pass on the disk of the source.
 *
 * `noTargetAfter` is for a row that must not take the drop: the pointer goes
 * first over that good folder, whose highlight has to come, and then over
 * `to`, where no row of the tree may keep one. The drop happens there.
 */
export async function dragRow(tauri: Tauri, from: string, to: string, options: { noTargetAfter?: string } = {}): Promise<void> {
  const dropped = await tauri.evalJs(`(async () => {
    const row = (path) => document.querySelector('nav.file-tree .tree-item[data-path=' + JSON.stringify(path) + ']');
    const source = row(${JSON.stringify(from)});
    const target = row(${JSON.stringify(to)});
    if (!source || !target) throw new Error('no such row to drag: ' + ${JSON.stringify(from)} + ' -> ' + ${JSON.stringify(to)});
    const centre = (el) => { const r = el.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; };
    const fire = (targetEl, type, x, y, buttons) => targetEl.dispatchEvent(new PointerEvent(type, {
      pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons,
      clientX: x, clientY: y, bubbles: true, cancelable: true,
    }));
    const waitFor = async (holds, what) => {
      for (let i = 0; i < 40; i += 1) {
        if (holds()) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error('drag did not ' + what + ': ' + ${JSON.stringify(from)} + ' -> ' + ${JSON.stringify(to)});
    };
    // For some milliseconds after a drop the tree takes no new drag: the label of the one
    // before is still there.
    await waitFor(() => document.querySelector('.workspace-root-overlay') === null, 'start: the one before did not end');
    const [sx, sy] = centre(source);
    fire(source, 'pointerdown', sx, sy, 1);
    // The sensor takes its time before a move counts as a drag: the small
    // move after a pause is what the mounted tree tests use to pick a row up.
    await new Promise((resolve) => setTimeout(resolve, 300));
    fire(document, 'pointermove', sx, sy + 8, 1);
    await waitFor(() => document.querySelector('.workspace-root-overlay') !== null, 'pick the row up');
    const takes = (el) => el.closest('.tree-item-wrapper')?.classList.contains('drop-into') ?? false;
    const good = ${JSON.stringify(options.noTargetAfter ?? null)};
    if (good !== null) {
      const [gx, gy] = centre(row(good));
      fire(document, 'pointermove', gx, gy, 1);
      await waitFor(() => takes(row(good)), 'take the drop on ' + good);
    }
    const [tx, ty] = centre(target);
    if (!document.elementsFromPoint(tx, ty).some((el) => target.contains(el))) throw new Error('the pointer does not reach ' + ${JSON.stringify(to)});
    fire(document, 'pointermove', tx, ty, 1);
    if (good === null) await waitFor(() => takes(target), 'take the drop on ' + ${JSON.stringify(to)});
    else await waitFor(() => document.querySelector('.tree-item-wrapper.drop-into') === null, 'lose its highlight on ' + ${JSON.stringify(to)});
    fire(document, 'pointerup', tx, ty, 0);
    return 'dropped';
  })()`);
  expect(String(dropped)).toBe("dropped");
}

/** The text of the editor that is on screen, as the person sees it. */
export async function editorText(tauri: Tauri): Promise<string> {
  return String(
    await tauri.evalJs(
      `(() => { const cm = [...document.querySelectorAll('.cm-content')].find((el) => el.getClientRects().length > 0); return cm ? [...cm.querySelectorAll('.cm-line')].map((line) => line.textContent).join('\\n') : ''; })()`,
    ),
  );
}

/** Types text into the editor the way a person's keys do, through the page's
 *  own insertion: the same path save-replaces-file.e2e.ts uses. */
export async function typeInEditor(tauri: Tauri, text: string): Promise<void> {
  // The editor comes a moment after the mode changed.
  await expect.poll(() => tauri.evalJs("!!document.querySelector('.cm-content')")).toBe(true);
  expect(
    await tauri.evalJs(
      `(() => { document.querySelector('.cm-content').focus(); return document.execCommand('insertText', false, ${JSON.stringify(text)}); })()`,
    ),
  ).toBe(true);
}

/**
 * Types into the editor and pastes what "Cut" staged into the first folder of the
 * tree, with Ctrl+V. Both go in one call to the page: the paste comes a tenth of a
 * second after the text, and the autosave a whole second after it, so the move always
 * finds a text that is not saved, also on a slow computer. Returns the text of the
 * editor right before the paste.
 */
export async function typeThenPaste(tauri: Tauri, text: string, folderPath: string): Promise<string> {
  const shown = await tauri.evalJs(`(async () => {
    const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const nav = document.querySelector('nav.file-tree');
    const press = (key, more) => nav.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...more }));
    nav.focus();
    // The first row is the header of the workspace; the one after it is the first folder.
    press('Home');
    await pause(50);
    press('ArrowDown');
    await pause(100);
    const row = nav.querySelector('.tree-item.focused')?.dataset.path;
    if (row !== ${JSON.stringify(folderPath)}) throw new Error('the focus of the tree is on ' + row);
    const editor = [...document.querySelectorAll('.cm-content')].find((el) => el.getClientRects().length > 0);
    editor.focus();
    if (!document.execCommand('insertText', false, ${JSON.stringify(text)})) throw new Error('the text was refused');
    await pause(100);
    const shown = [...editor.querySelectorAll('.cm-line')].map((line) => line.textContent).join('\\n');
    nav.focus();
    press('v', { ctrlKey: true });
    return shown;
  })()`);
  return String(shown);
}

/** Keeps every notice that comes up, also the ones that leave. A toast
 *  lives eight seconds, but the move that told it may be slow to fail. */
export async function keepNotices(tauri: Tauri): Promise<void> {
  await tauri.evalJs(`(() => {
    window.__moveNotices = [];
    new MutationObserver((changes) => {
      for (const change of changes) {
        for (const node of [...change.addedNodes]) {
          if (!(node instanceof Element)) continue;
          const notices = node.matches('[data-slot="toast"]') ? [node] : [...node.querySelectorAll('[data-slot="toast"]')];
          for (const notice of notices) window.__moveNotices.push(notice.textContent);
        }
      }
    }).observe(document.body, { childList: true, subtree: true });
    return 'kept';
  })()`);
}

/** The kept notices that hold `part` of their text. */
export async function noticesWith(tauri: Tauri, part: string): Promise<string[]> {
  return (
    JSON.parse(String(await tauri.evalJs(`JSON.stringify(window.__moveNotices ?? [])`))) as string[]
  ).filter((text) => text.includes(part));
}
