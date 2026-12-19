// Bugbash MRK-130 #4 (edit-undo-75 explore triage, 2026-12-19,
// Qwen4 after MRK-75 merged): after typing "zzprobe" at the end of
// the heading "# Sample notes" in notes.md (Edit tab), one toolbar
// Undo removed it cleanly; a SECOND toolbar Undo produced a first
// line "zzprobetitle: Sample notes" with the leading "---" gone —
// the undo stack replayed an earlier broken intermediate state
// instead of stopping at the opened document (finding 4, severity
// 3; raw report .tmp/mrk-batch/explore/edit-undo-75-report.json,
// run.explore.findings[3], step 3). The broken intermediate is very
// likely the explore agent's own step-2 wreckage (the engine
// emulates character insertion only — caret/click placement and
// navigation keys are refused — so its stray insertions landed in
// the front matter and one replace-type wiped the document before
// it restored it): a hypothesis, not a verdict. These specs assert
// the CORRECT behaviour from a known clean state: Undo reverts only
// the user's own most recent edit, and the history holds nothing
// older than the opened document. A failing run proves the defect;
// a passing run closes the hypothesis. No production code is
// changed in this slice.
//
// The oracle is the exact on-disk original of notes.md (read at the
// start, before any interaction) plus the user's own keystrokes —
// never the app's text and never the undo stack's. Every stage
// compares the FULL editor text (per .cm-line, the same DOM the
// existing undo specs read through .cm-content) against a state the
// user actually produced: a mix like "zzprobetitle: Sample notes"
// matches none of them, and line 1 must still be "---" at every
// stage (the finding lost it). The caret is placed with a synthetic
// single click at the line's text coordinates (pointerdown/
// mousedown/mouseup/click, detail 1 — the sequence CodeMirror
// handles; the engine's fireClick cannot aim: it sends
// clientX/clientY 0 and no detail), and the caret position is
// asserted through window.getSelection() inside .cm-content (no
// existing spec exposes the CodeMirror view) before typing. Typing
// goes through the engine's pressSequentially (execCommand
// insertText), the path the existing bugbash typing specs use.
// "Click Undo again": the engine refuses a tap on a disabled or
// aria-disabled node (tools/e2e-engine-tauri/src/perform.ts action
// guard), so on correct behaviour — Undo disabled at the history
// start — there is nothing to click; when a phantom entry keeps the
// button enabled, the spec clicks it and requires the text to stay
// the original.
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
      `mrk130-undo-history-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

// The existing undo specs' reader (undo-after-closing-tab-swaps-
// document.e2e.ts): the .cm-content textContent — no line
// boundaries, used for the readiness waits.
const editorText = async (tauri: TauriFixtures["tauri"]): Promise<string> =>
  String(
    await tauri.evalJs(
      `(() => { const cm = document.querySelector('.cm-content'); return cm ? cm.textContent : ''; })()`,
    ),
  );

// The same DOM, per line: CodeMirror renders one .cm-line per
// document line — the full editor text with the line structure the
// state comparisons need.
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
// provide.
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
// caret on the target line; anything else fails the precondition.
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

// Reads the same two attributes the engine's action guard reads
// before refusing a tap (disabled / aria-disabled="true",
// tools/e2e-engine-tauri/src/perform.ts), so a "click Undo again"
// step can only run when the app actually offers the click.
const undoEnabled = async (tauri: TauriFixtures["tauri"]): Promise<boolean> => {
  const raw = await tauri.evalJs(
    `(() => {
      const btns = Array.prototype.slice.call(document.querySelectorAll('button'));
      const b = btns.find(function (el) { return ((el.getAttribute('aria-label') || el.textContent || '').trim()) === 'Undo'; });
      if (!b) throw new Error('Undo button not found');
      return b.disabled !== true && b.getAttribute('aria-disabled') !== 'true';
    })()`,
  );
  if (typeof raw !== "boolean") {
    throw new Error(`Undo state unreadable: ${JSON.stringify(raw)}`);
  }
  return raw;
};

// Open notes.md in the Edit mode and wait for the loaded document
// (poll only — the mode tabs stay disabled while the file converts).
async function openNotesInEdit(
  screen: TestFixtures["screen"],
  tauri: TauriFixtures["tauri"],
): Promise<void> {
  const nav = screen.getByRole("navigation");
  await nav.getByText("notes.md").tap();
  await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
  await screen.getByRole("tab", "Edit").tap();
  await expect
    .poll(() => editorText(tauri), { timeout: 10_000 })
    .toContain("title: Sample notes");
}

// The history must hold nothing older than the opened document: on
// correct behaviour Undo is disabled at the history start and the
// engine would refuse a click on it — nothing to click. A phantom
// entry (finding #4) keeps it enabled; then the click must still
// leave the text at `expected` (the states the user produced).
async function assertSecondUndoHarmless(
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
  await expect(undo).toBeDisabled({ timeout: 10_000 });
  const lines = await editorLines(tauri);
  expect(lines).toEqual(expected);
  expect(lines[0], "line 1 must still be the front matter fence").toBe("---");
}

describe("bugbash MRK-130 #4 undo stops at the history start", () => {
  test(
    "MRK-130 #4: Undo reverts only the zzprobe edit and a second Undo leaves the opened document untouched",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      // The exact on-disk original, read before any interaction.
      const originalLines = readFileSync(join(wsRoot, "notes.md"), "utf8").split(
        "\n",
      );
      await openNotesInEdit(screen, tauri);
      const undo = screen.getByRole("button", "Undo");
      // Clean history at open: nothing older than the document may
      // exist before the user types (the load path keeps the swap out
      // of the history).
      await expect(undo).toBeDisabled();

      // Caret at the end of the heading line, asserted before typing.
      await clickEditorLine(tauri, "# Sample notes", "end");
      await expect
        .poll(() => caretStatus(tauri, "# Sample notes"), { timeout: 10_000 })
        .toBe("caret:# Sample notes");

      const editor = screen
        .getByRole("textbox")
        .filter({ hasText: "Sample notes" });
      await editor.pressSequentially("zzprobe");
      await expect
        .poll(() => editorText(tauri), { timeout: 10_000 })
        .toContain("zzprobe");

      // The user's state: the original with "zzprobe" appended to
      // the heading line (the caret is asserted at that exact place).
      const headingIndex = originalLines.indexOf("# Sample notes");
      expect(headingIndex).toBeGreaterThanOrEqual(0);
      const probedLines = originalLines.map((line, i) =>
        i === headingIndex ? `${line}zzprobe` : line,
      );
      await expect
        .poll(() => editorLines(tauri), { timeout: 10_000 })
        .toEqual(probedLines);

      // First Undo: reverts only the probe edit — back to the exact
      // opened document, front matter fence intact.
      await expect(undo).toBeEnabled();
      await undo.tap();
      await expect
        .poll(() => editorLines(tauri), { timeout: 10_000 })
        .toEqual(originalLines);
      expect((await editorLines(tauri))[0]).toBe("---");

      // Second Undo: the history holds nothing older than the opened
      // document (see the helper for the disabled/phantom branches).
      await assertSecondUndoHarmless(screen, tauri, originalLines);
    },
  );

  test(
    "MRK-130 #4: Undo unwinds the agent's front-matter edit, the heading probe, and then stops at the opened document (agent path: qz before title:, zzprobe at the heading, Undo x3)",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      // The agent-path variant: at finding-4 time the document still
      // carried the step-2 stray "qz" before "title:" (the engine's
      // taps land in the front matter); the probe was then typed at
      // the heading end and the Undo chain ran back through both.
      // Rebuild that history and require every intermediate text to
      // be exactly a state the user produced — a mix like
      // "zzprobetitle: Sample notes" matches none of them.
      const originalLines = readFileSync(join(wsRoot, "notes.md"), "utf8").split(
        "\n",
      );
      await openNotesInEdit(screen, tauri);
      const undo = screen.getByRole("button", "Undo");
      await expect(undo).toBeDisabled();

      // Edit 1: "qz" at the start of the "title: Sample notes" line
      // (the stray position), shape-checked like any insertion.
      await clickEditorLine(tauri, "title: Sample notes", "start");
      await expect
        .poll(() => caretStatus(tauri, "title: Sample notes"), {
          timeout: 10_000,
        })
        .toMatch(/^caret:/);
      await screen
        .getByRole("textbox")
        .filter({ hasText: "Sample notes" })
        .pressSequentially("qz");
      await expect
        .poll(() => editorText(tauri), { timeout: 10_000 })
        .toContain("qz");
      const frontMatterEdited = await editorLines(tauri);
      expect(frontMatterEdited.length).toBe(originalLines.length);
      expect(frontMatterEdited[0]).toBe("---");
      const differing = frontMatterEdited
        .map((line, i) => (line === originalLines[i] ? -1 : i))
        .filter((i) => i >= 0);
      expect(differing.length).toBe(1);
      const titleLine = originalLines[differing[0]];
      let qzOffset = -1;
      for (let offset = 0; offset <= titleLine.length; offset++) {
        if (
          titleLine.slice(0, offset) + "qz" + titleLine.slice(offset) ===
          frontMatterEdited[differing[0]]
        ) {
          qzOffset = offset;
          break;
        }
      }
      expect(
        qzOffset,
        `line ${differing[0]} is not the original line with "qz" inserted`,
      ).toBeGreaterThanOrEqual(0);

      // Edit 2: "zzprobe" at the end of the heading line.
      await clickEditorLine(tauri, "# Sample notes", "end");
      await expect
        .poll(() => caretStatus(tauri, "# Sample notes"), { timeout: 10_000 })
        .toBe("caret:# Sample notes");
      await screen
        .getByRole("textbox")
        .filter({ hasText: "Sample notes" })
        .pressSequentially("zzprobe");
      await expect
        .poll(() => editorText(tauri), { timeout: 10_000 })
        .toContain("zzprobe");
      const headingIndex = frontMatterEdited.indexOf("# Sample notes");
      expect(headingIndex).toBeGreaterThanOrEqual(0);
      const probedLines = frontMatterEdited.map((line, i) =>
        i === headingIndex ? `${line}zzprobe` : line,
      );
      await expect
        .poll(() => editorLines(tauri), { timeout: 10_000 })
        .toEqual(probedLines);
      expect((await editorLines(tauri))[0]).toBe("---");

      // Undo 1: back to the front-matter-edited state — exactly the
      // user's state, never a mix of the two edits.
      await expect(undo).toBeEnabled();
      await undo.tap();
      await expect
        .poll(() => editorLines(tauri), { timeout: 10_000 })
        .toEqual(frontMatterEdited);
      expect((await editorLines(tauri))[0]).toBe("---");

      // Undo 2: back to the opened document — the fence intact.
      await expect(undo).toBeEnabled();
      await undo.tap();
      await expect
        .poll(() => editorLines(tauri), { timeout: 10_000 })
        .toEqual(originalLines);
      expect((await editorLines(tauri))[0]).toBe("---");

      // Undo 3: the history holds nothing older than the opened
      // document (see the helper for the disabled/phantom branches).
      await assertSecondUndoHarmless(screen, tauri, originalLines);
    },
  );
});