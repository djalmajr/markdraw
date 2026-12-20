// Bugbash F7 (edit-save-document explore triage, 2026-12-16, phase 1
// static): opening a file from the tree "silently replaced" another
// open tab; the tab bar never grew past two tabs. Verdict: NOT a
// defect — intended VSCode-parity preview-tab behaviour. A pane holds
// at most one preview (unpinned) tab and a single tree click recycles
// it (packages/ui/src/composables/create-tab-store.ts, "there is
// **at most one preview slot per pane**"); the active tab's buffer is
// snapshotted and autosaved first, so nothing is lost, and a
// double-click (or editing) pins a tab for good (pane-view pin-on-edit).
// This test pins the intended behaviour.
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
      `esd-f7-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

// Scope file-name button assertions to the tab, not the tree row with the
// same accessible name. The tab contains its own Close Tab button.
const tabButton = (screen: TestFixtures["screen"], name: string) =>
  screen
    .getByRole("button", name)
    .filter({ has: screen.getByRole("button", "Close Tab") });

describe("bugbash F7 preview-tab recycling", () => {
  test(
    "a single tree click recycles the preview tab; a double-click pins it and the next click opens a second tab",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");

      await nav.getByText("notes.md").tap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();
      await expect(tabButton(screen, "notes.md")).toBeVisible();

      // Intended: the next single click recycles the preview slot.
      await nav.getByText("README.md").tap();
      await expect(
        screen.getByRole("heading", "Sample workspace"),
      ).toBeVisible();
      await expect(tabButton(screen, "notes.md")).toBeHidden();
      await expect(tabButton(screen, "README.md")).toBeVisible();

      // The engine's doubleTap is two full clicks plus a dblclick
      // (tools/e2e-engine-tauri/src/perform.ts): the first click
      // already recycled the README preview tab into guide.adoc,
      // and the dblclick then pinned that guide tab in its place.
      await nav.getByText("guide.adoc").doubleTap();
      await expect(tabButton(screen, "README.md")).toBeHidden();
      await expect(tabButton(screen, "guide.adoc")).toBeVisible();

      // Pinned tabs are permanent: the next single click opens a
      // fresh preview tab beside the pinned guide tab instead of
      // replacing it, so both tabs stay.
      await nav.getByText("notes.md").tap();
      await expect(tabButton(screen, "guide.adoc")).toBeVisible();
      await expect(tabButton(screen, "notes.md")).toBeVisible();
    },
  );
});
