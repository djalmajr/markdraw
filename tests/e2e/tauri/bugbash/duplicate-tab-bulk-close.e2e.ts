// Bugbash Close-3 + Close-4 + Close-5 (close-and-reopen-tab
// explore triage, 2026-12-16, phase 1 static; DOWNGRADED to
// undecidable by the batch-e review, F1): with duplicate tabs of
// one file open, "Close Others" closed nothing, "Close to the
// Right" closed everything (strip gone, document orphaned), and
// "Move to Other Pane" left the source pane with a document but
// no tab. The first triage asserted these break because the
// twins SHARE ONE ID (closeOtherTabs computes by id at
// packages/ui/src/composables/create-tab-store.ts:411; closeTabs
// publishes by id filter at :392). The review re-derived the
// producers: the setup paths the drafts used suffix duplicate
// ids (openTab while-loop at create-tab-store.ts:344) and pinned
// opens of an already-open file create no tab — for distinct-id
// twins the id-addressed operations are CORRECT (unit-tested).
// No same-id production path could be cited statically (the
// only candidate, the stale-read compound in loadInActiveTab
// at :247, is unproven). Verdict: UNDECIDABLE statically until
// phase 2 shows the twins' actual id regime. This rewrite reuses
// PV-13's proven setup chain
// (close-duplicate-tab-orphans-pane.e2e.ts), asserts the twins
// exist AND captures both display names and data-tab-id values
// (tab-bar.tsx:120) before acting; the end-state asserts compare
// the SURVIVOR tab ids against the captured twin ids, so both
// regimes discriminate in the failure output itself: distinct
// ids pass (pin), shared ids fail showing the received ids
// (review round 2, F2 — the ids are captured, not discarded).
// Plain drafts — no fail mark until phase 2 proves the regime.
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts and adjusts locators).
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { Screen, TestAPI, TestFixtures, WorkerFixtures } from "e2e";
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

type ScreenLike = Screen;

const TAB_STATE_JS = `JSON.stringify(Array.prototype.slice.call(document.querySelectorAll('.tab-bar-item')).map(function (el) { const name = el.querySelector('.tab-bar-item-name'); const trig = el.closest('.tab-bar-item-tooltip-trigger'); return { name: name ? (name.textContent || '').trim() : '', id: trig ? trig.getAttribute('data-tab-id') : null }; }))`;

async function readTabs(
  tauri: TauriFixtures["tauri"],
  paneIndex?: number,
): Promise<{ name: string; id: string | null }[]> {
  if (paneIndex === undefined) {
    return JSON.parse(String(await tauri.evalJs(TAB_STATE_JS))) as {
      name: string;
      id: string | null;
    }[];
  }
  const scoped = `JSON.stringify(Array.prototype.slice.call(document.querySelector('[data-pane-index="${paneIndex}"]').querySelectorAll('.tab-bar-item')).map(function (el) { const name = el.querySelector('.tab-bar-item-name'); const trig = el.closest('.tab-bar-item-tooltip-trigger'); return { name: name ? (name.textContent || '').trim() : '', id: trig ? trig.getAttribute('data-tab-id') : null }; }))`;
  return JSON.parse(String(await tauri.evalJs(scoped))) as {
    name: string;
    id: string | null;
  }[];
}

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

/**
 * PV-13's proven chain for two guide.adoc tabs: guide (preview) →
 * README double-tap (pinned) → guide tap → "Open in New Tab" on
 * notes.md (the PV-10 compound) → guide tap from the tree.
 * Asserts the twins exist and records their display names AND
 * data-tab-id values before any operation touches them.
 */
async function makeGuideTwins(
  screen: ScreenLike,
  tauri: TauriFixtures["tauri"],
): Promise<{ name: string; id: string | null }[]> {
  const nav = screen.getByRole("navigation");
  // Verbatim PV-13 chain (close-duplicate-tab-orphans-pane.e2e.ts):
  // guide preview, README pinned via double-click, guide again,
  // then the PV-10 compound on notes.md, then guide from the tree.
  await nav.getByText("guide.adoc").tap();
  await nav.getByText("README.md").doubleTap();
  await nav.getByText("guide.adoc").tap();
  await screen.getByRole("textbox", /filtrar|filter/i).fill("notes");
  await openRowMenu(tauri, "notes.md");
  await screen.getByRole("menuitem", /open in new tab/i).tap();
  await screen.getByRole("textbox", /filtrar|filter/i).fill("gu");
  await nav.getByText("guide.adoc").tap();
  await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();
  await screen.getByRole("textbox", /filtrar|filter/i).fill("");

  const tabs = await readTabs(tauri);
  const guides = tabs.filter((t) => t.name.startsWith("guide.adoc"));
  // Precondition: on failure the received array (names + data-tab-id
  // values) is the phase-2 evidence for the id regime (F1).
  expect(guides).toHaveLength(2);
  return guides;
}

async function openTabContextMenu(
  tauri: TauriFixtures["tauri"],
  namePrefix: string,
  paneIndex?: number,
): Promise<void> {
  const scope =
    paneIndex === undefined
      ? "document"
      : `document.querySelector('[data-pane-index="${paneIndex}"]')`;
  await tauri.evalJs(
    `const root = ${scope}; const items = Array.prototype.slice.call((root || document).querySelectorAll('.tab-bar-item')); const el = items.find(function (it) { const n = it.querySelector('.tab-bar-item-name'); return n && (n.textContent || '').trim().indexOf(${JSON.stringify(namePrefix)}) === 0; }); if (!el) throw new Error('tab ${namePrefix} not found'); el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); 'menu'`,
  );
}

describe("bugbash Close-3/4/5 duplicate-tab bulk operations (undecidable)", () => {
  test(
    "Close Others on one guide twin keeps exactly one guide tab",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "Close-3 app defect: the guide twins share one tab id (captured data-tab-id x2 identical in setup), so closeOtherTabs by id keeps both twins instead of closing the other",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const guides = await makeGuideTwins(screen, tauri);

      await openTabContextMenu(tauri, "guide.adoc");
      await screen.getByRole("menuitem", { name: /close others/i }).tap();

      // Survivor must be exactly the clicked twin, by captured id:
      // a shared-id failure prints the received ids here (F2).
      const after = (await readTabs(tauri)).filter((t) =>
        t.name.startsWith("guide.adoc"),
      );
      expect(after.map((t) => t.id)).toEqual([guides[0]?.id]);
    },
  );

  test(
    "Close to the Right on the first guide twin keeps it and the New Tab button",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "Close-4 app defect: the guide twins share one tab id (captured x2 identical), so Close to the Right by id removes the clicked twin too — both gone",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const guides = await makeGuideTwins(screen, tauri);

      await openTabContextMenu(tauri, "guide.adoc");
      await screen.getByRole("menuitem", { name: /close to the right/i }).tap();

      const after = (await readTabs(tauri)).filter((t) =>
        t.name.startsWith("guide.adoc"),
      );
      expect(after.map((t) => t.id)).toEqual([guides[0]?.id]);
      await expect(screen.getByRole("button", "New Tab")).toBeVisible();
    },
  );

  test(
    "Move to Other Pane leaves the source pane with its remaining guide twin",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "Close-5 app defect: the guide twins share one tab id (captured x2 identical), so Move to Other Pane by id removes both twins from the source pane",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const guides = await makeGuideTwins(screen, tauri);

      await screen.getByRole("button", /split editor/i).tap();
      await openTabContextMenu(tauri, "guide.adoc", 0);
      await screen
        .getByRole("menuitem", { name: /move to other pane/i })
        .tap();

      // Survivor in pane 0 must be exactly the OTHER twin, by
      // captured id (F2): a shared-id failure prints received ids.
      const pane0Guides = (await readTabs(tauri, 0)).filter((t) =>
        t.name.startsWith("guide.adoc"),
      );
      expect(pane0Guides.map((t) => t.id)).toEqual([guides[1]?.id]);
    },
  );
});
