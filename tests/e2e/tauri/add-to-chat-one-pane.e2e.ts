// MRK-340: with one pane alone, the text that a person selects shows "Add to
// chat", in the preview and in the editor, and a step of the search does not.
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
const SAMPLE = join(
  PROJECT_ROOT,
  "apps/desktop/e2e/fixtures/sample-workspace",
);

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    const root = join(
      PROJECT_ROOT,
      ".tmp",
      "add-to-chat",
      `one-pane-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

const seen = (tauri: Tauri, selector: string) =>
  tauri.evalJs(`Boolean(document.querySelector(${JSON.stringify(`[data-pane-index="0"] ${selector}`)})?.textContent.trim())`);

/** Selects the first text of `selector`, as the end of a drag leaves it. */
const select = (tauri: Tauri, selector: string) =>
  tauri.evalJs(`(() => {
    const el = document.querySelector(${JSON.stringify(`[data-pane-index="0"] ${selector}`)});
    el.closest('.cm-content')?.focus();
    getSelection().selectAllChildren(el);
    el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, detail: 1 }));
    return getSelection().toString();
  })()`);

describe("Add to chat on a selected text, with one pane (MRK-340)", () => {
  test("ai-attachments-and-context: the button is over the text of the preview and of the editor, and not over a result of the search", async ({ screen, tauri, wsRoot }) => {
    void wsRoot;
    const button = screen.getByRole("button", /^add to chat/i);
    // The text goes into the message as a reference to it.
    const message = screen.getByPlaceholder(/ask about|ask anything/i);
    await screen.getByRole("navigation").getByText("notes.md").doubleTap();
    await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
    await expect.poll(() => seen(tauri, ".doc-body p")).toBe(true);

    expect(await select(tauri, ".doc-body p")).toContain("A short markdown file");
    await expect(button).toBeVisible();
    await button.tap();
    await expect(message).toHaveValue(/@notes\.md:sel/);
    await expect(button).toHaveCount(0);

    await screen.getByRole("tab", "Edit").tap();
    await expect.poll(() => seen(tauri, ".cm-line")).toBe(true);
    // A step of the search selects its result, and the person did not.
    await screen.getByRole("button", /find in editor/i).tap();
    const field = screen.getByPlaceholder("Find in editor...");
    await field.fill("markdown");
    await field.press("Enter");
    await expect
      .poll(() => tauri.evalJs(`document.querySelector('[data-pane-index="0"] .search-overlay-editor .search-count').textContent.trim()`))
      .toMatch(/^1\/\d+$/);
    // The button would come in the same turn as the selection.
    await tauri.evalJs(`new Promise((resolve) => setTimeout(() => resolve('later'), 500))`);
    await expect(button).toHaveCount(0);
    await field.press("Escape");

    const line = `.cm-line:nth-child(6)`;
    expect(await select(tauri, line)).toBe("# Sample notes");
    await expect(button).toBeVisible();
    await button.tap();
    await expect(message).toHaveValue(/@notes\.md:6-6/);
  });
});
