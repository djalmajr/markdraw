// MRK-102 (P1 bug): an edit goes to the pane that produced it.
//
// Card steps: split with a document in each pane; click into pane 2's
// editor and type (pane 2 active, DOM focus in pane 2's editor); press
// Ctrl+1 "Focus First Pane" (apps/desktop/src/app.tsx `view.focusFirstPane`
// — it only calls `setActivePane`, it never moves DOM focus); type a
// letter. Expected: the letter goes into pane 2's document. Actual (the
// defect): the editor onChange activated its pane and called
// `s.debouncedConvert(...)` in the SAME dispatch; the browser build stages
// the activation write, so debouncedConvert's `activePane()` read returned
// the PREVIOUS active pane — the text was written into pane 1's buffer and
// pane 2's conversion job was dropped. Fixed by routing the edit with its
// own pane (`debouncedConvert(..., editingPane?)`, pane-view.tsx passes
// `pane()`); see packages/ui/src/composables/create-app-state.ts.
//
// This is the app-level pin of the card's steps: the trigger (Ctrl+1 with
// DOM focus left behind), the keystroke, and the per-pane editor buffers.
// The preview-side expectation (pane 2's preview converts the typed text)
// is covered by the tear model's `preview-matches-editor` /
// `newest-published` invariants at quiet (packages/ui-races/tests/
// conversion-generation.tear.ts) — the e2e keeps the buffer assertions the
// card states, scoped per pane.
//
// NOT RUN BY THE SLICE WORKER: one Tauri spawn may run on this machine and
// the orchestrator runs every e2e serially — `MARKDRAW_E2E_TAURI=spawn
// bunx e2e run --target tauri --retries 0 tests/e2e/tauri/split-typing-
// after-focus-shortcut.e2e.ts`.
import { cpSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";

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
      "e2e",
      `mrk102-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

/** The raw text of a pane's CodeMirror buffer, scoped to its
 *  `data-pane-index` root (same reader as the split bugbash specs). */
const paneEditorText = async (
  tauri: TauriFixtures["tauri"],
  paneIndex: number,
): Promise<string> =>
  String(
    await tauri.evalJs(
      `(() => { const root = document.querySelector('[data-pane-index="${paneIndex}"]'); const cm = root ? root.querySelector('.cm-content') : null; return cm ? (cm.textContent || '') : ''; })()`,
    ),
  );

/** Which pane carries the active visual state, and which pane's editor
 *  holds DOM focus — the two the Ctrl+1 command desynchronises. */
const paneFocusState = async (
  tauri: TauriFixtures["tauri"],
): Promise<{ pane0Active: boolean; focusInPane2: boolean }> => {
  const state = (await tauri.evalJs(
    `(() => {
      const p0 = document.querySelector('[data-pane-index="0"]');
      const p1 = document.querySelector('[data-pane-index="1"]');
      const ae = document.activeElement;
      return {
        pane0Active: !!p0 && p0.classList.contains('pane-view-active'),
        focusInPane2: !!p1 && !!ae && p1.contains(ae),
      };
    })()`,
  )) as { pane0Active: boolean; focusInPane2: boolean };
  return state;
};

/** Poll until the predicate holds (the runner never sleeps a fixed time
 *  for the screen: every deadline is far beyond the 300 ms edit debounce). */
async function waitFor(
  read: () => Promise<string>,
  holds: (text: string) => boolean,
  what: string,
  deadlineMs = 15000,
): Promise<string> {
  const started = Date.now();
  let text = "";
  for (;;) {
    text = await read();
    if (holds(text)) return text;
    if (Date.now() - started > deadlineMs) {
      throw new Error(
        `timed out after ${deadlineMs} ms waiting for ${what}; last value: ${JSON.stringify(text.slice(0, 200))}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/** The first lines of guide.adoc: they identify pane 2's editor among the two
 *  mounted textboxes. The tap lands in the middle of the editor and the test
 *  types there, so the text to look for cannot be a line from the middle. */
const GUIDE_TEXT = "title: Sample guide";
/** Unique to this test: never present in the fixture documents. */
const TOKEN = "mrk102-pane2-token-417";

describe("MRK-102 split typing after Focus First Pane", () => {
  test(
    "typing after Ctrl+1 goes into the DOM-focused pane's document, not the active pane's",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      const notesOriginal = readFileSync(join(wsRoot, "notes.md"), "utf8");
      const nav = screen.getByRole("navigation");

      // Pane 1: notes.md in editor + preview.
      await nav.getByText("notes.md").tap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();
      // Mode tabs stay disabled while the file converts; poll until enabled.
      await expect(screen.getByRole("tab", "Edit & Preview")).toBeEnabled();
      await screen.getByRole("tab", "Edit & Preview").tap();

      // Split: pane 2 opens empty and active.
      await screen.getByRole("button", /split editor/i).tap();

      // Pane 2: guide.adoc in editor + preview.
      await nav.getByText("guide.adoc").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();
      await expect(screen.getByRole("tab", "Edit & Preview")).toBeEnabled();
      await screen.getByRole("tab", "Edit & Preview").tap();

      // DOM focus into pane 2's editor; the card's first keystroke types
      // there (pane 2 is still the active pane).
      const editor2 = screen
        .getByRole("textbox")
        .filter({ hasText: GUIDE_TEXT });
      await editor2.tap();
      await editor2.pressSequentially("x");

      // Pane 1's buffer before the shortcut — the defect overwrote it.
      const notesBefore = await paneEditorText(tauri, 0);

      // Ctrl+1 "Focus First Pane": pane 1 becomes active while DOM focus
      // stays in pane 2's editor (the command only setActivePane).
      await editor2.press("Control+1");
      const focusStarted = Date.now();
      let focusState = await paneFocusState(tauri);
      while (!(focusState.pane0Active && focusState.focusInPane2)) {
        if (Date.now() - focusStarted > 5000) {
          throw new Error(
            `Focus First Pane did not desynchronise active pane from DOM focus: ${JSON.stringify(focusState)}`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
        focusState = await paneFocusState(tauri);
      }

      // The discriminating keystroke: a unique token typed into pane 2's
      // editor while pane 1 is the active pane.
      await editor2.pressSequentially(TOKEN);

      // Obligation: the text lands in the editor that held DOM focus
      // (pane 2) and in its file, and pane 1's file is never written. The
      // defect routes the edit into pane 1's buffer (not its mounted view),
      // so the screen alone cannot see it: autosave (1 s debounce) then
      // writes guide.adoc's text into notes.md. Read both files on disk.
      await waitFor(
        () => paneEditorText(tauri, 1),
        (text) => text.includes(TOKEN),
        `the token in pane 2's editor`,
      );
      const guideOnDisk = await waitFor(
        async () => readFileSync(join(wsRoot, "guide.adoc"), "utf8"),
        (text) => text.includes(TOKEN),
        "autosave writing the token into guide.adoc",
      );
      expect(guideOnDisk).toContain(TOKEN);
      // Give pane 1's autosave the same chance to fire (well past its 1 s
      // debounce) before reading notes.md: the defect would have written it.
      const settleStarted = Date.now();
      let notesOnDisk = readFileSync(join(wsRoot, "notes.md"), "utf8");
      while (Date.now() - settleStarted < 3000 && notesOnDisk === notesOriginal) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        notesOnDisk = readFileSync(join(wsRoot, "notes.md"), "utf8");
      }
      expect(notesOnDisk).toBe(notesOriginal);
      const notesAfter = await paneEditorText(tauri, 0);
      expect(notesAfter).toBe(notesBefore);
      expect(notesAfter).not.toContain(TOKEN);
    },
  );
});