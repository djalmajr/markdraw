// Bugbash CP-7 + AI-10 (command-palette-run and
// ai-model-and-mode-selection explore triages, 2026-12-16, phase 1
// static): CP-7 — clicking "Context usage" showed no popover text;
// AI-10 — Tab focus opened the popover but Enter changed nothing
// (only Escape closed it). Verdict: ENGINE ARTIFACT for CP-7, NOT
// a defect for AI-10 — one ui-sdk HoverCard semantics. The trigger
// is a HoverCard (packages/ui/src/components/ai-elements/context.tsx:117,
// trigger button at :122), which by ui-sdk design opens on hover
// or keyboard focus, keeps its normal press behavior, and closes
// on Escape/pointer-leave ("Hover @hollis, or Tab to it and wait…
// Move the pointer away or press Escape to close it";
// packages/ui/node_modules/@ui-sdk/solid/docs/components/hover-card.md:42).
// Enter on the trigger is therefore not a toggle — the card is
// already open from focus. The engine `tap` dispatches no
// hover/pointerenter (fireClick in
// tools/e2e-engine-tauri/src/perform.ts:718), so a click-only
// probe sees nothing; `hover` and Tab are the engine's real
// routes. This draft pins the focus path (AI-10 proved the
// popover text appears there). Phase 2: also try locator hover;
// adjust the tool-count text if the base load differs.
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
      `trie-hovercard-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash CP-7/AI-10 context usage hover card", () => {
  test(
    "Tab focus opens the context-usage hover card with its breakdown rows",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("guide.adoc").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();

      const composer = screen.getByPlaceholder("Ask about this document…");
      await composer.tap();
      // One Tab from the composer lands on the Context usage
      // trigger (the next tabbable in the composer footer), and a
      // hover card opens on keyboard focus by design.
      await composer.press("Tab");

      await expect(screen.getByText(/tool definitions/i)).toBeVisible();
      await expect(screen.getByText(/total \(estimated\)/i)).toBeVisible();
    },
  );
});
