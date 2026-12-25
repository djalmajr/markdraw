// MRK-126 stage 3 — the card's acceptance run on the real Tauri app: a
// tab's undo history survives a tab switch, a rename-driven reload path and
// a move to the other pane, and a disk change beats the saved history.
// Stages 1-2 are in the app at this baseline (per-tab history store in
// AppState, Editor `installedKey` wiring, rename/move rekey with the
// flush-before-id-change mechanism), so all four tests pass on HEAD.
//
// Baseline contrast (the brief's expectation, asserted in comments per test):
// - tests 1 and 3 FAIL on 6fefc6a (no per-tab history): the MRK-75 content
//   swaps keep every swap out of the history, so the view comes back with an
//   empty one — test 1 fails at `expect(undo).toBeEnabled()` after the round
//   trip, test 3 at the pane-scoped Undo-enabled poll after the move.
// - tests 2 and 4 PASS on 6fefc6a too — they pin behaviour stage 1 must
//   keep (close/reopen starts fresh; a disk change wins with Undo disabled).
//
// Conventions copied from the repo's undo/tab specs: the fixture copy under
// `.tmp` + `__DEV__.openFolder` (bugbash/undo-enabled-after-switch), the
// aimed-caret click + `pressSequentially` typing + per-.cm-line oracle read
// (bugbash/undo-stops-at-history-start), and `waitForDom`/`tabOpen`/the
// unsaved-close dialog flow (mrk-131 close-tabs-unsaved). Undo is driven
// through the toolbar Undo button (aria-label="Undo",
// packages/ui/src/components/editor-toolbar.tsx:75) — the engine's press()
// refuses a Ctrl combination no handler claims. The oracle is the exact
// on-disk original of notes.md read before any interaction, never the app's
// text. NOT YET RUN ON THE APP — the brief forbids running the Tauri e2e in
// this slice; the orchestrator runs the spec serially on HEAD and 6fefc6a.
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { lockFile, staysUnwritten } from "./support/lock-file.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "..",
  "..",
  "..",
);
const SAMPLE = join(
  PROJECT_ROOT,
  "apps/desktop/e2e/fixtures/sample-workspace",
);

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    const root = join(
      PROJECT_ROOT,
      ".tmp",
      "per-document-undo",
      `mrk126-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
    );
    cpSync(SAMPLE, root, { recursive: true });
    try {
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByText("notes.md")).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

// ── DOM readers (the bugbash undo specs' mechanisms, pane-scoped where the
// test splits: with 2 panes there are 2 `.editor-panel` elements, so every
// editor read names its pane via the root's data-pane-index
// (packages/ui/src/components/pane-view.tsx:496)). ──────────────────────

const editorLinesOf = async (
  tauri: TauriFixtures["tauri"],
  paneSelector = ".cm-content",
): Promise<string[]> => {
  const raw = await tauri.evalJs(
    `(() => { const cm = document.querySelector(${JSON.stringify(paneSelector)}); if (!cm) return null; return Array.prototype.slice.call(cm.querySelectorAll('.cm-line')).map(function (el) { return el.textContent || ''; }); })()`,
  );
  if (!Array.isArray(raw)) {
    throw new Error(`editor lines unreadable for ${paneSelector}: ${JSON.stringify(raw)}`);
  }
  return raw.map((line) => String(line));
};

const editorText = async (tauri: TauriFixtures["tauri"]): Promise<string> =>
  String(
    await tauri.evalJs(
      `(() => { const cm = document.querySelector('.cm-content'); return cm ? cm.textContent : ''; })()`,
    ),
  );

const editorLines = (tauri: TauriFixtures["tauri"]) => editorLinesOf(tauri);
const paneEditorLines = (tauri: TauriFixtures["tauri"], paneIndex: number) =>
  editorLinesOf(tauri, `[data-pane-index="${paneIndex}"] .cm-content`);

// The Undo button's state, read through the same two attributes the engine's
// action guard reads before refusing a tap (disabled / aria-disabled="true",
// e2e-tauri src/perform.ts), scoped to one pane's editor panel.
const paneUndoEnabled = async (
  tauri: TauriFixtures["tauri"],
  paneIndex: number,
): Promise<boolean> => {
  const raw = await tauri.evalJs(
    `(() => {
      const panel = document.querySelector('[data-pane-index="${paneIndex}"] .editor-panel');
      if (!panel) return 'no-panel';
      const btns = Array.prototype.slice.call(panel.querySelectorAll('button'));
      const b = btns.find(function (el) { return ((el.getAttribute('aria-label') || el.textContent || '').trim()) === 'Undo'; });
      if (!b) return 'no-button';
      return b.disabled !== true && b.getAttribute('aria-disabled') !== 'true';
    })()`,
  );
  if (typeof raw !== "boolean") {
    throw new Error(`Undo state unreadable in pane ${paneIndex}: ${JSON.stringify(raw)}`);
  }
  return raw;
};

const undoEnabled = (tauri: TauriFixtures["tauri"]) => paneUndoEnabled(tauri, 0);

// Clicks the pane's toolbar Undo button (the production path the toolbar
// wires: the same click the engine performs on getByRole("button","Undo")).
const clickPaneUndo = async (
  tauri: TauriFixtures["tauri"],
  paneIndex: number,
): Promise<void> => {
  const result = await tauri.evalJs(
    `(() => {
      const panel = document.querySelector('[data-pane-index="${paneIndex}"] .editor-panel');
      if (!panel) throw new Error('no editor panel in pane ${paneIndex}');
      const btns = Array.prototype.slice.call(panel.querySelectorAll('button'));
      const b = btns.find(function (el) { return ((el.getAttribute('aria-label') || el.textContent || '').trim()) === 'Undo'; });
      if (!b) throw new Error('Undo button not found');
      if (b.disabled === true || b.getAttribute('aria-disabled') === 'true') throw new Error('Undo disabled');
      b.click();
      return 'clicked';
    })()`,
  );
  if (result !== "clicked") {
    throw new Error(`clickPaneUndo failed: ${JSON.stringify(result)}`);
  }
};

// Polls the live DOM until `body` holds true (the mrk-131 close-tabs-unsaved
// helper): each probe is one short bridge call; the 10s deadline stays above
// the 1s autosave debounce and the watcher's latency.
async function waitForDom(
  tauri: TauriFixtures["tauri"],
  body: string,
  what: string,
): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if ((await tauri.evalJs(`Boolean(${body})`)) === true) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting: ${what}`);
}

// A tab of this file is open in the tab bar (active or not) — the
// `.tab-bar-item[aria-label=…]` read the brief names (only the ACTIVE tab
// renders its "Close Tab" button; an inactive tab is read through the bar).
const tabOpen = (name: string) =>
  `document.querySelector('.tab-bar-item[aria-label=${JSON.stringify(name)}]') !== null`;

const activeTabIs = (name: string) =>
  `document.querySelector('.tab-bar-item-active[aria-label=${JSON.stringify(name)}]') !== null`;

// A single click inside the editor line whose text starts with linePrefix,
// at the "start" or "end" edge (the aimed-coordinate sequence CodeMirror
// handles — a locator tap lands in the middle; the bugbash MRK-130 helper).
async function clickEditorLine(
  tauri: TauriFixtures["tauri"],
  linePrefix: string,
  edge: "start" | "end",
): Promise<void> {
  const result = await tauri.evalJs(
    `(() => {
      const cm = document.querySelector('.cm-content');
      if (!cm) throw new Error('.cm-content not found');
      const lines = Array.prototype.slice.call(cm.querySelectorAll('.cm-line'));
      const line = lines.find(function (el) { return (el.textContent || '').indexOf(${JSON.stringify(linePrefix)}) === 0; });
      if (!line) throw new Error('no editor line starting with ' + ${JSON.stringify(linePrefix)});
      const range = document.createRange();
      range.selectNodeContents(line);
      // A soft-wrapped line has one client rect per visual line: the start
      // is on the first, the end on the last (the bounding rect's right edge
      // would land at the end of the FIRST visual line).
      const rects = range.getClientRects();
      const rect = ${edge === "start" ? "rects[0]" : "rects[rects.length - 1]"};
      const x = ${edge === "start" ? "rect.left + 1" : "rect.right + 1"};
      const y = rect.top + rect.height / 2;
      const plain = { bubbles: true, cancelable: true };
      const aimed = { bubbles: true, cancelable: true, button: 0, detail: 1, clientX: x, clientY: y };
      line.dispatchEvent(new PointerEvent('pointerdown', plain));
      line.dispatchEvent(new MouseEvent('mousedown', aimed));
      line.dispatchEvent(new PointerEvent('pointerup', plain));
      line.dispatchEvent(new MouseEvent('mouseup', aimed));
      line.dispatchEvent(new MouseEvent('click', plain));
      return 'clicked';
    })()`,
  );
  if (result !== "clicked") {
    throw new Error(`clickEditorLine failed: ${JSON.stringify(result)}`);
  }
}

const caretStatus = async (
  tauri: TauriFixtures["tauri"],
  linePrefix: string,
): Promise<string> =>
  String(
    await tauri.evalJs(
      `(() => {
        const cm = document.querySelector('.cm-content');
        if (!cm) return 'no-editor';
        const sel = window.getSelection();
        if (!sel || !sel.rangeCount || !sel.anchorNode) return 'no-selection';
        if (!sel.isCollapsed) return 'range-selected';
        let node = sel.anchorNode;
        let inside = false;
        while (node) { if (node === cm) { inside = true; break; } node = node.parentNode; }
        if (!inside) return 'outside-editor';
        const lines = Array.prototype.slice.call(cm.querySelectorAll('.cm-line'));
        const line = lines.find(function (el) { return (el.textContent || '').indexOf(${JSON.stringify(linePrefix)}) === 0; });
        if (!line) return 'line-gone';
        if (!line.contains(sel.anchorNode)) return 'caret-off-line';
        const r = document.createRange();
        r.setStart(line, 0);
        r.setEnd(sel.anchorNode, sel.anchorOffset);
        return 'caret:' + r.toString();
      })()`,
    ),
  );

// Which panels are on screen (the MRK-130 reader; one pane only — with a
// split, a document-wide query could read the inactive pane).
const modeVisibility = async (tauri: TauriFixtures["tauri"]): Promise<string> =>
  String(
    await tauri.evalJs(
      `(() => {
        const editors = document.querySelectorAll('.editor-panel');
        if (editors.length !== 1) return 'editor-panels:' + editors.length;
        const editor = editors[0];
        const preview = document.querySelector('.preview-panel');
        const shown = function (el) { return !!el && !el.hidden && getComputedStyle(el).display !== 'none'; };
        const e = shown(editor);
        const p = shown(preview);
        return e && p ? 'editor+preview' : e ? 'editor-only' : p ? 'preview-only' : 'none';
      })()`,
    ),
  );

// Open notes.md in Edit mode and prove the mode is really on screen before
// touching anything (the MRK-130 openNotesInEdit discipline).
async function openNotesInEdit(
  screen: TestFixtures["screen"],
  tauri: TauriFixtures["tauri"],
): Promise<void> {
  const nav = screen.getByRole("navigation");
  await nav.getByText("notes.md").tap();
  await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
  await screen.getByRole("tab", "Edit").tap();
  await expect(screen.getByRole("tab", "Edit")).toBeSelected();
  await expect
    .poll(() => modeVisibility(tauri), { timeout: 10_000 })
    .toBe("editor-only");
  await expect
    .poll(() => editorText(tauri), { timeout: 10_000 })
    .toContain("title: Sample notes");
}

// The history start: Undo is disabled, and a phantom entry that keeps it
// enabled must still leave the text untouched (the MRK-130 helper).
async function assertUndoHarmless(
  screen: TestFixtures["screen"],
  tauri: TauriFixtures["tauri"],
  expected: string[],
): Promise<void> {
  const undo = screen.getByRole("button", "Undo");
  if (await undoEnabled(tauri)) {
    await undo.tap();
    await expect
      .poll(() => editorLines(tauri), { timeout: 10_000 })
      .toEqual(expected);
  }
  await expect(undo).toBeDisabled();
  expect(await editorLines(tauri)).toEqual(expected);
}

describe("MRK-126 per-tab undo history in the real app", () => {
  test(
    "a tab switch round trip keeps the document's history: Undo reaches the opened text",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      // The exact on-disk original, read before any interaction.
      const originalLines = readFileSync(join(wsRoot, "notes.md"), "utf8").split("\n");
      await openNotesInEdit(screen, tauri);
      const undo = screen.getByRole("button", "Undo");
      await expect(undo).toBeDisabled();

      // Edit 1: at the end of the heading line.
      await clickEditorLine(tauri, "# Sample notes", "end");
      await expect
        .poll(() => caretStatus(tauri, "# Sample notes"), { timeout: 10_000 })
        .toBe("caret:# Sample notes");
      const editor = screen.getByRole("textbox").filter({ hasText: "Sample notes" });
      await editor.pressSequentially("e1");
      await expect
        .poll(() => editorText(tauri), { timeout: 10_000 })
        .toContain("e1");

      // A mode switch between the edits: Preview hides the editor instead of
      // unmounting it (a60250e), so the view — and its history — survives,
      // and the switch separates the two edits beyond any join delay.
      await screen.getByRole("tab", "Preview").tap();
      await expect
        .poll(() => modeVisibility(tauri), { timeout: 10_000 })
        .toBe("preview-only");
      await screen.getByRole("tab", "Edit").tap();
      await expect
        .poll(() => modeVisibility(tauri), { timeout: 10_000 })
        .toBe("editor-only");

      // Edit 2: a different, non-adjacent line — CodeMirror never joins it
      // with edit 1, whatever the timing.
      const bodyLine = "Some text with **bold** and a [link](https://example.com).";
      await clickEditorLine(tauri, "Some text with", "end");
      await expect
        .poll(() => caretStatus(tauri, "Some text with"), { timeout: 10_000 })
        .toBe(`caret:${bodyLine}`);
      await editor.pressSequentially("e2");
      await expect
        .poll(() => editorText(tauri), { timeout: 10_000 })
        .toContain("e2");

      // The user's states, computed from the on-disk original.
      const headingIndex = originalLines.indexOf("# Sample notes");
      const bodyIndex = originalLines.indexOf(bodyLine);
      expect(headingIndex).toBeGreaterThanOrEqual(0);
      expect(bodyIndex).toBeGreaterThanOrEqual(0);
      const afterEdit1 = originalLines.map((line, i) =>
        i === headingIndex ? `${line}e1` : line,
      );
      const afterEdit2 = afterEdit1.map((line, i) =>
        i === bodyIndex ? `${line}e2` : line,
      );
      await expect
        .poll(() => editorLines(tauri), { timeout: 10_000 })
        .toEqual(afterEdit2);

      // Pin the tab so the switch below cannot recycle it: a single tree tap
      // on guide.adoc would open it in the preview slot notes.md occupies.
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").doubleTap();

      // Switch to another file tab, then back.
      await nav.getByText("guide.adoc").tap();
      await waitForDom(tauri, activeTabIs("guide.adoc"), "the guide.adoc tab active");
      await expect
        .poll(() => editorText(tauri), { timeout: 10_000 })
        .toContain("Sample guide");
      await nav.getByText("notes.md").tap();
      await waitForDom(tauri, activeTabIs("notes.md"), "the notes.md tab active");
      await expect(screen.getByRole("tab", "Edit")).toBeSelected();

      // THE MRK-126 obligation: Undo is enabled again — the per-tab history
      // survived the round trip. This is the assertion that FAILS on 6fefc6a
      // (no per-tab history): the MRK-75 content swaps keep every swap out
      // of the history, so the returned view has an empty one and Undo is
      // disabled on a document with two real edits behind it.
      await expect(undo).toBeEnabled();

      // Undo twice: exactly the text opened from disk.
      await undo.tap();
      await expect
        .poll(() => editorLines(tauri), { timeout: 10_000 })
        .toEqual(afterEdit1);
      await expect(undo).toBeEnabled();
      await undo.tap();
      await expect
        .poll(() => editorLines(tauri), { timeout: 10_000 })
        .toEqual(originalLines);

      // One more Undo changes nothing (the history start).
      await assertUndoHarmless(screen, tauri, originalLines);
    },
  );

  test(
    "a rename in the tree keeps the tab's history: Undo after the rename reaches the opened text",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      // The rename gives the tab a new id (renameOpenTab → updateTabFile).
      // Stage 2 flushes the live history and rekeys it before the id changes.
      // This FAILS on 4043fc9 (stage 1 without the rekey): the key change
      // saves the history under the dead old id and installs a fresh state,
      // so Undo is disabled right after the rename. (6fefc6a has no per-tab
      // key at all, so it is not the discriminating baseline here.)
      const originalLines = readFileSync(join(wsRoot, "notes.md"), "utf8").split("\n");
      await openNotesInEdit(screen, tauri);
      const undo = screen.getByRole("button", "Undo");
      await expect(undo).toBeDisabled();

      await clickEditorLine(tauri, "# Sample notes", "end");
      await expect
        .poll(() => caretStatus(tauri, "# Sample notes"), { timeout: 10_000 })
        .toBe("caret:# Sample notes");
      await screen
        .getByRole("textbox")
        .filter({ hasText: "Sample notes" })
        .pressSequentially("r1");
      await expect
        .poll(() => editorText(tauri), { timeout: 10_000 })
        .toContain("r1");

      // Preview: the inline rename below commits on a defocus click on the
      // preview article (the F6 rename-defocus path).
      await screen.getByRole("tab", "Preview").tap();
      await expect
        .poll(() => modeVisibility(tauri), { timeout: 10_000 })
        .toBe("preview-only");

      // Rename through the production tree path: F2, type, defocus.
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").press("F2");
      await nav.getByText("notes.md").fill("notes-renamed.md");
      await screen.getByRole("article").tap();
      await expect(screen.getByRole("textbox", /notes-renamed/)).toBeHidden();
      await waitForDom(
        tauri,
        activeTabIs("notes-renamed.md"),
        "the renamed tab active",
      );
      // The rename happened on disk, not only in the tab label (the
      // rename-defocus spec's oracle).
      await expect
        .poll(() => existsSync(join(wsRoot, "notes-renamed.md")), { timeout: 10_000 })
        .toBe(true);
      expect(existsSync(join(wsRoot, "notes.md"))).toBe(false);

      // Back to Edit: the renamed tab still holds the edit AND its history.
      await screen.getByRole("tab", "Edit").tap();
      await expect
        .poll(() => modeVisibility(tauri), { timeout: 10_000 })
        .toBe("editor-only");
      await expect
        .poll(() => editorText(tauri), { timeout: 10_000 })
        .toContain("r1");
      await expect(undo).toBeEnabled();
      await undo.tap();
      await expect
        .poll(() => editorLines(tauri), { timeout: 10_000 })
        .toEqual(originalLines);
      await assertUndoHarmless(screen, tauri, originalLines);
    },
  );

  test(
    "close and reopen starts fresh: the discarded edit and its history are gone",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      // This test also PASSES on 6fefc6a — it pins the behaviour stage 1
      // must keep: closing a tab prunes its history entry (the AppState
      // prune against live tab ids), so reopening starts fresh.
      const originalLines = readFileSync(join(wsRoot, "notes.md"), "utf8").split("\n");
      await openNotesInEdit(screen, tauri);

      // The file is read-only, so the close below meets a genuinely unsaved
      // buffer.
      const unlock = lockFile(join(wsRoot, "notes.md"));
      try {
        await clickEditorLine(tauri, "# Sample notes", "end");
        await expect
          .poll(() => caretStatus(tauri, "# Sample notes"), { timeout: 10_000 })
          .toBe("caret:# Sample notes");
        await screen
          .getByRole("textbox")
          .filter({ hasText: "Sample notes" })
          .pressSequentially("discardme");
        await expect
          .poll(() => editorText(tauri), { timeout: 10_000 })
          .toContain("discardme");
        await screen.getByRole("tab", "Preview").tap();
        await expect
          .poll(() => modeVisibility(tauri), { timeout: 10_000 })
          .toBe("preview-only");

        // Close the active tab; the dirty buffer opens the unsaved dialog
        // (MRK-108) or closes at once — Discard when the dialog appears.
        // The edited tab shows its unsaved dot in place of the close button
        // until hovered (MRK-136), so click the active tab's own close button
        // in the DOM — its production onClick (tapping the tab would only
        // select it).
        await tauri.evalJs(
          `document.querySelector('div.tab-bar-item-active[aria-label="notes.md"] button.tab-bar-item-close').click(); 'clicked'`,
        );
        const tabClosed = `document.querySelector('.tab-bar-item[aria-label="notes.md"]') === null`;
        await waitForDom(
          tauri,
          `document.querySelector('[role="alertdialog"]') !== null || ${tabClosed}`,
          "the unsaved dialog or the closed tab",
        );
        if ((await tauri.evalJs(`document.querySelector('[role="alertdialog"]') !== null`)) === true) {
          await staysUnwritten(join(wsRoot, "notes.md"), unlock, originalLines.join("\n"));
          await screen.getByRole("alertdialog").getByRole("button", /discard/i).tap();
        }
        await waitForDom(tauri, tabClosed, "the notes.md tab closed");
      } finally {
        unlock();
      }

      // Reopen notes.md: fresh document, and Undo is disabled — the closed
      // tab's history is gone (stage 1's prune; the reopen re-adds the id
      // with an empty history).
      await openNotesInEdit(screen, tauri);
      await expect(screen.getByRole("button", "Undo")).toBeDisabled();
      await expect
        .poll(() => editorLines(tauri), { timeout: 10_000 })
        .toEqual(originalLines);
    },
  );

  test(
    "move to the other pane keeps the history: Undo in the target reaches the disk text",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      // This test FAILS on 6fefc6a (no per-tab history): the moved tab's
      // target view mounts fresh, so the pane-scoped Undo-enabled poll below
      // never becomes true.
      const originalLines = readFileSync(join(wsRoot, "notes.md"), "utf8").split("\n");
      await openNotesInEdit(screen, tauri);

      // Edit at the heading end; the buffer is the user's state.
      await clickEditorLine(tauri, "# Sample notes", "end");
      await expect
        .poll(() => caretStatus(tauri, "# Sample notes"), { timeout: 10_000 })
        .toBe("caret:# Sample notes");
      await screen
        .getByRole("textbox")
        .filter({ hasText: "Sample notes" })
        .pressSequentially("moveprobe");
      const headingIndex = originalLines.indexOf("# Sample notes");
      expect(headingIndex).toBeGreaterThanOrEqual(0);
      const editedLines = originalLines.map((line, i) =>
        i === headingIndex ? `${line}moveprobe` : line,
      );
      await expect
        .poll(() => editorLines(tauri), { timeout: 10_000 })
        .toEqual(editedLines);
      await expect
        .poll(() => undoEnabled(tauri), { timeout: 10_000 })
        .toBe(true);

      // The tab id, read from the tab bar DOM: the trigger carries
      // data-tab-id (packages/ui/src/components/tab-bar.tsx:120) under the
      // tab's accessible name. Then the production move handler
      // (__DEV__.moveTab = tabActions.moveTab, apps/desktop/src/app.tsx:1762;
      // it splits the pane itself when there is only one).
      const rawTabId = await tauri.evalJs(
        `(() => {
          const t = Array.prototype.slice.call(document.querySelectorAll('[data-tab-id]'))
            .find(function (el) { return (el.getAttribute('aria-label') || '') === 'notes.md'; });
          return t ? t.getAttribute('data-tab-id') : null;
        })()`,
      );
      if (typeof rawTabId !== "string" || rawTabId === "") {
        throw new Error(`notes.md tab id unreadable: ${JSON.stringify(rawTabId)}`);
      }
      await tauri.evalJs(`window.__DEV__.moveTab(${JSON.stringify(rawTabId)}, 0)`);

      // The target pane (index 1) holds the moved buffer…
      await waitForDom(
        tauri,
        `document.querySelector('[data-pane-index="1"] .cm-content') !== null`,
        "the target pane's editor",
      );
      await expect
        .poll(() => paneEditorLines(tauri, 1), { timeout: 10_000 })
        .toEqual(editedLines);
      // …and its Undo is enabled — the history moved with the tab. THE
      // 6fefc6a failure point (no per-tab history: fresh view, disabled).
      await expect
        .poll(() => paneUndoEnabled(tauri, 1), { timeout: 10_000 })
        .toBe(true);

      // Undo in the target reaches the disk text.
      await clickPaneUndo(tauri, 1);
      await expect
        .poll(() => paneEditorLines(tauri, 1), { timeout: 10_000 })
        .toEqual(originalLines);
      await expect
        .poll(() => paneUndoEnabled(tauri, 1), { timeout: 10_000 })
        .toBe(false);
    },
  );

  test(
    "a disk change wins: the reloaded text shows with Undo disabled",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      // This test also PASSES on 6fefc6a — it pins the stage-1 disk-wins
      // behaviour that must be kept: the stale history is dropped (lineage
      // mismatch) and the reloaded document starts with an empty history.
      const originalLines = readFileSync(join(wsRoot, "notes.md"), "utf8").split("\n");
      await openNotesInEdit(screen, tauri);

      // Edit, then let the autosave land (poll the file — the tab must be
      // CLEAN when we leave it, or the disk change keeps-local and never
      // shows; the 10s deadline stays above the 1s debounce).
      await clickEditorLine(tauri, "# Sample notes", "end");
      await expect
        .poll(() => caretStatus(tauri, "# Sample notes"), { timeout: 10_000 })
        .toBe("caret:# Sample notes");
      await screen
        .getByRole("textbox")
        .filter({ hasText: "Sample notes" })
        .pressSequentially("diskedit");
      await expect
        .poll(() => readFileSync(join(wsRoot, "notes.md"), "utf8"), { timeout: 10_000 })
        .toContain("diskedit");

      // Pin, switch to guide.adoc, then rewrite notes.md on disk from the
      // test process.
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").doubleTap();
      await nav.getByText("guide.adoc").tap();
      await waitForDom(tauri, activeTabIs("guide.adoc"), "the guide.adoc tab active");
      await expect
        .poll(() => editorText(tauri), { timeout: 10_000 })
        .toContain("Sample guide");

      const diskLines = originalLines.map((line) =>
        line === "# Sample notes" ? "# Sample notes (rewritten on disk)" : line,
      );
      writeFileSync(join(wsRoot, "notes.md"), diskLines.join("\n"), "utf8");

      // Back to notes.md (the tree tap activates the open tab). The watcher
      // may mark the tab before or after the return; either way the app
      // converges — reload on select (marked) or the active-tab refresh
      // (marked after) — so the editor text below is the wait, with a
      // deadline above the watcher's latency.
      await nav.getByText("notes.md").tap();
      await waitForDom(tauri, activeTabIs("notes.md"), "the notes.md tab active");
      await expect
        .poll(() => editorLines(tauri), { timeout: 15_000 })
        .toEqual(diskLines);

      // Disk won: the reloaded document has an empty history — no undo into
      // the pre-change text.
      await expect(screen.getByRole("button", "Undo")).toBeDisabled();
    },
  );
});