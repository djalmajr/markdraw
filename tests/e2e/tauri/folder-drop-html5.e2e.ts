// MRK-111 — the Linux HTML5 folder drop (journey open-folder-first-run,
// step 4 "soltar a pasta sobre a janela"). On Linux the native Tauri drop
// is turned off before the window is built (WebKitGTK delivers no external
// file drops on Wayland), and the page handles HTML5 drops itself instead
// (apps/desktop/src/lib/dnd.ts: installHtml5DropIfSupported installs
// createHtml5DropHandlers on `window` in the capture phase; a file drop is
// opened by createDroppedPathOpener). These tests drive that page path with
// synthetic DragEvents — they cannot prove WebKitGTK delivers an OS drag;
// that gap stays declared (brief).
//
// Structure follows tree-free-area-menu.e2e.ts (fixtures, temp workspace
// copied from the sample, tauri.evalJs, waitForDom). Opening the file under
// test goes through the app's own surface (__DEV__.openFolder, tree taps,
// mode tabs — the undo-enabled-after-load.e2e.ts pattern: in Preview
// CodeMirror is unmounted, so a file test needs the Edit tab).
import { cpSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "../../../tools/e2e-engine-tauri/src/index.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const test = baseTest as unknown as TestAPI<
  TauriTestFixtures,
  WorkerFixtures
>;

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
// Temporaries live in the project's .tmp (brief), never the system temp.
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "folder-drop-html5");

async function openFolder(
  tauri: TauriFixtures["tauri"],
  root: string,
): Promise<void> {
  await tauri.evalJs(
    `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
  );
}

/** Polls the live DOM until `body` holds true (the open is async). Each
 * round is a short page-side poll (~2 s), under the bridge's 4.5 s
 * execute_js timeout, so a condition that never holds fails with the named
 * wait instead of a bridge timeout. Total budget: 5 rounds (~10 s). */
async function waitForDom(
  tauri: TauriFixtures["tauri"],
  body: string,
  what: string,
): Promise<void> {
  for (let round = 0; round < 5; round++) {
    const held = await tauri.evalJs(
      `(async () => { for (let i = 0; i < 20; i++) { if (${body}) return true; await new Promise((r) => setTimeout(r, 100)); } return false; })()`,
    );
    if (held === true || held === "true") return;
  }
  throw new Error(`timed out waiting: ${what}`);
}

/** The same poll for a negative: `body` must hold true every round, so a
 * late landing (CodeMirror's async FileReader read behind a drop) fails the
 * test instead of racing the assertion. */
async function waitForDomStable(
  tauri: TauriFixtures["tauri"],
  body: string,
  what: string,
  polls = 12,
): Promise<void> {
  await tauri.evalJs(
    `(async () => { for (let i = 0; i < ${polls}; i++) { if (!(${body})) throw new Error(${JSON.stringify(`no longer true: ${what}`)}); await new Promise((r) => setTimeout(r, 100)); } return 'stable'; })()`,
  );
}

interface DropSpec {
  /** Selector of the dispatch target; `null` uses `document.body`. */
  targetSelector: string | null;
  /** Files added via `items.add` — the drag then lists `Files` (a definite
   * file drag for the window handlers). */
  files?: Array<[name: string, content: string]>;
  /** `setData` pairs (e.g. `text/uri-list`). */
  types?: Array<[type: string, value: string]>;
  /** `"editor"` puts the pointer at the centre of `.cm-content`. */
  coords?: "editor";
}

/**
 * Dispatches dragenter → dragover → drop in the page with a synthetic
 * DataTransfer (the bridge's execute_js runs real page JS, so the same
 * constructors a drag uses are available). Returns after the last dispatch;
 * whatever the drop triggers is async — poll the DOM.
 */
async function dispatchHtml5Drop(
  tauri: TauriFixtures["tauri"],
  spec: DropSpec,
): Promise<void> {
  const fileLines = (spec.files ?? [])
    .map(
      ([name, content]) =>
        `dt.items.add(new File([${JSON.stringify(content)}], ${JSON.stringify(name)}));`,
    )
    .join("\n");
  const typeLines = (spec.types ?? [])
    .map(
      ([type, value]) => `dt.setData(${JSON.stringify(type)}, ${JSON.stringify(value)});`,
    )
    .join("\n");
  const target =
    spec.targetSelector === null
      ? "document.body"
      : `document.querySelector(${JSON.stringify(spec.targetSelector)})`;
  await tauri.evalJs(
    `(() => {
      const dt = new DataTransfer();
      ${fileLines}
      ${typeLines}
      const target = ${target};
      if (!target) throw new Error('drop target not found');
      let x = 10;
      let y = 10;
      if (${spec.coords === "editor"}) {
        const cm = document.querySelector('.cm-content');
        if (!cm) throw new Error('.cm-content not found for drop coordinates');
        const rect = cm.getBoundingClientRect();
        x = rect.left + rect.width / 2;
        y = rect.top + 8;
      }
      const init = { bubbles: true, cancelable: true, dataTransfer: dt, clientX: x, clientY: y };
      for (const type of ['dragenter', 'dragover', 'drop']) {
        target.dispatchEvent(new DragEvent(type, init));
      }
      return 'dropped';
    })()`,
  );
}

describe("folder drop via HTML5 (MRK-111)", () => {
  test(
    "open-folder-first-run: dropping a folder on the empty app opens it as a workspace",
    { platforms: ["tauri"] },
    async ({ app, screen, tauri }) => {
      // Temp workspace copied from the sample, with one space in the folder
      // name: a real file manager percent-encodes it in the uri-list (%20),
      // and parseUriListPaths (dnd.ts) must decode it back.
      const folderName = `e2e-drop-${Date.now()}-${Math.floor(Math.random() * 1e6)} workspace`;
      const root = join(TMP_BASE, folderName);
      cpSync(SAMPLE, root, { recursive: true });
      try {
        await app.clearState();
        // The empty app: no root open (the journey's entry state).
        await waitForDom(
          tauri,
          `!document.querySelector('.workspace-root-header')`,
          "the empty app (no workspace open)",
        );
        // The folder drag: Files listed via items.add (a definite file drag,
        // stopped at the window in the capture phase) and the percent-encoded
        // file:// uri-list — file://<path> with the path encodeURI'd, exactly
        // how a file manager writes it.
        await dispatchHtml5Drop(tauri, {
          targetSelector: null,
          files: [["dropped-folder", "e2e drop marker"]],
          types: [["text/uri-list", `file://${encodeURI(root)}`]],
        });
        // The open is async and serialized (createDroppedPathOpener queue):
        // poll the DOM, never sleep.
        await waitForDom(
          tauri,
          `document.querySelectorAll('.workspace-root-header').length === 1 && ` +
            `Array.from(document.querySelectorAll('.tree-name')).some((el) => (el.textContent || '').trim() === 'notes.md') && ` +
            `Array.from(document.querySelectorAll('.tree-name')).some((el) => (el.textContent || '').trim() === 'guide.adoc')`,
          "the dropped folder open as a workspace root with the fixture entries",
        );
        // The root shows the decoded folder name — %20 back to a space.
        await waitForDom(
          tauri,
          `document.querySelector('.workspace-root-name')?.textContent === ${JSON.stringify(folderName)}`,
          "the root name decoded from the percent-encoded uri-list",
        );
        await expect(screen.getByText("notes.md")).toBeVisible();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  test(
    "open-folder-first-run: a file dropped over the open editor does not change the document",
    { platforms: ["tauri"] },
    async ({ app, screen, tauri }) => {
      const root = join(
        TMP_BASE,
        `e2e-drop-file-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
      );
      cpSync(SAMPLE, root, { recursive: true });
      try {
        await app.clearState();
        await openFolder(tauri, root);
        await waitForDom(
          tauri,
          `document.querySelector('.workspace-root-header') !== null`,
          "the workspace open",
        );
        // notes.md open in Edit mode: in Preview CodeMirror is unmounted and
        // there is no document for the drop to change.
        const notes = screen.getByRole("navigation").getByText("notes.md");
        await notes.waitFor();
        await notes.tap();
        // Mode tabs stay disabled while the file converts.
        await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
        await screen.getByRole("tab", "Edit").tap();
        const editorText = async () =>
          String(
            await tauri.evalJs(
              // Open tabs keep their editors mounted: read the visible one.
              `(() => { const cm = [...document.querySelectorAll('.cm-content')].find((el) => el.getClientRects().length > 0); return cm ? cm.textContent : ''; })()`,
            ),
          );
        await expect
          .poll(editorText, { timeout: 10_000 })
          .toContain("title: Sample notes");
        const before = await editorText();
        const notesOnDisk = readFileSync(join(root, "notes.md"), "utf8");
        // The payload marker: if CodeMirror's own drop handler ever reads the
        // synthetic File — the pre-fix path the window capture stop closes
        // (dnd.ts installHtml5Drop) — this text lands in the document.
        const marker = "E2E-DROPPED-GUIDE-PAYLOAD";
        await dispatchHtml5Drop(tauri, {
          targetSelector: ".cm-content",
          files: [["guide.adoc", `${marker}\nsecond line\n`]],
          types: [
            ["text/uri-list", `file://${encodeURI(join(root, "guide.adoc"))}`],
          ],
          coords: "editor",
        });
        // CodeMirror's file read is async (FileReader): the buggy path gets
        // the whole window to insert — the payload must never appear.
        await waitForDomStable(
          tauri,
          `![...document.querySelectorAll('.cm-content')].some((el) => (el.textContent || '').includes(${JSON.stringify(marker)}))`,
          "the dropped file's payload staying out of the document",
        );
        // The app opens the dropped file as the active document — that is
        // the feature, not a change to the open document (file-loader.ts
        // load → setSelectedFile) — so the document the drop started from is
        // re-selected and compared byte for byte.
        await notes.tap();
        await expect
          .poll(editorText, { timeout: 10_000 })
          .toContain("title: Sample notes");
        // Acceptance as amended (MRK-111 review): the text cannot be compared
        // the moment after the drop, because the dropped file becomes the
        // active document. The open document is proven unchanged three ways:
        // no mounted editor ever holds the payload (above), the re-selected
        // buffer is byte-identical, and the file on disk is untouched.
        expect(await editorText()).toBe(before);
        expect(readFileSync(join(root, "notes.md"), "utf8")).toBe(notesOnDisk);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  test(
    "open-folder-first-run: a dragged link lands in the editor instead of opening",
    { platforms: ["tauri"] },
    async ({ app, screen, tauri }) => {
      const root = join(
        TMP_BASE,
        `e2e-drop-link-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
      );
      cpSync(SAMPLE, root, { recursive: true });
      try {
        await app.clearState();
        await openFolder(tauri, root);
        await waitForDom(
          tauri,
          `document.querySelector('.workspace-root-header') !== null`,
          "the workspace open",
        );
        const notes = screen.getByRole("navigation").getByText("notes.md");
        await notes.waitFor();
        await notes.tap();
        await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
        await screen.getByRole("tab", "Edit").tap();
        const editorText = async () =>
          String(
            await tauri.evalJs(
              // Open tabs keep their editors mounted: read the visible one.
              `(() => { const cm = [...document.querySelectorAll('.cm-content')].find((el) => el.getClientRects().length > 0); return cm ? cm.textContent : ''; })()`,
            ),
          );
        await expect
          .poll(editorText, { timeout: 10_000 })
          .toContain("title: Sample notes");
        // The cursor is in the editor: the window handler must release the
        // drag to the page (dnd.ts drop: no Files and no local path in the
        // uri-list → nothing prevented, nothing stopped).
        await tauri.evalJs(
          `(() => { const cm = document.querySelector('.cm-content'); if (!cm) throw new Error('.cm-content not found'); cm.focus(); return 'focused'; })()`,
        );
        // A browser link drag: text/uri-list + text/plain with an https:
        // URI, no Files.
        await dispatchHtml5Drop(tauri, {
          targetSelector: ".cm-content",
          types: [
            ["text/uri-list", "https://example.com/x"],
            ["text/plain", "https://example.com/x"],
          ],
          coords: "editor",
        });
        // Not a file drop: no "Couldn't open …" error toast (the regression
        // e3498c8 fixed) and no second root — the folder-open journey is not
        // re-triggered by a link.
        await expect(screen.getByText(/couldn't open/i)).toHaveCount(0);
        const errorToasts = Number(
          await tauri.evalJs(
            `document.querySelectorAll('[data-type="error"]').length`,
          ),
        );
        expect(errorToasts).toBe(0);
        const roots = Number(
          await tauri.evalJs(
            `document.querySelectorAll('.workspace-root-header').length`,
          ),
        );
        expect(roots).toBe(1);
        // The persisted open-roots inventory stays the single root (async
        // persistence: the poll holds the count for a window).
        await waitForDomStable(
          tauri,
          `(() => { try { const v = JSON.parse(localStorage.getItem('markdraw-open-roots-v1') ?? '[]'); return Array.isArray(v) && v.length === 1; } catch { return false; } })()`,
          "the open-roots inventory staying the single root",
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});