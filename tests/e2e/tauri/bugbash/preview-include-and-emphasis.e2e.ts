// Bugbash F6 (edit-save-document explore triage, 2026-12-16, phase 1
// static): Preview of guide.adoc reportedly left literal "include::"
// text and a dangling "emphasis" reference ("This text is included
// from via .", "Body paragraph with ."). Verdict: NOT a defect —
// model misreading of the semantic tree. The included file's sentence
// is "This text is included from `partials/intro.adoc` via
// `include::`." (apps/desktop/e2e/fixtures/sample-workspace/
// partials/intro.adoc): the inline-code spans and the <em>emphasis</em>
// element surface as separate tree nodes, which the explorer read as
// broken sentences. The include itself resolves (collectIncludes /
// convertAdoc in packages/core/src/asciidoc.ts). The garbled frontmatter
// line at the top of that run's preview was residue of the F3/F4
// typing corruption, not a Preview defect. This test pins the intact
// fixture rendering.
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
      `esd-f6-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash F6 guide.adoc preview rendering", () => {
  test(
    "Preview resolves the include and renders emphasis as readable text",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("guide.adoc").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();

      // The reader reports direct text only, so the article node
      // itself reads empty; assert on the paragraph/text nodes
      // (inline-code and emphasis spans are separate tree nodes,
      // not missing text — the run's own screen shows both).
      await expect(
        screen.getByText(/This text is included from/),
      ).toBeVisible();
      await expect(screen.getByText("partials/intro.adoc")).toBeVisible();
      await expect(screen.getByText(/Body paragraph with/)).toBeVisible();
      await expect(screen.getByText("emphasis", { exact: true })).toBeVisible();
      await expect(screen.getByRole("heading", "First section")).toBeVisible();
      await expect(screen.getByRole("heading", "Second section")).toBeVisible();
    },
  );
});
