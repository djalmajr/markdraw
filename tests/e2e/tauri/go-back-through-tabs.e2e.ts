// MRK-202: "Go back" returns to the document that was on the screen just before, also
// when the change was a click on a tab.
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
      `go-back-tabs-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

// The name is in the tree too: the tab is the one with its own Close Tab button.
const tabButton = (screen: TestFixtures["screen"], name: string) =>
  screen
    .getByRole("button", name)
    .filter({ has: screen.getByRole("button", "Close Tab") });

describe("Go back through changes of tab", () => {
  test(
    "after a click on a tab, Go back and Go forward walk between the two documents",
    { platforms: ["tauri"] },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      // A double click keeps each one in its own tab.
      await nav.getByText("guide.adoc").doubleTap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();
      await nav.getByText("notes.md").doubleTap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();
      await nav.getByText("README.md").doubleTap();
      await expect(screen.getByRole("heading", "Sample workspace")).toBeVisible();

      await tabButton(screen, "guide.adoc").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();

      await screen.getByRole("button", /go back/i).tap();
      await expect(screen.getByRole("heading", "Sample workspace")).toBeVisible();
      await screen.getByRole("button", /go back/i).tap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();
      await screen.getByRole("button", /go forward/i).tap();
      await screen.getByRole("button", /go forward/i).tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();
      await expect(screen.getByRole("button", /go forward/i)).toBeDisabled();
    },
  );
});
