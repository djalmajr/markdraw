// Bugbash PV-13 (preview-modes-and-find explore triage, 2026-12-16,
// phase 1 static): with two guide.adoc tabs open (the duplicates
// the PV-10 path produces), closing ONE of them removed BOTH guide
// tabs from the bar while the pane, breadcrumb and find bars kept
// showing guide.adoc — no tab corresponded to the document on
// screen. Verdict: app defect. In create-tab-store.ts closeTabs,
// the working `remaining` list splices one tab by id, but the
// published list is then filtered by id
// (`prev.filter((tab) => !closedIds.has(tab.id))`), which removes
// every tab sharing that id; and when the closed id equals the
// active id, nextId resolves to the surviving same-id tab in
// `remaining`, so the early return leaves the pane untouched. The
// run's duplicates shared one id (the tab bar's duplicate-name
// suffixing also collapses on id, tab-bar.tsx displayNames), which
// is why both vanished at once. Phase 2 must confirm the exact
// duplicate-producing steps on the app (this draft chains the
// PV-10 steps, then the tree re-open the run used) and adjust the
// setup if the app reaches the state another way.
// Expected failure until close removes exactly one tab and the
// pane always matches a live tab.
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
      `tric-pv13-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

const TAB_NAMES_JS = `JSON.stringify(Array.prototype.slice.call(document.querySelectorAll('.tab-bar-item-name')).map(function (n) { return (n.textContent || '').trim(); }))`;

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

describe("bugbash PV-13 close one duplicate tab", () => {
  test(
    "closing one of two guide.adoc tabs leaves the other tab owning the pane",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "PV-13 app defect: closeTabs filters the published list by id, removing every same-id duplicate at once while the pane keeps showing the closed file",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      const readTabNames = async (): Promise<string[]> =>
        JSON.parse(String(await tauri.evalJs(TAB_NAMES_JS))) as string[];

      // Reach the run's state: guide.adoc + README.md open, then
      // "Open in New Tab" on notes.md (PV-10), then guide re-opened
      // from the tree — the combination that left two guide tabs.
      await nav.getByText("guide.adoc").tap();
      await nav.getByText("README.md").doubleTap();
      await nav.getByText("guide.adoc").tap();
      await screen
        .getByRole("textbox", /filtrar|filter/i)
        .fill("notes");
            await openRowMenu(tauri, "notes.md");
      await screen.getByRole("menuitem", /open in new tab/i).tap();
      await screen
        .getByRole("textbox", /filtrar|filter/i)
        .fill("gu");
      await nav.getByText("guide.adoc").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();

      const before = await readTabNames();
      expect(before.filter((name) => name.startsWith("guide.adoc"))).toHaveLength(2);

      // Close the second guide.adoc tab (draft locator via DOM:
      // tab close buttons share one accessible name).
      await tauri.evalJs(
        `const items = Array.prototype.slice.call(document.querySelectorAll('.tab-bar-item')); const guides = items.filter(function (el) { const name = el.querySelector('.tab-bar-item-name'); return name && (name.textContent || '').trim().indexOf('guide.adoc') === 0; }); if (guides.length < 2) throw new Error('expected two guide tabs, found ' + guides.length); const btn = guides[1].querySelector('.tab-bar-item-close'); if (!(btn instanceof HTMLElement)) throw new Error('close button not found'); btn.click(); 'closed'`,
      );

      // Correct behaviour: exactly one guide tab remains and it
      // owns the visible pane (heading + breadcrumb agree).
      const after = await readTabNames();
      expect(after.filter((name) => name.startsWith("guide.adoc"))).toHaveLength(1);
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();
    },
  );
});
