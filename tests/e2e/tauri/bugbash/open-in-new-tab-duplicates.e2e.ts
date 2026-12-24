// Bugbash PV-10 (preview-modes-and-find explore triage, 2026-12-16,
// phase 1 static): from tabs guide.adoc + README.md, "Open in New
// Tab" on notes.md dropped the guide.adoc tab and left TWO notes.md
// tabs (tab bar: notes.md, notes.md, README.md). Verdict: app
// defect — same row-menu bubble class as MRK-46, compounded by the
// pinned-open path, so it needs its own repro. The menu popover is
// a DOM descendant of the row and the item is in the same menu list
// as Cut/Trash (packages/ui/src/components/file-tree-item.tsx,
// menuEntries "open-in-new-tab"; ui-sdk MenuItem never stops click
// propagation — stage-C2 F3 probe), so the item click also reaches
// the row's handleClick → preview open of notes.md, which recycles
// the dormant preview slot (create-tab-store.ts loadInActiveTab).
// The app's own contract (apps/desktop/src/app.tsx,
// handleOpenInNewTab: an already-open file is activated + pinned
// "rather than duplicating"; tab-actions.ts openFile pinned branch)
// is violated in the result either way: an unrelated tab is lost
// and the file is duplicated. The exact interleaving of the two
// opens (bubble preview-open vs pinned open) is for phase 2 to
// confirm on the app; this draft asserts the correct end state.
// Expected failure until the bubble (or the compound open) is fixed.
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { fileTabs } from "../support/locators.ts";
import { settled } from "../support/settled.ts";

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
      `tric-pv10-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash PV-10 Open in New Tab", () => {
  test(
    "Open in New Tab adds notes.md once and keeps guide.adoc and README.md",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "PV-10 app defect: the row-menu click bubbles into a preview open that recycles the guide tab, and notes.md ends up duplicated",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");

      // Precondition as in the run: guide.adoc (preview tab, active)
      // and README.md (pinned) both open. Tap guide, pin README via
      // double-click (recycles guide away), then re-open guide as a
      // fresh preview tab beside the pinned README.
      // Each document is on screen before the next one is opened: three
      // opens in a row sometimes ended with no guide in the preview.
      await nav.getByText("guide.adoc").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();
      await nav.getByText("README.md").doubleTap();
      await expect(
        screen.getByRole("heading", "Sample workspace"),
      ).toBeVisible();
      await nav.getByText("guide.adoc").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();
      await expect(fileTabs(screen, "README.md")).toHaveCount(1);
      await expect(fileTabs(screen, "guide.adoc")).toHaveCount(1);

      await screen
        .getByRole("textbox", /filtrar|filter/i)
        .fill("notes");
      await openRowMenu(tauri, "notes.md");
      await expect(
        screen.getByRole("menuitem", /open in new tab/i),
      ).toBeVisible();
      await screen.getByRole("menuitem", /open in new tab/i).tap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();

      const readTabNames = async () =>
        JSON.parse(
          String(
            await tauri.evalJs(
              `JSON.stringify(Array.from(document.querySelectorAll('.tab-bar-item-name'), (n) => (n.textContent || '').trim()))`,
            ),
          ),
        ) as string[];
      const tabNames = await settled(readTabNames);
      // Correct behaviour: a third tab for notes.md, each file once.
      expect([...tabNames].sort()).toEqual([
        "README.md",
        "guide.adoc",
        "notes.md",
      ]);
    },
  );
});
