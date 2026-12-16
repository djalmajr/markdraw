// Bugbash PV-ABSENT (go-to-symbol + outline-and-references-panel
// explore triage, 2026-12-16, phase 1 static; findings GS-4, OR-3,
// OR-4, OR-6 — one symptom group): the preview body is absent from
// the semantic tree after opening/switching files — guide.adoc
// picked from the workspace symbol picker shows no preview article,
// README.md on a fresh open shows "64 words" and 2 find matches but
// no body until Go back/forward, guide.adoc/intro.adoc on Preview
// show no body, notes.md on Preview shows no body across three
// observations — while in other moments of the same runs the same
// files' previews render fully. Verdict: undecidable statically
// (two candidate mechanisms, neither provable from the code alone):
// (a) app side — on a file switch the Preview effect
// (packages/ui/src/components/preview.tsx:1623 area) parks the old
// article at opacity 0 (preview.tsx:1674) and rebuilds the new
// document in a detached buffer before swapping it in
// (preview.tsx:1839); if the conversion/swap never lands for the
// switched file, the pane stays empty while the footer still counts
// words from the raw editor fallback (packages/ui/src/composables/
// create-app-state.ts:503); (b) engine side — the reader now
// excludes opacity-0 subtrees (tools/e2e-engine-tauri/src/
// reader.ts:55), so an article observed inside that hidden window
// (or stuck in it) reads as absent even though its text is in the
// DOM, which is also how Find in preview could count matches the
// tree did not list. These plain probes separate the hypotheses on
// the real app: passing pins the transient/reader reading; a
// timeout reproduces an app defect (the swap never lands) and phase
// 2 then bisects with DOM reads of the article (children, inline
// opacity, the html signal) as in outline-headings.e2e.ts.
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
      `trih-pvabs-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash PV-ABSENT preview body after switching files", () => {
  test(
    "switching files in Preview re-renders each document's body",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").tap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();

      await screen.getByRole("tab", "Preview").tap();
      await nav.getByText("README.md").tap();
      await expect(screen.getByRole("heading", "Sample workspace")).toBeVisible();

      await nav.getByText("guide.adoc").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();
    },
  );

  test(
    "a heading picked in the workspace symbol picker opens a rendered preview",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").tap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();

      await nav.press("Control+Shift+p");
      await expect(screen.getByPlaceholder("Type a command…")).toBeVisible();
      await screen.getByRole("option", { name: /Go to Symbol in Workspace/ }).tap();
      await expect(screen.getByPlaceholder("Type a heading or file…")).toBeVisible();

      await screen.getByRole("option", { name: /First section/ }).tap();
      // "First section" exists only as a rendered preview heading —
      // the editor shows the AsciiDoc source line, not a heading.
      await expect(screen.getByRole("heading", "First section")).toBeVisible();
    },
  );
});
