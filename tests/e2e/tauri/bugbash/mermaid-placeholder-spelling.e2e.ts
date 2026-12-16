// Bugbash IN2 (ai-inline-selection-actions explore triage,
// 2026-12-16, phase 1 static): the Mermaid-to-Excalidraw
// dialog's placeholder read "Write Mermaid diagram defintion
// here..." ("defintion"). Verdict: app defect, but the string
// does not live in this repository: `rg defintion` over the
// worktree (excluding node_modules) finds nothing, and the
// dialog is part of the Excalidraw guest app, which lives in
// the sibling djalmajr/frame repo — scripts/prepare-
// excalidraw-guest.mjs in apps/desktop states the guest "lives
// in the sibling `djalmajr/frame` repo, NOT in this one" and is
// copied in as a static asset. The fix therefore belongs to
// the frame repo; this draft pins the observable contract in
// the app (correctly spelled placeholder reachable through
// the diagram toolbar) so phase 2 proves the guest update
// landed. Expected failure until the guest bundle spells
// "definition".
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts and adjusts locators, notably
// the guest iframe path: More tools → Generate → Mermaid to
// Excalidraw, and whether the placeholder textbox surfaces in
// the semantic tree through the same-origin frame).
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
      fail: "IN2 app defect (external guest): placeholder reads 'defintion' in the frame guest bundle; fix belongs to djalmajr/frame, not this repo",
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
