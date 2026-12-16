// Bugbash PV-5 + PV-12 (preview-modes-and-find explore triage,
// 2026-12-16, phase 1 static): PV-5 — the editor find query and its
// counter reset to empty/"0/0" after switching Edit & Preview →
// Preview → Edit & Preview. PV-12 — both find bars lost their query
// after opening and closing a New Tab (reproduced twice in the run).
// Verdict: app defect (one cause). The query/options signals live in
// SearchOverlay (packages/ui/src/components/search-overlay.tsx,
// `query`/`options` createSignal) and, for the editor, again in
// Editor (packages/ui/src/components/editor.tsx, searchQuery) —
// while only the bar's visibility (`searchOpen`) is lifted to
// app-state. Preview mode unmounts the editor (pane-view.tsx, the
// editor Show excludes editorMode "preview") and an empty New Tab
// unmounts both panels (selectedFile null gates both Shows), so on
// remount the bars reopen (visibility survived) with a fresh empty
// query. Switching between two loaded file tabs keeps the panels
// mounted, which is why the run saw the query survive those.
// Expected failure until the query/options live above the unmount
// boundary (or are restored per pane).
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts and adjusts locators).
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "../../../../tools/e2e-engine-tauri/src/index.ts";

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
      `tric-pv5-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash PV-5/PV-12 find query across unmounts", () => {
  test(
    "editor find query survives an Edit & Preview → Preview → Edit & Preview round-trip (PV-5)",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "PV-5 app defect: Preview unmounts the editor/SearchOverlay, so the find query and counter reset to empty/0/0 on return",
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").tap();
      // Mode tabs stay disabled while the file converts; poll until enabled.
      await expect(screen.getByRole("tab", "Edit & Preview")).toBeEnabled();
      await screen.getByRole("tab", "Edit & Preview").tap();

      await screen.getByRole("button", /find in editor/i).tap();
      const editorFind = screen.getByPlaceholder("Find in editor...");
      await editorFind.fill("Sample");
      await expect(screen.getByText("1/2")).toBeVisible();

      await screen.getByRole("tab", "Preview").tap();
      await screen.getByRole("tab", "Edit & Preview").tap();

      // Correct behaviour: the bar reopens with the same query/counter.
      await expect(editorFind).toHaveValue("Sample");
      await expect(screen.getByText("1/2")).toBeVisible();
    },
  );

  test(
    "both find queries survive opening and closing a New Tab (PV-12)",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "PV-12 app defect: the empty New Tab unmounts both panels, so both find bars reopen empty/0/0 after it closes",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("guide.adoc").tap();
      await expect(screen.getByRole("tab", "Edit & Preview")).toBeEnabled();
      await screen.getByRole("tab", "Edit & Preview").tap();

      await screen.getByRole("button", /find in editor/i).tap();
      await screen.getByPlaceholder("Find in editor...").fill("section");
      await screen.getByRole("button", /find in preview/i).tap();
      await screen.getByPlaceholder("Find in page...").fill("section");

      const readCounters = async (): Promise<string[]> =>
        JSON.parse(
          String(
            await tauri.evalJs(
              `JSON.stringify(Array.prototype.slice.call(document.querySelectorAll('.search-count')).map(function (n) { return (n.textContent || '').trim(); }))`,
            ),
          ),
        ) as string[];
      expect((await readCounters()).sort()).toEqual(["1/2", "1/2"]);

      await screen.getByRole("button", "New Tab").tap();
      await expect(screen.getByText("Select a file")).toBeVisible();

      // Close the empty tab (locator draft: its tab-bar close button).
      await tauri.evalJs(
        `const items = Array.prototype.slice.call(document.querySelectorAll('.tab-bar-item')); const empty = items.find(function (el) { const name = el.querySelector('.tab-bar-item-name'); return name && (name.textContent || '').trim() === 'New Tab'; }); if (!empty) throw new Error('empty New Tab tab not found'); const btn = empty.querySelector('.tab-bar-item-close'); if (!(btn instanceof HTMLElement)) throw new Error('close button not found'); btn.click(); 'closed'`,
      );
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();

      // Correct behaviour: both bars reopen with query/counter intact.
      await expect(
        screen.getByPlaceholder("Find in editor..."),
      ).toHaveValue("section");
      await expect(screen.getByPlaceholder("Find in page...")).toHaveValue(
        "section",
      );
      expect((await readCounters()).sort()).toEqual(["1/2", "1/2"]);
    },
  );
});
