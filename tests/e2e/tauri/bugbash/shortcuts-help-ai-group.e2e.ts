// Bugbash ST1 (settings-sections-tour explore triage,
// 2026-12-16, phase 1 static): the Ctrl+/ "Keyboard shortcuts"
// help omitted the AI group that Settings → Keybindings shows.
// Verdict: app defect. ShortcutsHelp maps group titles
// including an AI entry (GROUP_TITLE_KEYS in packages/ui/src/
// components/shortcuts-help.tsx) but GROUP_ORDER is
// ["File", "Tabs", "Navigation", "Help"] — "AI" is missing, so
// the ai.inlineAction / ai.openChat catalog rows (packages/
// core/src/keyboard-shortcuts.ts) never render there, while
// KeybindingsSection groups by the full catalog. Expected
// failure until the help lists every group in the catalog.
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
      `tf-st1-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash ST1 shortcuts help AI group", () => {
  test(
    "the shortcuts help lists the AI group rows",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "ST1 app defect: ShortcutsHelp GROUP_ORDER omits 'AI', so the AI catalog rows never render in the help dialog",
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      await screen.getByText("notes.md").press("Control+/");
      await expect(
        screen.getByText("Inline AI on selection"),
      ).toBeVisible();
    },
  );
});
