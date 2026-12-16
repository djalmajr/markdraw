// Bugbash AT10 (ai-attachments-and-context explore triage,
// 2026-12-16, phase 1 static): the Outline tab showed "No
// headings found in this document." for README.md, whose first
// line is "# Sample workspace". Verdict: undecidable
// statically. The markdown converter always prepends a #toc
// block when headings exist (buildTocHtml in packages/core/
// src/markdown.ts), Preview moves it into the shared TOC
// container and reports onTocChange(!!toc) (packages/ui/src/
// components/preview.tsx), and the Outline pane shows the
// empty text only while hasToc is false (toc-panel.tsx). What
// static reading cannot settle is which step failed in the
// explore run — conversion timing, the toc container binding
// when the panel was hidden, or the document having been
// opened in Edit-only mode (the run's summary notes Outline
// never listed headings for any document opened there). This
// plain probe opens README.md in Edit & Preview (Preview
// mounted), opens Outline, and reads the TOC pane's text
// directly: phase 2 passing narrows any defect to the
// Edit-only path; failing with a mounted Preview proves the
// extraction itself is broken.
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts and adjusts locators, notably
// the Overflow → Outline opening via a DOM click, as in
// context-percent-stable.e2e.ts).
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
      `tf-at10-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash AT10 Outline headings", () => {
  test(
    "Outline lists the README.md heading when the document is previewed",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("navigation").getByText("README.md").tap();
      // Mode tabs stay disabled while the file converts; poll until enabled.
      await expect(screen.getByRole("tab", "Edit & Preview")).toBeEnabled();
      await screen.getByRole("tab", "Edit & Preview").tap();

      await tauri.evalJs(
        `(() => { const b = document.querySelector('.rp-strip .rp-icon-btn[aria-label="More options"]'); if (!(b instanceof HTMLElement)) throw new Error('strip overflow button not found'); b.click(); return 'clicked'; })()`,
      );
      await screen.getByRole("menuitem", /outline/i).tap();

      await expect
        .poll(
          async () =>
            String(
              await tauri.evalJs(
                `(() => { const p = document.querySelector('[data-pane="toc"]'); return p ? p.textContent : ''; })()`,
              ),
            ),
          { timeout: 10_000 },
        )
        .toContain("Sample workspace");
    },
  );
});
