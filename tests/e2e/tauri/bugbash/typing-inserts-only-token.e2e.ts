// Bugbash MRK-130 #13 (edit-undo-75 explore triage, 2026-12-19,
// Qwen4 after MRK-75 merged): in notes.md with the Edit & Preview
// tab, one tap into the editor plus the two characters "kq" left
// the first line "kqtags:", dropped the "qztitle: Sample notes"
// line, moved the heading above the front matter and deleted one
// "Section B" line (47 -> 41 words); the same pattern had
// reproduced earlier with "rq" in Edit mode (finding 13, severity
// 4; raw report .tmp/mrk-batch/explore/edit-undo-75-report.json,
// run.explore.findings[12], steps 2 and 14). It is a hypothesis:
// the explore agent's own earlier stray insertions (step 2: the
// engine emulates character insertion only — caret/click placement
// and navigation keys are refused — so its taps landed in the front
// matter) may have left the broken state the corruption replays.
// These specs assert the CORRECT behaviour from a known clean
// state: typing a token inserts only that token, at the clicked
// place. A failing run proves the defect; a passing run closes the
// hypothesis. No production code is changed in this slice.
//
// The oracle is the exact on-disk original of notes.md (read at the
// start, before any interaction) plus the user's own keystrokes —
// never the app's text: the editor text must equal the original
// with the token at EXACTLY the clicked line and the caret offset
// the click placed it at (review F1: the token landing on a
// different line or offset is wrong text for the user's click, even
// when the line count survives). The click edge fixes the offset —
// "start" asserts the caret at offset 0 ("caret:"), "end" of the
// heading asserts the caret at the heading's end
// ("caret:# Sample notes") — and the expected array is computed
// from originalLines at that edge, never from observed text.
// Position independence is gone on purpose; the engine's fireClick
// cannot aim (it sends clientX/clientY 0 and no detail, so
// CodeMirror's click handler — @codemirror/view basicMouseSelection,
// which reads both — cannot place a caret where the user aimed;
// that is the explore agent's "click placement refused"), so the
// click is dispatched as a real single click at the clicked line's
// text coordinates (pointerdown/mousedown/mouseup/click, detail 1 —
// the sequence CodeMirror itself handles, untrusted events
// included); typing goes through the engine's pressSequentially
// (execCommand insertText), the path typing-first-line-notes and
// autosave-no-unsaved-marker use. The editor text is read through
// the same reader the existing undo specs use (the .cm-content
// textContent, undo-after-closing-tab-swaps-document.e2e.ts:92) and
// through the same DOM per .cm-line (one CodeMirror line element per
// document line; textContent alone loses the line boundaries). The
// selection/caret check uses window.getSelection() inside
// .cm-content: no existing spec exposes the CodeMirror view.
// Fix round 1 (review mrk130-rev-20261219T202316): F1 — exact
// line+offset oracle instead of any-line splicing; F2 — the open
// helper now asserts the tapped mode tab is selected and the
// expected editor/preview visibility (a fresh pane starts in
// Preview, create-pane-store.ts:224, and a handler selecting the
// other mode would leave the text assertions green).
// NOT YET RUN ON THE APP (the brief forbids running the Tauri e2e
// in this slice — the orchestrator runs every e2e serially).
import { cpSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "../../../../tools/e2e-engine-tauri/src/index.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "..",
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
      "bugbash",
      `mrk130-typing-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

// The existing undo specs' reader: the .cm-content textContent
// (undo-after-closing-tab-swaps-document.e2e.ts:92). Used for the
// readiness wait only — it carries no line boundaries.
const editorText = async (tauri: TauriFixtures["tauri"]): Promise<string> =>
  String(
    await tauri.evalJs(
      `(() => { const cm = document.querySelector('.cm-content'); return cm ? cm.textContent : ''; })()`,
    ),
  );

// The same DOM, per line: CodeMirror renders one .cm-line per
// document line, so this is the editor text with the line structure
// the oracle needs.
const editorLines = async (
  tauri: TauriFixtures["tauri"],
): Promise<string[]> => {
  const raw = await tauri.evalJs(
    `(() => { const cm = document.querySelector('.cm-content'); if (!cm) return null; return Array.prototype.slice.call(cm.querySelectorAll('.cm-line')).map(function (el) { return el.textContent || ''; }); })()`,
  );
  if (!Array.isArray(raw)) {
    throw new Error(`editor lines unreadable: ${JSON.stringify(raw)}`);
  }
  return raw.map((line) => String(line));
};

// A single click inside the editor line whose text starts with
// linePrefix, at the "start" or "end" edge of that line's text, as
// the event sequence CodeMirror handles (see the header): the aimed
// coordinates and detail 1 are what the engine's fireClick cannot
// provide. The edge is what fixes the caret offset: "start" puts it
// at offset 0 of the line, "end" at the line's end.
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
      const rect = range.getBoundingClientRect();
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

// The caret state inside .cm-content before typing (window.
// getSelection — no existing spec exposes the CodeMirror view):
// "caret:<text from the line start to the caret>" for a collapsed
// caret on the target line — the prefix length IS the caret offset
// in characters, so the tests assert the exact expected status;
// anything else (no selection, a live range that typing would
// replace, a caret off the line) fails the precondition.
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

// The exact expected text after the keystroke: the original with
// `token` at `targetLine` (unique in notes.md) at the offset the
// asserted caret proves — "start" edge → offset 0, "end" edge of
// "# Sample notes" → the line end. Computed from the on-disk
// original, never from the observed editor text (review F1).
function expectedWithToken(
  originalLines: string[],
  targetLine: string,
  token: string,
  edge: "start" | "end",
): string[] {
  return originalLines.map((line) =>
    line === targetLine
      ? edge === "start"
        ? `${token}${line}`
        : `${line}${token}`
      : line,
  );
}

// Which panels are actually on screen: Edit renders the editor only
// (.preview-panel is not rendered at all), Edit & Preview renders
// both (pane-view.tsx: the preview panel's Show excludes "edit", the
// editor panel is hidden only in Preview).
const modeVisibility = async (tauri: TauriFixtures["tauri"]): Promise<string> =>
  String(
    await tauri.evalJs(
      `(() => {
        // One pane only (review 2 F1): with a split, a document-wide query
        // could read the inactive pane, so any other count fails the poll.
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

// Open notes.md, switch to the given mode tab, and prove the
// requested mode is really on screen before touching anything
// (review F2): the tapped tab is selected, and the editor/preview
// visibility matches the mode — a handler selecting the other mode
// (or the fresh pane's Preview default, create-pane-store.ts:224)
// would leave the later text assertions green while the user sees
// the wrong mode.
async function openNotesInMode(
  screen: TestFixtures["screen"],
  tauri: TauriFixtures["tauri"],
  mode: "Edit" | "Edit & Preview",
): Promise<void> {
  const nav = screen.getByRole("navigation");
  await nav.getByText("notes.md").tap();
  await expect(screen.getByRole("tab", mode)).toBeEnabled();
  await screen.getByRole("tab", mode).tap();
  await expect(screen.getByRole("tab", mode)).toBeSelected();
  await expect
    .poll(() => modeVisibility(tauri), { timeout: 10_000 })
    .toBe(mode === "Edit" ? "editor-only" : "editor+preview");
  if (mode === "Edit & Preview") {
    // The preview shows the document, not an empty panel (the same
    // signal undo-after-closing-tab-swaps-document.e2e.ts uses).
    await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();
  }
  // The editor shows the loaded document (poll only — the mode tabs
  // stay disabled while the file converts).
  await expect
    .poll(() => editorText(tauri), { timeout: 10_000 })
    .toContain("title: Sample notes");
}

describe("bugbash MRK-130 #13 typing inserts only the token", () => {
  test(
    "MRK-130 #13: typing kq in Edit mode inserts only the token and leaves every other line untouched",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      // The exact on-disk original, read before any interaction.
      const originalLines = readFileSync(join(wsRoot, "notes.md"), "utf8").split(
        "\n",
      );
      await openNotesInMode(screen, tauri, "Edit");
      // Clean history: nothing was edited yet, so a phantom entry
      // (the finding-4 family) would already show here.
      await expect(screen.getByRole("button", "Undo")).toBeDisabled();

      // Single click at the end of the heading line, no selection:
      // the caret must be exactly there before typing.
      await clickEditorLine(tauri, "# Sample notes", "end");
      await expect
        .poll(() => caretStatus(tauri, "# Sample notes"), { timeout: 10_000 })
        .toBe("caret:# Sample notes");

      await screen
        .getByRole("textbox")
        .filter({ hasText: "Sample notes" })
        .pressSequentially("kq");

      // The oracle: the original with "kq" at exactly that line and
      // offset (the heading's end) — every other line byte-identical,
      // same line count, poll until the editor settles on it.
      await expect
        .poll(() => editorLines(tauri), { timeout: 10_000 })
        .toEqual(expectedWithToken(originalLines, "# Sample notes", "kq", "end"));
    },
  );

  test(
    "MRK-130 #13: typing kq in Edit & Preview mode inserts only the token and leaves every other line untouched",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      const originalLines = readFileSync(join(wsRoot, "notes.md"), "utf8").split(
        "\n",
      );
      await openNotesInMode(screen, tauri, "Edit & Preview");
      await expect(screen.getByRole("button", "Undo")).toBeDisabled();

      await clickEditorLine(tauri, "# Sample notes", "end");
      await expect
        .poll(() => caretStatus(tauri, "# Sample notes"), { timeout: 10_000 })
        .toBe("caret:# Sample notes");

      await screen
        .getByRole("textbox")
        .filter({ hasText: "Sample notes" })
        .pressSequentially("kq");

      await expect
        .poll(() => editorLines(tauri), { timeout: 10_000 })
        .toEqual(expectedWithToken(originalLines, "# Sample notes", "kq", "end"));
    },
  );

  test(
    "MRK-130 #13: typing kq after an earlier front-matter edit and one Undo inserts only the token (agent path: stray token before title:, Undo, then kq)",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      // The agent-path variant: at finding-13 time (step 14) the
      // document still carried the step-2 stray insertion "qz"
      // before "title:" (the engine's taps land in the front matter)
      // and Undo/Redo had been exercised; the corruption then hit on
      // the next plain typing. Mirror that history: an earlier edit
      // at the start of a front-matter line, one Undo, then the
      // token — the history must not replay a stale state into the
      // next insertion. Edit & Preview is the mode the finding's own
      // reproduction names (the step-14 instruction had the Edit tab
      // selected; both modes are covered by the two tests above).
      const originalLines = readFileSync(join(wsRoot, "notes.md"), "utf8").split(
        "\n",
      );
      await openNotesInMode(screen, tauri, "Edit & Preview");

      // Earlier edit at the start of the "title: Sample notes" line
      // (the stray "qz" position): caret exactly at offset 0, and
      // the expected state computed from the original — "qz" at
      // offset 0 of that line — never from observed text.
      await clickEditorLine(tauri, "title: Sample notes", "start");
      await expect
        .poll(() => caretStatus(tauri, "title: Sample notes"), {
          timeout: 10_000,
        })
        .toBe("caret:");
      await screen
        .getByRole("textbox")
        .filter({ hasText: "Sample notes" })
        .pressSequentially("qz");
      await expect
        .poll(() => editorLines(tauri), { timeout: 10_000 })
        .toEqual(expectedWithToken(originalLines, "title: Sample notes", "qz", "start"));

      // One Undo reverts exactly that edit — back to the original.
      const undo = screen.getByRole("button", "Undo");
      await expect(undo).toBeEnabled();
      await undo.tap();
      await expect
        .poll(() => editorLines(tauri), { timeout: 10_000 })
        .toEqual(originalLines);

      // The finding's own step: click at the heading's end and type
      // the token — exactly there, nowhere else.
      await clickEditorLine(tauri, "# Sample notes", "end");
      await expect
        .poll(() => caretStatus(tauri, "# Sample notes"), { timeout: 10_000 })
        .toBe("caret:# Sample notes");
      await screen
        .getByRole("textbox")
        .filter({ hasText: "Sample notes" })
        .pressSequentially("kq");
      await expect
        .poll(() => editorLines(tauri), { timeout: 10_000 })
        .toEqual(expectedWithToken(originalLines, "# Sample notes", "kq", "end"));
    },
  );
});