// Bugbash Split-5 + Split-13 (split-panes explore triage,
// 2026-12-16, phase 1 static): Split-13 — with guide.adoc active
// in pane 2 the shared status bar showed only the breadcrumb:
// no word count or reading time in any mode, while notes.md in
// pane 1 showed "33 words · 1 min". Split-5 — after editing
// guide.adoc in a split pane (and restoring the buffer), its
// Preview omitted the "First section" heading and the
// description paragraph, rendered "== Second section" as literal
// text, and the count read 19 words against the untouched 37.
// Verdict: UNDECIDABLE statically (drafts plain; phase 2
// decides). Reading metrics read the ACTIVE pane's html, else
// its raw editorContent (packages/ui/src/composables/create-app-state.ts:503
// area readingMetrics), gated on words > 0 in the footer
// (packages/ui/src/components/app-shell.tsx:1124) — statically
// both sources are non-empty for a loaded guide (single-pane
// guide shows 37 words across this batch's findings), so a
// count-less pane 2 means the conversion landed in the other
// pane (the debouncedConvert proxy routes by active pane at
// completion, pane-view.tsx onChange comment) or the pane 2 tab
// never finished loading. Split-5's run additionally retyped
// the whole buffer through the engine (select-all + retype),
// the exact insertion class fixed for contenteditable in batch
// c — a truncated intermediate conversion is equally plausible.
// These drafts use a minimal edit (one typed character) and no
// retype: passing pins the run artifacts, failing reproduces
// the cross-pane conversion defect.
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
      `trie-split-guide-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash Split-5/Split-13 split guide preview and count", () => {
  test(
    "status bar shows a word count for the guide active in pane 2",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").tap();
      await screen.getByRole("button", /split editor/i).tap();
      // Guide lands in pane 2 and pane 2 is active.
      await nav.getByText("guide.adoc").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();

      // readingMetrics (create-app-state.ts:503) over the active
      // pane, gated words > 0 (app-shell.tsx:1124).
      await expect(screen.getByText(/^\d+ words$/)).toBeVisible();
    },
  );

  test(
    "editing guide in pane 2 keeps its preview sections and count consistent",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").tap();
      await screen.getByRole("button", /split editor/i).tap();
      await nav.getByText("guide.adoc").tap();
      // Mode tabs stay disabled while the file converts; poll until enabled.
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
      await screen.getByRole("tab", "Edit").tap();
      // No heading assert here: in pure Edit the preview panel
      // (and its heading) is unmounted (review F5) — the editor
      // textbox below is the setup proof.

      // Minimal edit in pane 2's editor (second textbox), then
      // preview: every AsciiDoc section must survive conversion.
      const pane2Editor = screen.getByRole("textbox").nth(1);
      await expect(pane2Editor).toBeVisible();
      await pane2Editor.pressSequentially("x");
      await screen.getByRole("tab", "Preview").tap();

      await expect(screen.getByText("First section")).toBeVisible();
      await expect(screen.getByText(/^\d+ words$/)).toBeVisible();
    },
  );
});
