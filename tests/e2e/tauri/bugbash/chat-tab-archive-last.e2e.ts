// Bugbash HI6 (ai-history-threads explore triage, 2026-12-16,
// phase 1 static): archiving the last chat tab left the AI
// panel completely empty — no tab, no composer, no message.
// Verdict: app defect (missing fallback state). Archive goes
// through archiveChat → aiSessions.archiveSession +
// reconcileActiveTab (packages/ui/src/composables/
// create-app-state.ts), which sets the active right-panel tab
// to "" when no chat or special remains; the chat pane renders
// only while a chat tab is active (toc-panel.tsx), so the
// panel shows neither a composer nor an explanation. The
// boot path deliberately creates a chat so the panel "always
// boots onto a usable chat" (create-app-state.ts) — the
// archive path has no equivalent fallback. Expected failure
// until archiving the last tab lands on a usable state (a
// fresh chat or an explicit empty state with a way forward).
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
      `tf-hi6-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash HI6 archive the last chat tab", () => {
  test(
    "archiving the only chat tab leaves a usable chat surface",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "HI6 app defect: reconcileActiveTab falls back to no tab, and the panel renders neither a composer nor any explanation",
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("tab", /new chat/i).secondaryTap();
      await screen.getByRole("menuitem", /^Archive$/i).tap();
      await expect(
        screen.getByPlaceholder("Ask about this document…"),
      ).toBeVisible();
    },
  );
});
