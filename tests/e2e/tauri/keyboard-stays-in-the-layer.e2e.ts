// The keyboard stays in the layer that covers the document.
//
// The help, a viewer, and a palette cover the page; what is typed goes to the
// layer that shows itself, not to the document behind. What changes the
// document, the tabs or the panes behind the viewer does nothing; what belongs
// to the viewer (Esc, zoom) stays. Only here do the keys come
// from a real web view, with the focus of a real browser: the unit tests of
// the same rules are in packages/ui/src/components/desktop-open-document.vtest.tsx,
// palette-focus.vtest.tsx, and shortcuts-help.vtest.tsx.
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..");
const SAMPLE = join(PROJECT_ROOT, "apps/desktop/e2e/fixtures/sample-workspace");

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    const root = join(
      PROJECT_ROOT,
      ".tmp",
      "e2e",
      `layers-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

/** Where the keyboard is, as the browser sees it. */
interface FocusState {
  inHelp: boolean; inPalette: boolean; inViewer: boolean; onField: boolean;
  onEditor: boolean; onDocument: boolean; role: string; name: string;
}

async function focusState(tauri: TauriFixtures["tauri"]): Promise<FocusState> {
  return JSON.parse(String(await tauri.evalJs(
    `(() => JSON.stringify({
      inHelp: !!document.activeElement?.closest('.shortcuts-help-backdrop'),
      inPalette: !!document.activeElement?.closest('.quick-open-panel'),
      inViewer: !!document.activeElement?.closest('[role="dialog"][aria-modal="true"]'),
      onField: document.activeElement?.classList.contains('quick-open-input') ?? false,
      onEditor: !!document.activeElement?.closest('.cm-content'),
      onDocument: document.activeElement?.getAttribute('role') === 'document'
        && !!(document.activeElement?.closest('[data-pane-index="0"]')),
      role: document.activeElement?.getAttribute('role') ?? '',
      name: document.activeElement?.getAttribute('aria-label') ?? '',
    }))()`,
  ))) as FocusState;
}

const editorText = async (tauri: TauriFixtures["tauri"]): Promise<string> =>
  String(await tauri.evalJs(
    `(() => document.querySelector('[data-pane-index="0"] .cm-content')?.textContent ?? '')()`,
  ));

/** notes.md's editor: the chat composer is a second mounted textbox. */
const editorOfNotes = (screen: TauriTestFixtures["screen"]) =>
  screen.getByRole("textbox").filter({ hasText: "Sample notes" });

describe("the keyboard stays in the layer covering the document", () => {
  test(
    "the help takes the keyboard, nothing typed reaches the document, and the caret is where it was",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      await screen.getByRole("navigation").getByText("notes.md").tap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();
      await screen.getByRole("tab", "Edit").tap();
      const editor = editorOfNotes(screen);
      await editor.tap();
      await editor.pressSequentially("aa");
      expect(await focusState(tauri)).toMatchObject({ onEditor: true });

      await editor.press("Control+/");
      const help = screen.getByRole("region", "Keyboard shortcuts");
      await expect.poll(() => focusState(tauri), { timeout: 10_000 }).toMatchObject({ inHelp: true });
      // Keys typed over the help do not reach the document behind it.
      await help.press("z");
      await help.press("z");
      expect(await editorText(tauri)).not.toContain("z");
      expect(readFileSync(join(wsRoot, "notes.md"), "utf8")).not.toContain("z");

      // Tab goes round inside the help: its body is the only stop.
      await help.press("Tab");
      expect((await focusState(tauri)).inHelp).toBe(true);
      await help.press("Shift+Tab");
      expect((await focusState(tauri)).inHelp).toBe(true);

      // The key that opened it closes it, and the keyboard goes back to the caret.
      await help.press("Control+/");
      await expect.poll(async () => (await focusState(tauri)).onEditor, { timeout: 10_000 }).toBe(true);
      await editor.pressSequentially("bb");
      // The caret did not move under the help: the pairs stay together.
      await expect.poll(() => editorText(tauri), { timeout: 10_000 }).toContain("aabb");
    },
  );

  test(
    "behind the viewer of an image: Ctrl+W closes no tab, Ctrl+L leaves the keyboard",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      await screen.getByRole("navigation").getByText("picture.md").tap();
      void wsRoot;
      await screen.getByRole("img", "picture").tap();
      await screen.getByRole("button", "Zoom (open viewer)").tap();
      const viewer = screen.getByRole("dialog", "Image viewer");
      await expect(viewer).toBeVisible();
      await expect.poll(() => focusState(tauri), { timeout: 10_000 }).toMatchObject({ inViewer: true });

      await viewer.getByRole("button", "Reset").press("Control+w");
      // The class behind does nothing: no tab closes, no question is asked,
      // the viewer keeps the keyboard.
      expect(Number(await tauri.evalJs(`(() => document.querySelectorAll('.tab-bar-item').length)()`))).toBe(1);
      expect(Number(await tauri.evalJs(`(() => document.querySelectorAll('[role="alertdialog"]').length)()`))).toBe(0);
      expect((await focusState(tauri)).inViewer).toBe(true);

      await viewer.getByRole("button", "Reset").press("Control+l");
      expect((await focusState(tauri)).inViewer).toBe(true);

      // What belongs to the viewer still answers.
      await viewer.getByRole("button", "Reset").press("Escape");
      await expect(viewer).toHaveCount(0);
    },
  );

  test(
    "Tab in Quick Open stays inside Quick Open, also with only its field",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      await screen.getByRole("navigation").getByText("notes.md").tap();
      await screen.getByRole("tab", "Edit").tap();
      await editorOfNotes(screen).press("Control+p");
      // The key goes to the field of the palette itself: `press` focuses it.
      const field = screen.getByPlaceholder("Type a file name…");
      await expect.poll(() => focusState(tauri), { timeout: 10_000 }).toMatchObject({ inPalette: true, onField: true });

      // The field is the only stop: the edge wraps inside, the page is not reached.
      await field.press("Tab");
      expect(await focusState(tauri)).toMatchObject({ inPalette: true, onField: true });
      await field.press("Shift+Tab");
      expect(await focusState(tauri)).toMatchObject({ inPalette: true, onField: true });

      // With a second stop, Tab moves between the stops and stays in the panel.
      await field.pressSequentially("no");
      await field.press("Tab");
      expect((await focusState(tauri)).inPalette).toBe(true);

      await field.press("Escape");
      await expect.poll(async () => (await focusState(tauri)).inPalette, { timeout: 10_000 }).toBe(false);
      // The Tab never reached the page: the folder's file is untouched.
      expect(readFileSync(join(wsRoot, "notes.md"), "utf8")).toContain("# Sample notes");
    },
  );

  test(
    "in Preview, Ctrl+1 gives the keyboard to the area of the document that says its name",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      await screen.getByRole("navigation").getByText("notes.md").tap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();
      await screen.getByRole("tab", "Preview").tap();
      // Ctrl+1 answers only with two panes.
      await screen.getByRole("button", /split editor/i).tap();
      // The chat takes the keyboard, away from the document; pane 0 shows
      // only the preview.
      const heading = screen.getByRole("heading", "Sample notes");
      await heading.press("Control+l");
      const composer = screen.getByPlaceholder(/ask about|ask anything/i);
      await expect(composer).toBeVisible();
      await composer.press("Control+1");
      // The pane asked for has no editor on the screen: the keyboard goes to
      // the area of the document, which says what it shows.
      await expect
        .poll(() => focusState(tauri), { timeout: 10_000 })
        .toMatchObject({ onDocument: true, role: "document", name: "notes.md" });
      // It is the document of this folder's window, the one that was opened.
      expect(readFileSync(join(wsRoot, "notes.md"), "utf8")).toContain("# Sample notes");
    },
  );
});
