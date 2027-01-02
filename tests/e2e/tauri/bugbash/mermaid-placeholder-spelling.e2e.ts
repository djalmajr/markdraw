// Bugbash IN2: the Mermaid-to-Excalidraw dialog's placeholder
// read "Write Mermaid diagram defintion here..." ("defintion").
// The string does not live in this repository: `rg defintion`
// over the worktree (excluding node_modules) finds nothing, and
// the dialog is part of the Excalidraw guest app, which lives in
// the sibling djalmajr/frame repo — scripts/prepare-
// excalidraw-guest.mjs in apps/desktop states the guest "lives
// in the sibling `djalmajr/frame` repo, NOT in this one" and is
// copied in as a static asset. The fix is in that script: it
// puts "definition" in the built page, the same way it fixes
// the font address. This pins the observable contract in the
// app: the correctly spelled placeholder through the diagram
// toolbar.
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
      `tf-in2-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash IN2 Mermaid placeholder spelling", () => {
  test(
    "the Mermaid-to-Excalidraw placeholder spells 'definition' correctly",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("diagramas").doubleTap();
      await nav.getByText("arquitetura").doubleTap();
      await nav.getByText("sketch.excalidraw").tap();

      await screen.getByRole("button", /more tools/i).tap();
      await screen.getByRole("button", /mermaid to excalidraw/i).tap();

      await expect(
        screen.getByPlaceholder(/Mermaid diagram definition here/),
      ).toBeVisible();
    },
  );
});
