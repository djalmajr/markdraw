// Bugbash AI-9 (ai-model-and-mode-selection explore triage,
// 2026-12-16, phase 1 static): the model picker ("Select…")
// reopened with the previous session's search text still in the
// "Search models…" field (reproduced on every dismiss/reopen
// cycle: Escape, outside click, mode switch). Verdict: app defect
// (low, stale state). The query signal lives in ModelPicker itself
// (packages/ui/src/components/model-picker.tsx:92) and no close or
// open path resets it — `pick` and the manage button only close
// (model-picker.tsx, pick/onManage handlers), and the popover
// unmounts its content while the signal survives in the always-
// mounted picker. A freshly opened picker should start with an
// empty search. Expected failure until the query resets on close
// (or on open).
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
      `trie-model-query-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash AI-9 model picker search query", () => {
  test(
    "reopening the model picker starts with an empty search field",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "AI-9 app defect (low): ModelPicker query signal (model-picker.tsx:92) is never reset on close/open, so a stale query filters the reopened picker",
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("guide.adoc").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();

      const trigger = screen.getByRole("button", { name: /select/i });
      await trigger.tap();
      const search = screen.getByPlaceholder("Search models…");
      await expect(search).toBeVisible();
      await search.fill("zz-probe-2");
      await expect(search).toHaveValue("zz-probe-2");

      await search.press("Escape");
      await expect(search).toBeHidden();

      await trigger.tap();
      await expect(screen.getByPlaceholder("Search models…")).toHaveValue("");
    },
  );
});
