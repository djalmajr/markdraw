// Bugbash GS-1 (exploration of go-to-symbol-and-workspace-symbol,
// 2026-12-16): both symbol pickers listed the last line of the front
// matter, "tags: [e2e, demo]", as a level-2 heading, because the closing
// "---" looks like an underline. `extractMarkdownHeadings`
// (packages/core/src/headings.ts) now reads the text that the preview
// renders, without the front matter (MRK-227).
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
