// Bugbash AT6/IN7 (ai-attachments-and-context +
// ai-inline-selection-actions explore triage, 2026-12-16,
// phase 1 static): clicking/hovering the "Context usage" button
// opened no popover in the explore runs (the attachments run
// later saw the breakdown through keyboard focus). Verdict:
// engine artifact, app side correct with one caveat. The button
// is a ui-sdk HoverCard trigger (packages/ui/src/components/
// ai-elements/context.tsx): by design only hover and focus open
// it — a click alone never does — and its core binds `pointerenter`
// (packages/ui/node_modules/@ui-sdk/core/dist/foundation/popups/
// popup-slots.js, bindTrigger hover branch) or `focusin`. The
// engine of the time sent no pointerenter, so its hover opened no
// hover card. e2e-tauri 0.4.0 sends pointerenter and mouseenter to
// what the pointer enters, and the leave pair to what it leaves,
// before a tap too: this test is a plain regression.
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
      `tf-at6-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash AT6 Context usage hover card", () => {
  test(
    "hovering Context usage opens the breakdown card",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("button", /context usage/i).hover();
      await expect(screen.getByText("System prompt")).toBeVisible();
    },
  );
});
