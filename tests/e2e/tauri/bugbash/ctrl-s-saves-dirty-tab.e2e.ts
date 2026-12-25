// MRK-136 #2 — Ctrl+S must persist a dirty tab and clear its unsaved
// marker. The edit is made through the real editor, over a file that is
// read-only until the explicit save: the autosave cannot take its place. The disk oracle is the
// fixture read before typing plus the token typed by the test.
import { cpSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { lockFile } from "../support/lock-file.ts";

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
const TOKEN = "MRK136_SAVE_TOKEN";

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    const root = join(
      PROJECT_ROOT,
      ".tmp",
      "bugbash",
      `mrk136-save-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

const tabDirty = (name: string) =>
  `(() => { const tab = document.querySelector('.tab-bar-item[aria-label=${JSON.stringify(name)}]'); return tab !== null && tab.querySelector('.tab-bar-item-dirty') !== null; })()`;

function isUnsupportedCapability(error: unknown): boolean {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? error.code
      : undefined;
  return (
    code === "UNSUPPORTED_CAPABILITY" ||
    String(error).includes("UNSUPPORTED_CAPABILITY")
  );
}

describe("bugbash MRK-136 #2 Ctrl+S saves a dirty tab", () => {
  test(
    "MRK-136 #2: Ctrl+S clears the dirty marker and writes the typed token to disk",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      const notesPath = join(wsRoot, "notes.md");
      const originalNotes = readFileSync(notesPath, "utf8");
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").tap();
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
      await screen.getByRole("tab", "Edit").tap();
      const editor = screen
        .getByRole("textbox")
        .filter({ hasText: "Sample notes" });
      await expect(editor).toBeVisible();
      const unlock = lockFile(notesPath);
      try {
        await editor.pressSequentially(TOKEN);
        await screen.getByRole("tab", "Preview").tap();
        await expect
          .poll(() => tauri.evalJs(tabDirty("notes.md")), { timeout: 10_000 })
          .toBe(true);
        expect(readFileSync(notesPath, "utf8")).toBe(originalNotes);
      } finally {
        unlock();
      }

      try {
        await nav.press("Control+s");
      } catch (error) {
        if (!isUnsupportedCapability(error)) throw error;
        await tauri.evalJs(
          `(() => { const target = document.activeElement ?? document.body; target.dispatchEvent(new KeyboardEvent('keydown', { key: 's', code: 'KeyS', ctrlKey: true, bubbles: true, cancelable: true })); return 'pressed'; })()`,
        );
      }

      await expect
        .poll(() => tauri.evalJs(tabDirty("notes.md")), { timeout: 10_000 })
        .toBe(false);
      await expect
        .poll(
          () => {
            const saved = readFileSync(notesPath, "utf8");
            return saved.includes(TOKEN) && saved.replace(TOKEN, "") === originalNotes;
          },
          { timeout: 10_000 },
        )
        .toBe(true);
      const saved = readFileSync(notesPath, "utf8");
      expect(saved).toContain(TOKEN);
      expect(saved.replace(TOKEN, "")).toBe(originalNotes);
      // Toast/status feedback is intentionally not asserted: whether another
      // visible save confirmation is required is a product question.
    },
  );
});
