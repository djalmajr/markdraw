// Bugbash Close-3 + Close-4 + Close-5 (close-and-reopen-tab
// explore triage, 2026-12-16, phase 1 static): bulk/move
// operations on duplicate tabs sharing one id misbehave where
// the single Close Tab case (PV-13, already drafted in
// close-duplicate-tab-orphans-pane.e2e.ts) does not cover them:
// (3) "Close Others" on one of three guide.adoc tabs closed
// nothing; (4) "Close to the Right" on the first of three closed
// ALL tabs and removed the strip while the document stayed; (5)
// "Move to Other Pane" on one of two README.md tabs left the
// source pane showing its document with no tab strip. Verdict:
// app defect (one id-identity cause, three operations).
// closeOtherTabs computes tabs to close by `tab.id !== tabId`
// (packages/ui/src/composables/create-tab-store.ts:411) — with
// every tab sharing the clicked id the list is empty. And
// closeTabs publishes `prev.filter((tab) => !closedIds.has(tab.id))`
// (:392), removing every same-id tab even when the working list
// spliced one — biting Close to the Right (:433, findIndex by id
// lands on the first twin) and moveTab's source closeTab
// (apps/desktop/src/lib/tab-actions.ts:379). Expected failure
// until tabs are addressed by instance/index, not bare id.
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts, confirms the duplicate-tab
// setup loop (the runs accumulated 3-7 twins this way), and
// adjusts the contextmenu dispatch locators).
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
      `trie-dup-bulk-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

type RoleLocator = {
  tap(): Promise<unknown>;
  fill(value: string): Promise<unknown>;
  getByRole(role: string, name?: unknown): RoleLocator;
};
type ScreenLike = {
  getByRole(role: string, name?: unknown): RoleLocator;
};

async function readTabNames(tauri: TauriFixtures["tauri"]): Promise<string[]> {
  return JSON.parse(String(await tauri.evalJs(TAB_NAMES_JS))) as string[];
}

async function openDuplicates(
  screen: ScreenLike,
  name: string,
  times: number,
): Promise<void> {
  const nav = screen.getByRole("navigation");
  for (let i = 0; i < times; i++) {
    await screen.getByRole("textbox", /filtrar|filter/i).fill(name);
    await nav.getByRole("button", /more options/i).tap();
    await screen.getByRole("menuitem", /open in new tab/i).tap();
  }
  await screen.getByRole("textbox", /filtrar|filter/i).fill("");
}

async function openTabContextMenu(
  tauri: TauriFixtures["tauri"],
  itemIndex: number,
  paneIndex?: number,
): Promise<void> {
  const scope =
    paneIndex === undefined
      ? "document"
      : `document.querySelector('[data-pane-index="${paneIndex}"]')`;
  await tauri.evalJs(
    `const root = ${scope}; const items = Array.prototype.slice.call((root || document).querySelectorAll('.tab-bar-item')); const el = items[${itemIndex}]; if (!el) throw new Error('tab item ${itemIndex} not found'); el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); 'menu'`,
  );
}

describe("bugbash Close-3/4/5 duplicate-tab bulk operations", () => {
  test(
    "Close Others on one duplicate tab keeps exactly that tab",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "Close-3 app defect: closeOtherTabs filters by id (create-tab-store.ts:411), so with all tabs sharing the clicked id nothing is computed to close",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await openDuplicates(screen, "guide", 3);
      const before = (await readTabNames(tauri)).filter((n) =>
        n.startsWith("guide.adoc"),
      );
      expect(before.length).toBeGreaterThanOrEqual(2);

      await openTabContextMenu(tauri, 0);
      await screen.getByRole("menuitem", { name: /close others/i }).tap();

      const after = (await readTabNames(tauri)).filter((n) =>
        n.startsWith("guide.adoc"),
      );
      expect(after).toHaveLength(1);
    },
  );

  test(
    "Close to the Right on the first duplicate keeps it and the strip",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "Close-4 app defect: closeTabs publishes by id filter (create-tab-store.ts:392); Close to the Right on same-id twins removes the first tab too and orphans the pane",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await openDuplicates(screen, "guide", 3);
      const before = (await readTabNames(tauri)).filter((n) =>
        n.startsWith("guide.adoc"),
      );
      expect(before.length).toBeGreaterThanOrEqual(2);

      await openTabContextMenu(tauri, 0);
      await screen.getByRole("menuitem", { name: /close to the right/i }).tap();

      const after = (await readTabNames(tauri)).filter((n) =>
        n.startsWith("guide.adoc"),
      );
      expect(after).toHaveLength(1);
      await expect(screen.getByRole("button", "New Tab")).toBeVisible();
    },
  );

  test(
    "Move to Other Pane leaves the source pane with its remaining tab",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "Close-5 app defect: moveTab closes the source tab by id (tab-actions.ts:379 -> create-tab-store.ts:392 publish filter), removing the same-id twin left behind and orphaning the source pane",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await openDuplicates(screen, "readme", 2);
      const before = (await readTabNames(tauri)).filter((n) =>
        n.startsWith("README.md"),
      );
      expect(before.length).toBeGreaterThanOrEqual(2);

      await screen.getByRole("button", /split editor/i).tap();
      await openTabContextMenu(tauri, 0, 0);
      await screen
        .getByRole("menuitem", { name: /move to other pane/i })
        .tap();

      // Correct behaviour: pane 1's strip still holds the other
      // README.md tab (names are document-ordered: pane 0 first).
      const pane0Names = String(
        await tauri.evalJs(
          `JSON.stringify(Array.prototype.slice.call(document.querySelector('[data-pane-index="0"]').querySelectorAll('.tab-bar-item-name')).map(function (n) { return (n.textContent || '').trim(); }))`,
        ),
      );
      expect(pane0Names).toContain("README.md");
    },
  );
});
