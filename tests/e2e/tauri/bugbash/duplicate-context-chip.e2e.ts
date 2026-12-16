// Bugbash AT4/AT14 (ai-attachments-and-context explore triage,
// 2026-12-16, phase 1 static): opening notes.md shows its
// active-document chip, and tree "Add to chat" on the same file
// adds a second, identical "notes.md" chip (AT14 saw the same
// duplication for guide.adoc, one entry without its own remove
// control in the tree reading). Verdict: app defect (display).
// The chip row renders the active-file chip (activeFileContext,
// packages/ui/src/composables/create-app-state.ts — label-only,
// read through the tool) AND every explicit context item, with
// no suppression of an item that duplicates the active path;
// the dedupe exists only at send time in getContext ("skip one
// that just duplicates the active file by path",
// create-app-state.ts), so the user sees two undistinguished
// chips for one file. AT7 (guide.adoc "loses" the notes.md chip)
// is the MRK-46 bubbling manifestation — the menu click opens
// guide.adoc, so the active chip follows it — covered by the
// MRK-46 fix, not re-drafted here. Expected failure until the
// chip row shows the active file once.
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
      `tf-at4-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash AT4 duplicate context chip", () => {
  test(
    "Add to chat on the already-active file does not show a second identical chip",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "AT4 app defect: chip row renders the active-file chip and the explicit mention item for the same path side by side",
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").tap();
      await expect(
        screen.getByRole("button", /remove from context/i),
      ).toBeVisible();

      await screen
        .getByRole("textbox", /filtrar|filter/i)
        .fill("notes.md");
      await screen
        .getByRole("navigation")
        .getByRole("button", /more options/i)
        .tap();
      await screen.getByRole("menuitem", /add to chat/i).tap();

      await expect(
        screen.getByRole("button", /remove from context/i),
      ).toHaveCount(1);
    },
  );
});
