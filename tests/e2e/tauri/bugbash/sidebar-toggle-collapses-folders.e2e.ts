// Bugbash explore 2026-12-18 (open-file-from-tree), hypothesis 9:
// "Hiding the sidebar and showing it again collapses every expanded
// folder in the tree." Cause read from the code: the sidebar is a
// <Show when={props.showSidebar}> that UNMOUNTS the FileTree
// (packages/ui/src/components/app-shell.tsx:957, driven by
// state.sidebarVisible via apps/desktop/src/app.tsx:3676), while the
// expansion state lives inside the component instance — a Map of
// per-root signals (packages/ui/src/components/file-tree.tsx:191-203,
// "Expanded state lives outside FileTreeItem so it survives entry
// reconciliation. One signal per root"). Unmount discards the map,
// so the remounted tree starts with every folder collapsed. Expected
// failures until the expansion state survives the toggle.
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
      `oft-h9-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash open-file-from-tree sidebar toggle keeps tree state", () => {
  test(
    "open-file-from-tree: hiding and showing the sidebar keeps expanded folders expanded",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "explore 2026-12-18 H9: toggling the sidebar unmounts the FileTree and its per-instance expansion state, collapsing every folder on re-show",
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      const intro = nav.getByText("intro.adoc");

      // Expand "partials" (double-click; row click selects only).
      await nav.getByText("partials").doubleTap();
      await expect(intro).toBeVisible();

      const toggle = screen.getByRole(
        "button",
        /toggle sidebar|alternar barra lateral/i,
      );
      await toggle.tap();
      await expect(intro).toBeHidden();

      await toggle.tap();
      // Expected: the tree comes back as it was — partials still
      // expanded with intro.adoc listed. The defect collapses it.
      await expect(intro).toBeVisible();
    },
  );
});