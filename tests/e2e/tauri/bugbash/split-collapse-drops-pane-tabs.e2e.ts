// Bugbash Close-11 + Split-3 (close-and-reopen-tab and
// split-panes explore triages, 2026-12-16, phase 1 static):
// collapsing the split discarded every tab that lived in pane 2
// instead of merging them into the single strip (Split-3: only
// pane 1's notes.md survived; Close-11's variant, where pane 1's
// tab had been moved into pane 2 first, lost everything and
// emptied the editor). Verdict: app defect (one cause). The
// pane manager's contract says the CALLER of collapseRightPane
// is responsible for closing the right pane's tabs first or
// forwarding them to the closed-tabs stack
// (packages/ui/src/composables/create-pane-manager.ts:40), and
// the implementation discards the store and its session (:116).
// Neither caller does either: the toolbar toggle
// (packages/ui/src/components/app-shell.tsx:888) and the
// view.splitEditor shortcut (apps/desktop/src/app.tsx:3490) call
// it bare — so pane 2's tabs vanish unrecoverably (not even the
// reopen stack gets them). Expected failure until collapse
// merges the discarded pane's tabs into the survivor (the
// behavior Split-3's run once observed) or forwards them to the
// closed-tabs stack; this draft asserts the merge. Phase 2
// decides merge-vs-reopenable if the product prefers the stack.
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
      `trie-collapse-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash Close-11/Split-3 split collapse", () => {
  test(
    "collapsing the split merges pane 2 tabs into the single strip",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "Close-11/Split-3 app defect: both collapse callers (app-shell.tsx:888, app.tsx:3490) invoke collapseRightPane bare, discarding pane 2's store and session (create-pane-manager.ts:116) without merging or forwarding its tabs",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").tap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();

      await screen.getByRole("button", /split editor/i).tap();
      // The new empty pane is active, so the tree click lands there.
      await nav.getByText("guide.adoc").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();

      await screen.getByRole("button", /split editor/i).tap();

      const names = JSON.parse(
        String(
          await tauri.evalJs(
            `JSON.stringify(Array.prototype.slice.call(document.querySelectorAll('.tab-bar-item-name')).map(function (n) { return (n.textContent || '').trim(); }))`,
          ),
        ),
      ) as string[];
      // Correct behaviour: both files survive the collapse.
      expect(names).toContain("notes.md");
      expect(names.some((n) => n.startsWith("guide.adoc"))).toBe(true);
    },
  );
});
