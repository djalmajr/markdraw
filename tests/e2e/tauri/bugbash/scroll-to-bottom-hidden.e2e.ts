// Bugbash HI1 (ai-history-threads explore triage, 2026-12-16,
// phase 1 static): a "Scroll to bottom" button was reported
// visible on an empty chat. Verdict: engine artifact (reader
// blindness to opacity), app side correct. The button is the
// ui-sdk ScrollAreaScrollToEnd rendered by MessageScrollerButton
// (packages/ui/src/components/ui/message-scroller.tsx): while
// the view is at the end it carries no `data-visible` and the
// class list forces `not-data-visible:opacity-0
// not-data-visible:pointer-events-none` — visually gone and
// inert (pinned by message-scroller.vtest.tsx: "keeps the
// button inert without data-visible"). The engine reader
// excludes display:none/visibility:hidden/checkVisibility
// failures but not opacity:0 (tools/e2e-engine-tauri/src/
// reader.ts), so the node appears in observations and reads as
// present. This plain probe pins the app-side contract through
// the DOM (no data-visible on an empty chat); the reader side
// belongs to the engine batch (flag opacity-0 nodes, or honor
// the not-data-visible convention) — see Open questions in the
// batch-f report.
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
      `tf-hi1-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash HI1 scroll-to-bottom on an empty chat", () => {
  test(
    "the scroll-to-end button carries no data-visible while the chat is empty",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ tauri, wsRoot }) => {
      void wsRoot;
      const visible = String(
        await tauri.evalJs(
          `(() => { const b = document.querySelector('button[aria-label="Scroll to bottom"]'); return b ? String(b.hasAttribute('data-visible')) : 'missing'; })()`,
        ),
      );
      expect(visible).toBe("false");
    },
  );
});
