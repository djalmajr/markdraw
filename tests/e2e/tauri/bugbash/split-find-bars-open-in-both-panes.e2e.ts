// Bugbash Split-9 + Split-16 (split-panes explore triage,
// 2026-12-16, phase 1 static): "Find in editor" pressed in one
// split pane opened (and pressed) the find bar in BOTH panes
// (Split-9; queries themselves stayed independent — typing in
// the right bar only moved the right counter), and "Find in
// preview" in one pane opened/closed the preview bar in both
// (Split-16). Verdict: app defect (one cause each bar kind).
// Bar visibility is a single app-state signal per kind —
// editorSearchOpen (packages/ui/src/composables/create-app-state.ts)
// and previewSearchOpen — and every pane passes that same
// signal to its toolbar/overlay
// (packages/ui/src/components/pane-view.tsx editor,
// and preview), so one pane's toggle presses both Toggle
// buttons and mounts both bars. Queries live per SearchOverlay
// instance (search-overlay.tsx:109), which is why the bars are
// half-independent. Expected failure until visibility is
// per-pane like the searches themselves. Contrast the global
// editor SETTINGS signals (split-shared-editor-settings): find
// is a per-editor widget, not a user preference.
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
      `trie-split-find-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

// Count only VISIBLE find inputs: both panes always MOUNT their
// SearchOverlay (visibility is the `.search-overlay-hidden` CSS
// class on the wrapper), so a raw DOM count is 2 before and after
// any per-pane-visibility fix (review F2). Excluding inputs under
// a hidden wrapper makes the count discriminate.
const countVisibleInputs = async (
  tauri: TauriFixtures["tauri"],
  placeholder: string,
): Promise<number> =>
  Number(
    await tauri.evalJs(
      `(() => Array.prototype.slice.call(document.querySelectorAll('input[placeholder="${placeholder}"]')).filter(function (i) { return !i.closest('.search-overlay-hidden'); }).length)()`,
    ),
  );

describe("bugbash Split-9/Split-16 split find bars", () => {
  test(
    "Find in editor in pane 2 opens a bar in that pane only",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "Split-9 app defect: editorSearchOpen is one global signal (create-app-state.ts) read by both panes (pane-view.tsx), so one toggle opens both bars",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").tap();
      // Mode tabs stay disabled while the file converts; poll until enabled.
      await expect(screen.getByRole("tab", "Edit & Preview")).toBeEnabled();
      await screen.getByRole("tab", "Edit & Preview").tap();
      // The first document is loaded in its new mode before the next one
      // is opened: opened in a row, the last one can stay unloaded.
      await expect(
        screen.getByRole("textbox").filter({ hasText: "Sample notes" }),
      ).toBeVisible();
      await screen.getByRole("button", /split editor/i).tap();
      await nav.getByText("guide.adoc").tap();
      // Edit & Preview (not pure Edit): the heading assert below
      // lives in the preview panel, unmounted in pure Edit (F5).
      await expect(screen.getByRole("tab", "Edit & Preview")).toBeEnabled();
      await screen.getByRole("tab", "Edit & Preview").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();

      const finds = screen.getByRole("button", { name: /find in editor/i });
      await expect(finds).toHaveCount(2);
      await finds.nth(1).tap();

      await expect
        .poll(() => countVisibleInputs(tauri, "Find in editor..."))
        .toBe(1);
    },
  );

  test(
    "Find in preview in pane 1 opens a bar in that pane only",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "Split-16 app defect: previewSearchOpen is one global signal (create-app-state.ts) read by both panes (pane-view.tsx), so one toggle opens both preview bars",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").tap();
      // Mode tabs stay disabled while the file converts; poll until enabled.
      await expect(screen.getByRole("tab", "Edit & Preview")).toBeEnabled();
      await screen.getByRole("tab", "Edit & Preview").tap();
      // The first document is loaded in its new mode before the next one
      // is opened: opened in a row, the last one can stay unloaded.
      await expect(
        screen.getByRole("textbox").filter({ hasText: "Sample notes" }),
      ).toBeVisible();
      await screen.getByRole("button", /split editor/i).tap();
      await nav.getByText("guide.adoc").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();

      const finds = screen.getByRole("button", { name: /find in preview/i });
      await expect(finds).toHaveCount(2);
      await finds.nth(0).tap();

      await expect
        .poll(() => countVisibleInputs(tauri, "Find in page..."))
        .toBe(1);
    },
  );
});
