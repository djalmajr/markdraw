// Bugbash OM10 (open-media-and-diagram-files explore triage, 2026-12-16,
// phase 1 static): "Open in New Tab" on an already-open file created
// no second tab and gave no message. Verdict: NOT a defect —
// intended dedupe. The handler is documented VSCode semantics:
// "If the file is already open in this pane, activate + pin in
// place rather than duplicating" (handleOpenInNewTab in
// apps/desktop/src/app.tsx), and the tab store enforces one tab per
// path by promoting the existing preview tab
// (packages/ui/src/composables/create-tab-store.ts, sameFile
// branch). This test pins that model. (The row-menu click also
// bubbles to the row per MRK-46, but the row open dedupes the same
// way, so the pin holds either way.)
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
      `bd-om9-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

// The row "..." button is hover-reveal only (resting opacity 0,
// .tree-item-more in index.css) and the reader excludes resting
// opacity-0 subtrees, so no locator can tap it (synthetic hover
// cannot trigger CSS :hover). Click the row's own button in the DOM
// instead — the same trigger a real user clicks (precedent:
// chat-history-archive-row.e2e.ts).
async function openRowMenu(
  tauri: TauriFixtures["tauri"],
  rowName: string,
): Promise<void> {
  await tauri.evalJs(
    `(() => { const items = Array.prototype.slice.call(document.querySelectorAll('.tree-item')); const row = items.find(function (el) { const n = el.querySelector('.tree-name'); return n && (n.textContent || '').trim() === ${JSON.stringify(rowName)}; }); if (!row) throw new Error('tree row not found: ' + ${JSON.stringify(rowName)}); const b = row.querySelector('button.tree-item-more'); if (!(b instanceof HTMLElement)) throw new Error('row menu button not found'); b.click(); return 'opened'; })()`,
  );
}

describe("bugbash OM10 Open in New Tab dedupe", () => {
  test(
    "Open in New Tab on an open file activates its single tab instead of duplicating",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").tap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();

      await screen
        .getByRole("textbox", /filtrar|filter/i)
        .fill("notes.md");
            await openRowMenu(tauri, "notes.md");
      await expect(
        screen.getByRole("menuitem", /open in new tab/i),
      ).toBeVisible();
      await screen.getByRole("menuitem", /open in new tab/i).tap();

      // One tab button named notes.md — promoted/activated, not
      // duplicated (VSCode semantics, see header).
      await expect(
        screen.getByRole("button", "notes.md"),
      ).toHaveCount(1);
    },
  );
});
