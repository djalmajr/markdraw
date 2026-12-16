// Bugbash AT6/IN7 (ai-attachments-and-context +
// ai-inline-selection-actions explore triage, 2026-12-16,
// phase 1 static): clicking/hovering the "Context usage" button
// opened no popover in the explore runs (the attachments run
// later saw the breakdown through keyboard focus). Verdict:
// engine artifact, app side correct with one caveat. The button
// is a ui-sdk HoverCard trigger (packages/ui/src/components/
// ai-elements/context.tsx): by design only hover and focus open
// it — a tap never does — and its core binds `pointerenter`
// (packages/ui/node_modules/@ui-sdk/core/dist/foundation/popups/
// popup-slots.js, bindTrigger hover branch) or `focusin`. The
// engine's `hover` action (tools/e2e-engine-tauri/src/
// perform.ts) dispatches pointerover/mouseover/pointermove/
// mousemove but never pointerenter/mouseenter, so a synthetic
// hover cannot open any hover card; the unit test that opens
// this card fires pointerEnter + mouseEnter + focusIn together
// (ai-panel.vtest.tsx, "opens the context-usage card …").
// Needed engine change, for the engine batch: `hover` also
// dispatches pointerenter/mouseenter (and the leave pair on the
// next hover elsewhere / after the action). Fail-marked until
// then; focusing the trigger is the working path today.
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
      fail: "AT6 engine artifact: engine hover never dispatches pointerenter/mouseenter, the events the HoverCard trigger binds; a tap by design does not open a hover card",
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("button", /context usage/i).hover();
      await expect(screen.getByText("System prompt")).toBeVisible();
    },
  );
});
