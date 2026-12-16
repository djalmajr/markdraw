// Bugbash HI4 (ai-history-threads explore triage, 2026-12-16,
// phase 1 static): pinning a chat tab reportedly left no trace
// — unchanged tab strip order, no marker in the semantic tree,
// no pin entry in Chat history. Verdict: undecidable
// statically. The code intends two traces: a pin glyph and
// pinned-first ordering (rightPanelTabs sorts pinned tabs
// first, packages/ui/src/composables/create-app-state.ts;
// the strip renders IconPin + rp-tab-pinned,
// packages/ui/src/components/right-panel-tabs.tsx). The glyph
// is an unnamed svg, so its absence from the tree reading is
// expected; the missing history-menu pin entry is by design
// (chat-history-menu.tsx offers Duplicate/Archive/Delete).
// But pinned-first ordering contradicts the reported
// unchanged order, and static reading cannot explain that
// (the context menu did flip to "Unpin", so pinned state was
// set). This plain probe records the strip order by tab id
// before/after pinning the second tab: phase 2 passing closes
// it as not-a-defect (reader missed the glyph); failing
// proves the sort does not reach the rendered strip.
// Update (HI4/Q18 implementation): the unit vtest "pinning the
// second chat tab renders it first in the strip"
// (create-app-state.vtest.tsx) settles the ordering question —
// the pinned-first sort reaches the rendered strip — and the pin
// glyph now carries an accessible name ("Pinned"), so the e2e
// tree sees it. The probe stays as the real-app confirmation.
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts and adjusts locators, notably
// creating the second chat through the strip's + button).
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
      `tf-hi4-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

const TAB_IDS =
  `(() => Array.prototype.map.call(document.querySelectorAll('.rp-strip-tabs .rp-tab'), (el) => el.getAttribute('data-rp-tab') || '').join(','))()`;

describe("bugbash HI4 pin ordering probe", () => {
  test(
    "pinning the second chat tab moves it first in the strip",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await tauri.evalJs(
        `(() => { const b = document.querySelector('.rp-strip-actions .rp-icon-btn[aria-label="New chat"]'); if (!(b instanceof HTMLElement)) throw new Error('new-chat button not found'); b.click(); return 'created'; })()`,
      );
      await expect(screen.getByRole("tab", /new chat/i)).toHaveCount(2);

      const before = String(await tauri.evalJs(TAB_IDS)).split(",").filter(Boolean);
      expect(before).toHaveLength(2);
      const secondId = before[1]!;

      await screen.getByRole("tab", /new chat/i).nth(1).secondaryTap();
      await screen.getByRole("menuitem", /^Pin$/i).tap();

      await expect
        .poll(async () => String(await tauri.evalJs(TAB_IDS)), {
          timeout: 10_000,
        })
        .toMatch(new RegExp(`^${secondId.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&")},`));
    },
  );
});
