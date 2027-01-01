// Ctrl+1 and Ctrl+2 take the keyboard to the document of the pane (MRK-210),
// and an edit goes to the pane that produced it (MRK-102, P1 bug).
//
// MRK-210: the commands only changed the active pane. Who pressed Ctrl+1 and
// typed wrote in the document of the other pane. The unit tests of every kind of
// pane are in packages/ui/src/components/desktop-open-document.vtest.tsx; only
// here does the focus come from a real web view.
//
// MRK-102: with one pane active and the focus in the editor of the other, the
// editor activated its pane and called `s.debouncedConvert(...)` in the SAME
// dispatch; the browser build stages the activation write, so `activePane()`
// still returned the previous pane and the text was written into its buffer.
// Fixed by routing the edit with its own pane. Ctrl+1 used to reach that state.
// Now the focus alone does, as Tab moves it: no press, so no pane is activated.
// The preview side is in packages/ui-races/tests/conversion-generation.tear.ts.
//
// NOT RUN BY THE SLICE WORKER: one Tauri spawn may run on this machine and
// the orchestrator runs every e2e serially — `MARKDRAW_E2E_TAURI=spawn
// bunx e2e run --target tauri --retries 0 tests/e2e/tauri/split-typing-
// after-focus-shortcut.e2e.ts`.
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { settled } from "./support/settled.ts";
import { openWorkspaceMenu } from "./support/workspace-menu.ts";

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
    writeFileSync(join(root, "picture.md"), "# Page with a picture\n\n![picture](picture.svg)\n");
    writeFileSync(join(root, "picture.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="120"><rect width="200" height="120" fill="teal"/></svg>');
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

/** The active pane, and the pane whose editor has the focus: "0", "1" or "". */
const paneFocusState = async (
  tauri: TauriFixtures["tauri"],
): Promise<{ active: string; editorFocus: string }> => {
  return JSON.parse(String(await tauri.evalJs(
    `(() => JSON.stringify({
      active: document.querySelector('.pane-view-active')?.dataset.paneIndex ?? '',
      editorFocus: document.activeElement?.closest('.cm-content')?.closest('[data-pane-index]')?.dataset.paneIndex ?? '',
    }))()`,
  ))) as { active: string; editorFocus: string };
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
const NOTES_TEXT = "Sample notes";
/** Unique to these tests: never present in the fixture documents. */
const TOKEN = "mrk102-pane2-token-417";
const TOKEN_FIRST = "mrk210-first-pane-418";
const TOKEN_SECOND = "mrk210-second-pane-419";
const TOKEN_VIEWER = "mrk210-after-viewer-420";
const TOKEN_MENU = "mrk210-after-menu-421";

const editorWith = (screen: TauriTestFixtures["screen"], text: string) =>
  screen.getByRole("textbox").filter({ hasText: text });

/** notes.md in pane 1 and guide.adoc in pane 2, both in Edit & Preview; pane 2
 *  is active, with the caret in its editor. */
async function openBoth(screen: TauriTestFixtures["screen"]): Promise<void> {
  const nav = screen.getByRole("navigation");
  await nav.getByText("notes.md").tap();
  await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();
  // Mode tabs stay disabled while the file converts; poll until enabled.
  await expect(screen.getByRole("tab", "Edit & Preview")).toBeEnabled();
  await screen.getByRole("tab", "Edit & Preview").tap();

  // Split: pane 2 opens with notes.md (MRK-207) and is active.
  await screen.getByRole("button", /split editor/i).tap();
  await nav.getByText("guide.adoc").tap();
  await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();
  await expect(screen.getByRole("tab", "Edit & Preview")).toBeEnabled();
  await screen.getByRole("tab", "Edit & Preview").tap();
  await editorWith(screen, GUIDE_TEXT).tap();
}

describe("split-panes: the keyboard and the panes", () => {
  test(
    "split-panes: the text typed after Ctrl+1 and Ctrl+2 goes to the document of that pane",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      await openBoth(screen);

      await editorWith(screen, GUIDE_TEXT).press("Control+1");
      await expect.poll(() => paneFocusState(tauri), { timeout: 10_000 }).toEqual({ active: "0", editorFocus: "0" });
      await editorWith(screen, NOTES_TEXT).pressSequentially(TOKEN_FIRST);

      await editorWith(screen, NOTES_TEXT).press("Control+2");
      await expect.poll(() => paneFocusState(tauri), { timeout: 10_000 }).toEqual({ active: "1", editorFocus: "1" });
      await editorWith(screen, GUIDE_TEXT).pressSequentially(TOKEN_SECOND);

      const onDisk = (name: string) => readFileSync(join(wsRoot, name), "utf8");
      const tokens = (name: string) => [TOKEN_FIRST, TOKEN_SECOND].filter((token) => onDisk(name).includes(token));
      await expect.poll(() => tokens("notes.md"), { timeout: 15_000 }).toEqual([TOKEN_FIRST]);
      await expect.poll(() => tokens("guide.adoc"), { timeout: 15_000 }).toEqual([TOKEN_SECOND]);
      // Longer than the 1 s of the autosave: nothing else is written after it.
      expect(await settled(async () => [tokens("notes.md"), tokens("guide.adoc")], { quietMs: 2_000 }))
        .toEqual([[TOKEN_FIRST], [TOKEN_SECOND]]);
      // Where the caret of pane 2 was, not at the top.
      expect(onDisk("guide.adoc").startsWith(TOKEN_SECOND)).toBe(false);
    },
  );

  test(
    "split-panes: Ctrl+1 goes to the document of a pane in Preview, not to the editor hidden behind it",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      await openBoth(screen);
      await editorWith(screen, GUIDE_TEXT).press("Control+1");
      await expect.poll(() => paneFocusState(tauri), { timeout: 10_000 }).toEqual({ active: "0", editorFocus: "0" });
      await screen.getByRole("tab", "Preview").tap();
      await editorWith(screen, GUIDE_TEXT).tap();
      await editorWith(screen, GUIDE_TEXT).press("Control+1");
      await expect
        .poll(() => tauri.evalJs(`(() => document.activeElement === document.querySelector('[data-pane-index="0"] .preview-panel > .content'))()`), { timeout: 10_000 })
        .toBe(true);
      expect(readFileSync(join(wsRoot, "notes.md"), "utf8")).toBe(readFileSync(join(SAMPLE, "notes.md"), "utf8"));
    },
  );

  // Only here is the focus of a viewer and of a menu the one of a web view.
  test(
    "split-panes: an open image viewer keeps the keyboard after Ctrl+1, and gives it to that pane when it closes",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      const nav = screen.getByRole("navigation");
      await openBoth(screen);
      await nav.getByText("picture.md").tap();
      await expect(screen.getByRole("heading", "Page with a picture")).toBeVisible();
      await screen.getByRole("img", "picture").tap();
      await screen.getByRole("button", "Zoom (open viewer)").tap();
      const viewer = screen.getByRole("dialog", "Image viewer");
      await expect(viewer).toBeVisible();
      const inViewer = () => tauri.evalJs(`(() => !!document.activeElement?.closest('[role="dialog"][aria-modal="true"]'))()`);
      await expect.poll(inViewer, { timeout: 10_000 }).toBe(true);

      await viewer.getByRole("button", "Reset").press("Control+1");
      await expect.poll(async () => (await paneFocusState(tauri)).active, { timeout: 10_000 }).toBe("0");
      expect(await inViewer()).toBe(true);
      await expect(viewer).toBeVisible();

      await viewer.getByRole("button", "Reset").press("Escape");
      await expect(viewer).toHaveCount(0);
      await expect.poll(() => paneFocusState(tauri), { timeout: 10_000 }).toEqual({ active: "0", editorFocus: "0" });
      await editorWith(screen, NOTES_TEXT).pressSequentially(TOKEN_VIEWER);
      await expect.poll(() => readFileSync(join(wsRoot, "notes.md"), "utf8").includes(TOKEN_VIEWER), { timeout: 15_000 }).toBe(true);
    },
  );

  test(
    "split-panes: Ctrl+1 closes an open menu, and the pane gets the keyboard",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      await openBoth(screen);
      await openWorkspaceMenu(screen, tauri);
      const item = screen.getByRole("menuitem", "New File");
      await expect(item).toBeVisible();
      await item.press("Control+1");
      await expect(screen.getByRole("menu")).toHaveCount(0);
      // The menu fades out: nothing may take the focus back at the end of it.
      expect(await settled(() => paneFocusState(tauri), { quietMs: 1_000 })).toEqual({ active: "0", editorFocus: "0" });
      await editorWith(screen, NOTES_TEXT).pressSequentially(TOKEN_MENU);
      await expect.poll(() => readFileSync(join(wsRoot, "notes.md"), "utf8").includes(TOKEN_MENU), { timeout: 15_000 }).toBe(true);
    },
  );

  test(
    "split-panes: typing goes into the document of the editor with the focus, not the active pane's",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      const notesOriginal = readFileSync(join(wsRoot, "notes.md"), "utf8");
      await openBoth(screen);
      const editor2 = editorWith(screen, GUIDE_TEXT);
      await editor2.pressSequentially("x");

      // Pane 1's buffer before the token — the defect overwrote it.
      const notesBefore = await paneEditorText(tauri, 0);

      // Pane 1 is the active one, and the focus alone goes to pane 2.
      await editor2.press("Control+1");
      await expect.poll(() => paneFocusState(tauri), { timeout: 10_000 }).toEqual({ active: "0", editorFocus: "0" });
      await tauri.evalJs(`(() => { document.querySelector('[data-pane-index="1"] .cm-content').focus(); return true; })()`);
      await expect.poll(() => paneFocusState(tauri), { timeout: 10_000 }).toEqual({ active: "0", editorFocus: "1" });

      // The discriminating keystroke: keys only, no press on the editor, which
      // would activate its pane.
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