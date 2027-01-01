// Bugbash F10 (stage C2 triage): with guide.adoc open, "Split
// editor" added an empty "Select a file" pane, disabled the view
// tabs and dropped the footer breadcrumb/word count and chat chip.
// Verdict back then: NOT a defect — the empty pane was intended.
// MRK-207 changed that intent: with a document on the screen, the
// split now opens THAT document in the new pane, the way a click in
// the tree would open it there, and the pane still takes the focus
// and the next tree click (split-and-focus). The new pane opens
// empty only when there is nothing to open: a draft, an empty tab,
// a tab not read yet, or no file at all. The pinned pane state is
// read from the DOM because both panes show the same document (the
// strict role queries would match twice).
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
      `f10-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

/** Per pane: its tab names, and whether it is the active one. */
const paneTabs = async (tauri: TauriFixtures["tauri"]) =>
  JSON.parse(
    String(
      await tauri.evalJs(
        `(() => JSON.stringify(Array.from(document.querySelectorAll('[data-pane-index]')).map((pane) => ({
          active: pane.classList.contains('pane-view-active'),
          tabs: Array.from(pane.querySelectorAll('[data-tab-id]')).map((tab) => tab.getAttribute('aria-label')),
        }))))()`,
      ),
    ),
  ) as Array<{ active: boolean; tabs: string[] }>;

describe("bugbash F10 split editor", () => {
  test(
    "Split editor opens the document of the pane in use in the new pane, which takes the next tree click (MRK-207)",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");

      await nav.getByText("guide.adoc").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();

      await screen.getByRole("button", /split editor/i).tap();

      // Pane 1 keeps guide.adoc and pane 2 opens the same document —
      // two headings of it on the screen — with the new pane active.
      // The copy is the pane's preview slot, exactly as a tree click
      // would have opened it there.
      await expect
        .poll(() => paneTabs(tauri), { timeout: 10_000 })
        .toEqual([
          { active: false, tabs: ["guide.adoc"] },
          { active: true, tabs: ["guide.adoc"] },
        ]);
      await expect(screen.getByRole("heading", "Sample guide")).toHaveCount(2);

      // The new pane keeps the focus and takes the next tree click
      // (split-and-focus): as a preview, the copy gives its place to it.
      await nav.getByText("notes.md").tap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();
      await expect
        .poll(() => paneTabs(tauri), { timeout: 10_000 })
        .toEqual([
          { active: false, tabs: ["guide.adoc"] },
          { active: true, tabs: ["notes.md"] },
        ]);
    },
  );

  test(
    "with no file open, the split leaves the new pane on the Select a file prompt",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      // Nothing open: the split has no document to carry over.
      await screen.getByRole("button", /split editor/i).tap();
      await expect
        .poll(() => paneTabs(tauri), { timeout: 10_000 })
        .toEqual([
          { active: false, tabs: [] },
          { active: true, tabs: [] },
        ]);
      await expect(screen.getByText("Select a file")).toHaveCount(2);
    },
  );
});
