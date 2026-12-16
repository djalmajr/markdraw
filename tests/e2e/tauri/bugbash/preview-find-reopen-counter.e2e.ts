// Bugbash CP-16 (command-palette-run explore triage, 2026-12-16,
// phase 1 static): the preview find bar reopened with its field
// holding "sample" while the counter read "0/0", although the
// open document matches and retyping the same query immediately
// showed "1/1". Verdict: UNDECIDABLE statically (draft plain;
// phase 2 decides). The query signal survives close/open inside
// one pane mount (SearchOverlay query at
// packages/ui/src/components/search-overlay.tsx:109; the overlay
// stays mounted, visibility toggles), and the highlight effect
// re-runs on visibility change but only after a 120 ms debounce
// (:346) — so an observation taken inside the debounce window
// reads the stale "0/0" (timing/engine artifact hypothesis),
// while a counter that never recomputes on reopen would be an
// app defect. This draft reopens the bar and lets the assertion
// poll past the debounce: passing pins the timing artifact,
// failing proves the stale counter. Distinct from PV-5/PV-12
// (query LOST on unmount — already drafted in
// find-query-lost-on-unmount.e2e.ts); here the query survives.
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
      `trie-preview-find-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash CP-16 preview find counter on reopen", () => {
  test(
    "reopened preview find bar shows the retained query and its match count without retyping",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("guide.adoc").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();
      await screen.getByRole("tab", "Edit & Preview").tap();

      const toggle = screen.getByRole("button", { name: /find in preview/i });
      await toggle.tap();
      const field = screen.getByPlaceholder("Find in page...");
      await field.fill("sample");
      await expect(screen.getByText("1/1")).toBeVisible();

      await toggle.tap();
      await expect(field).toBeHidden();

      await toggle.tap();
      await expect(field).toHaveValue("sample");
      // Polls past the 120 ms highlight debounce (search-overlay.tsx:346):
      // a pass confirms the timing artifact, a timeout proves the
      // stale "0/0" counter as an app defect.
      await expect(screen.getByText("1/1")).toBeVisible();
    },
  );
});
