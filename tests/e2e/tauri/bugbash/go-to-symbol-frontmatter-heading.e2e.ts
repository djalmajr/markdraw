// Bugbash GS-1 (go-to-symbol-and-workspace-symbol explore triage,
// 2026-12-16, phase 1 static; findings 1 and 3, one cause): both
// symbol pickers list the front-matter line "tags: [e2e, demo]" as a
// level-2 heading ("## tags: [e2e, demo]" line 3 in the current-file
// picker; the same row attributed to notes.md in the workspace
// picker). Verdict: app defect (low). extractMarkdownHeadings
// (packages/core/src/headings.ts:60) scans the raw source and never
// skips the YAML front-matter block: the closing "---" fence matches
// SETEXT_UNDERLINE_H2 (headings.ts:39) for the line above it, so the
// last front-matter line becomes a level-2 heading (headings.ts:100).
// The renderers strip front-matter first (packages/core/src/
// converter.ts:105), which is why the editor/preview never show it
// as a heading. Consumers of the same extractor: the current-file
// picker (packages/ui/src/components/app-shell.tsx:582) and the
// workspace picker via buildWorkspaceSymbols (packages/core/src/
// workspace-symbols.ts:38) — both cases below. Expected failure
// until the extractor skips the front-matter block.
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
      `trih-gs1-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash GS-1 front-matter line listed as a heading", () => {
  test(
    "current-file symbol picker lists only real headings of notes.md",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "GS-1 app defect (low): extractMarkdownHeadings (headings.ts:60) does not skip YAML front-matter, so the closing --- turns the tags line into a Setext H2 row in the picker",
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").tap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();

      await nav.press("Control+Shift+o");
      await expect(screen.getByPlaceholder("Type a heading…")).toBeVisible();
      // The picker is populated with the real headings...
      await expect(screen.getByRole("option", { name: /Section B/ })).toBeVisible();
      // ...and the front-matter line is not one of them.
      await expect(screen.getByRole("option", { name: /tags:/ })).toHaveCount(0);
    },
  );

  test(
    "workspace symbol picker lists only real headings across the workspace",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "GS-1 app defect (low): same extractor feeds buildWorkspaceSymbols (workspace-symbols.ts:38), so the workspace picker also lists the notes.md front-matter line as a heading",
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").tap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();

      await nav.press("Control+Shift+p");
      await expect(screen.getByPlaceholder("Type a command…")).toBeVisible();
      await screen.getByRole("option", { name: /Go to Symbol in Workspace/ }).tap();

      await expect(screen.getByPlaceholder("Type a heading or file…")).toBeVisible();
      await expect(screen.getByRole("option", { name: /First section/ })).toBeVisible();
      await expect(screen.getByRole("option", { name: /tags:/ })).toHaveCount(0);
    },
  );
});
