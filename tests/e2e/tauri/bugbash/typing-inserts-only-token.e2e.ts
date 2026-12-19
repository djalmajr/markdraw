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
// state: typing a token inserts only that token. A failing run
// proves the defect; a passing run closes the hypothesis. No
// production code is changed in this slice.
//
// The oracle is the exact on-disk original of notes.md (read at the
// start, before any interaction) plus the user's own keystrokes —
// never the app's text: the editor text must equal the original
// with exactly "kq" spliced in at ONE place (same lines otherwise,
// same line count, every original line still present in order — the
// positional equality below proves that more strictly). The check is
// position-independent on purpose: the engine's fireClick cannot aim
// (it sends clientX/clientY 0 and no detail, so CodeMirror's click
// handler — @codemirror/view basicMouseSelection, which reads both —
// cannot place a caret where the user aimed; that is the explore
// agent's "click placement refused"). The click here is therefore
// dispatched as a real single click at the clicked line's text
// coordinates (pointerdown/mousedown/mouseup/click, detail 1 — the
// sequence CodeMirror itself handles, untrusted events included);
// typing goes through the engine's pressSequentially
// (execCommand insertText), the path typing-first-line-notes and
// autosave-no-unsaved-marker use. The editor text is read through
// the same reader the existing undo specs use (the .cm-content
// textContent, undo-after-closing-tab-swaps-document.e2e.ts) for the
// readiness wait, and through the same DOM for the per-line
// structure the oracle needs (CodeMirror renders one .cm-line per
// document line; textContent alone loses the line boundaries). The
// selection check uses window.getSelection() inside .cm-content: no
// existing spec exposes the CodeMirror view.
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
// (undo-after-closing-tab-swaps-document.e2e.ts). Used for the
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
// "caret:<text from the line start to the caret>" when the selection
// is a collapsed caret on the target line; any other status fails
// the "no selection" precondition (a live range would be replaced by
// the typed token instead of inserting).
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

// The oracle (the original plus the user's own keystrokes, never the
// app's text): observed must be the original with exactly `token`
// inserted at one place — same line count, exactly one line
// differing, and that line the original line with the token spliced
// in at one offset. The positional equality also proves "every
// original line still present in order" more strictly than a
// subsequence check would.
function assertOnlyTokenInserted(
  observed: string[],
  originalLines: string[],
  token: string,
): void {
  expect(observed.length).toBe(originalLines.length);
  const differing: number[] = [];
  for (let i = 0; i < originalLines.length; i++) {
    if (observed[i] !== originalLines[i]) differing.push(i);
  }
  expect(differing.length).toBe(1);
  const i = differing[0];
  const before = originalLines[i];
  let splicedAt = -1;
  for (let offset = 0; offset <= before.length; offset++) {
    if (before.slice(0, offset) + token + before.slice(offset) === observed[i]) {
      splicedAt = offset;
      break;
    }
  }
  expect(
    splicedAt,
    `line ${i} is not the original line with "${token}" inserted: ${JSON.stringify(before)} -> ${JSON.stringify(observed[i])}`,
  ).toBeGreaterThanOrEqual(0);
}

// Open notes.md, switch to the given mode tab and wait for the
// editor to show the loaded document (poll only — the mode tabs stay
// disabled while the file converts).
async function openNotesInMode(
  screen: TestFixtures["screen"],
  tauri: TauriFixtures["tauri"],
  mode: "Edit" | "Edit & Preview",
): Promise<void> {
  const nav = screen.getByRole("navigation");
  await nav.getByText("notes.md").tap();
  await expect(screen.getByRole("tab", mode)).toBeEnabled();
  await screen.getByRole("tab", mode).tap();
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

      // Single click inside the editor body, no selection.
      await clickEditorLine(tauri, "# Sample notes", "end");
      await expect
        .poll(() => caretStatus(tauri, "# Sample notes"), { timeout: 10_000 })
        .toMatch(/^caret:/);

      await screen
        .getByRole("textbox")
        .filter({ hasText: "Sample notes" })
        .pressSequentially("kq");

      // The edit landed (poll, no fixed sleep; "kq" is in no original
      // line), then the oracle against the on-disk original.
      await expect
        .poll(() => editorText(tauri), { timeout: 10_000 })
        .toContain("kq");
      assertOnlyTokenInserted(await editorLines(tauri), originalLines, "kq");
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
        .toMatch(/^caret:/);

      await screen
        .getByRole("textbox")
        .filter({ hasText: "Sample notes" })
        .pressSequentially("kq");

      await expect
        .poll(() => editorText(tauri), { timeout: 10_000 })
        .toContain("kq");
      assertOnlyTokenInserted(await editorLines(tauri), originalLines, "kq");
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
      // (the stray "qz" position), oracle-checked like any insertion.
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
      assertOnlyTokenInserted(await editorLines(tauri), originalLines, "qz");

      // One Undo reverts exactly that edit — back to the original.
      const undo = screen.getByRole("button", "Undo");
      await expect(undo).toBeEnabled();
      await undo.tap();
      await expect
        .poll(() => editorLines(tauri), { timeout: 10_000 })
        .toEqual(originalLines);

      // The finding's own step: click into the editor body and type
      // the token — only the token may appear.
      await clickEditorLine(tauri, "# Sample notes", "end");
      await expect
        .poll(() => caretStatus(tauri, "# Sample notes"), { timeout: 10_000 })
        .toMatch(/^caret:/);
      await screen
        .getByRole("textbox")
        .filter({ hasText: "Sample notes" })
        .pressSequentially("kq");
      await expect
        .poll(() => editorText(tauri), { timeout: 10_000 })
        .toContain("kq");
      assertOnlyTokenInserted(await editorLines(tauri), originalLines, "kq");
    },
  );
});