// MRK-251: deleting all the text of guide.adoc in "Edit & Preview" saved an
// empty file and took the counter away, but the preview kept the old text, also
// after going to "Preview". An empty document has an empty preview, and Undo
// brings the text, the preview and the counter back.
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
      `mrk251-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

const EDITOR = `.editor-panel .cm-content`;

// The text of the preview that is on screen. Not by visibility: the old text
// stayed there, transparent.
const previewText = async (tauri: TauriFixtures["tauri"]): Promise<string> =>
  String(
    await tauri.evalJs(
      `(() => { const article = document.querySelector('[data-pane-index="0"] article.doc-body'); return article ? (article.textContent || '').trim() : 'no preview'; })()`,
    ),
  );

// Selects all the text as a person does, and deletes it with one input event.
const deleteAllText = async (tauri: TauriFixtures["tauri"]): Promise<void> => {
  const result = await tauri.evalJs(
    `(() => {
      const cm = document.querySelector(${JSON.stringify(EDITOR)});
      if (!(cm instanceof HTMLElement)) throw new Error('editor not found');
      cm.focus();
      document.execCommand('selectAll');
      document.execCommand('delete');
      return 'deleted';
    })()`,
  );
  if (result !== "deleted") throw new Error(`deleteAllText failed: ${JSON.stringify(result)}`);
};

describe("bugbash MRK-251 an empty document has an empty preview", () => {
  test(
    "MRK-251: deleting all the text of an AsciiDoc document empties its preview, and Undo brings it back",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      const file = join(wsRoot, "guide.adoc");
      const original = readFileSync(file, "utf8");
      const words = screen.getByText(/^\d+ words?$/);
      await screen.getByRole("navigation").getByText("guide.adoc").tap();
      await expect(screen.getByRole("tab", "Edit & Preview")).toBeEnabled();
      await screen.getByRole("tab", "Edit & Preview").tap();
      await expect(screen.getByRole("heading", "First section")).toBeVisible();
      const before = await words.textContent();

      await deleteAllText(tauri);
      await expect.poll(() => previewText(tauri), { timeout: 10_000 }).toBe("");
      await expect(words).toHaveCount(0);
      await expect.poll(() => readFileSync(file, "utf8"), { timeout: 10_000 }).toBe("");

      await screen.getByRole("tab", "Preview").tap();
      await expect(screen.getByRole("tab", "Preview")).toBeSelected();
      expect(await previewText(tauri)).toBe("");

      await screen.getByRole("tab", "Edit & Preview").tap();
      await screen.getByRole("button", "Undo").tap();
      await expect.poll(() => previewText(tauri), { timeout: 10_000 }).toContain("Body paragraph with emphasis.");
      await expect(words).toHaveText(before ?? "");
      await expect.poll(() => readFileSync(file, "utf8"), { timeout: 10_000 }).toBe(original);
    },
  );
});
