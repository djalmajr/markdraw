// MRK-410: the "Add to chat" piece carries the name and the lines of the
// document the text was selected in, not of the pane that happens to be in
// use when the person clicks. One file selected in pane 1, the other pane
// opened after it and in use: the composer still says `notes.md`.
import { cpSync, rmSync } from "node:fs";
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
const SAMPLE = join(PROJECT_ROOT, "apps/desktop/e2e/fixtures/sample-workspace");

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    const root = join(
      PROJECT_ROOT,
      ".tmp",
      "add-to-chat",
      `per-pane-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

type Tauri = TauriFixtures["tauri"];

/** Selects the first text of `selector` in pane 0, as the end of a drag leaves it. */
const selectInPane0 = (tauri: Tauri, selector: string) =>
  tauri.evalJs(`(() => {
    const el = document.querySelector(${JSON.stringify(`[data-pane-index="0"] ${selector}`)});
    el.closest('.cm-content')?.focus();
    getSelection().selectAllChildren(el);
    el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, detail: 1 }));
    return getSelection().toString();
  })()`);

describe("Add to chat names the pane it was selected in (MRK-410)", () => {
  test("the other pane opened after it and is in use: the piece is still of the first document", async ({ screen, tauri, wsRoot }) => {
    void wsRoot;
    const nav = screen.getByRole("navigation");
    const message = screen.getByPlaceholder(/ask about|ask anything/i);
    await nav.getByText("notes.md").doubleTap();
    await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
    await screen.getByRole("tab", "Edit").tap();
    await expect.poll(() => tauri.evalJs(
      `Boolean(document.querySelector('[data-pane-index="0"] .cm-line'))`,
    )).toBe(true);

    // The selection is of notes.md, in the pane in use: the button shows.
    expect(await selectInPane0(tauri, ".cm-line:nth-child(6)")).toBe("# Sample notes");
    const button = screen.getByRole("button", /^add to chat/i);
    await expect(button).toBeVisible();

    // The app splits, the new pane takes the screen, and another document
    // opens there, in the mode of the pane: Edit, as the document that was split.
    // The button stays: it is of the text, not of the screen.
    await screen.getByRole("button", /split editor/i).tap();
    await nav.getByText("guide.adoc").tap();
    await expect.poll(() => tauri.evalJs(
      `document.querySelector('[data-pane-index="1"] .cm-content')?.textContent ?? ''`,
    )).toContain("Sample guide");
    await expect(button).toBeVisible();

    await button.tap();
    // The piece names its own document, not the one on the screen.
    await expect(message).toHaveValue(/@notes\.md:/);
    const drafted = await message.inputValue();
    expect(drafted).not.toContain("guide.adoc");
  });

  test("the key takes the text selected in the preview of the other pane with the name of its document", async ({ screen, tauri, wsRoot }) => {
    void wsRoot;
    const nav = screen.getByRole("navigation");
    const message = screen.getByPlaceholder(/ask about|ask anything/i);
    await nav.getByText("notes.md").doubleTap();
    await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();
    await screen.getByRole("button", /split editor/i).tap();
    await nav.getByText("guide.adoc").tap();
    await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();

    // The text of pane 1 is selected, and pane 2 is the one in use.
    expect(await selectInPane0(tauri, ".doc-body h1")).toBe("Sample notes");
    await expect.poll(() => tauri.evalJs(`document.querySelector('.pane-view-active')?.dataset.paneIndex`)).toBe("1");
    await tauri.evalJs(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'i', code: 'KeyI', ctrlKey: true, bubbles: true, cancelable: true })); 'pressed'`);
    await expect(message).toHaveValue(/@notes\.md:/);
    expect(await message.inputValue()).not.toContain("guide.adoc");
  });
});
