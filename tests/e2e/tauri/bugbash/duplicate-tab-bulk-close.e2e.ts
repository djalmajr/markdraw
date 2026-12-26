// Bugbash Close-3, Close-4 and Close-5 (MRK-68): one file could have two tabs with
// one id. Then "Close Others" kept the two, "Close to the Right" closed the one it
// was asked on, and "Move to Other Pane" took the two.
//
// The twins cannot exist any more, so the cases are what must be true now: a file
// opened twice in one event has one tab, and each command acts on exactly the tabs
// it names.
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { Screen, TestAPI, TestFixtures, WorkerFixtures } from "e2e";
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

/** Opens a file twice in one event: the middle button fixes its tab, and the
 *  click opens it again before the first open is published. The menu of a row did
 *  the same while its click also reached the row (MRK-46). */
async function openTwiceAtOnce(
  tauri: TauriFixtures["tauri"],
  path: string,
): Promise<void> {
  await tauri.evalJs(
    `(() => { const row = document.querySelector('.tree-item[data-path=${JSON.stringify(path)}]'); if (!row) throw new Error('tree row not found: ' + ${JSON.stringify(path)}); row.dispatchEvent(new MouseEvent('mousedown', { button: 1, bubbles: true, cancelable: true })); row.click(); return 'opened'; })()`,
  );
}

/** README.md, guide.adoc and notes.md, in this order. guide.adoc was opened twice
 *  in one event, with a temporary tab whose place the second open could take. */
async function openThreeFiles(
  screen: Screen,
  tauri: TauriFixtures["tauri"],
): Promise<void> {
  const nav = screen.getByRole("navigation");
  await nav.getByText("README.md").doubleTap();
  await expect(screen.getByRole("heading", "Sample workspace")).toBeVisible();
  await nav.getByText("notes.md").tap();
  await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();
  await fileTabs(screen, "README.md").tap();
  await expect(screen.getByRole("heading", "Sample workspace")).toBeVisible();
  await openTwiceAtOnce(tauri, "guide.adoc");
  await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();
  const tabs = await settled(() => readTabs(tauri));
  expect(tabs.map((tab) => tab.name)).toEqual(["README.md", "guide.adoc", "notes.md"]);
  expect(new Set(tabs.map((tab) => tab.id)).size).toBe(3);
}

/** The names in the tab bar of each pane, once they stop changing. */
const namesOf = async (tauri: TauriFixtures["tauri"], paneIndex?: number) =>
  (await settled(() => readTabs(tauri, paneIndex))).map((tab) => tab.name);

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

describe("bugbash Close-3/4/5 bulk commands on the tab of a file opened twice", () => {
  test(
    "Close Others keeps the one tab of the file",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await openThreeFiles(screen, tauri);
      await openTabContextMenu(tauri, "guide.adoc");
      await screen.getByRole("menuitem", { name: /close others/i }).tap();
      expect(await namesOf(tauri)).toEqual(["guide.adoc"]);
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();
    },
  );

  test(
    "Close to the Right keeps the tab it is asked on, and the ones before it",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await openThreeFiles(screen, tauri);
      await openTabContextMenu(tauri, "guide.adoc");
      await screen.getByRole("menuitem", { name: /close to the right/i }).tap();
      expect(await namesOf(tauri)).toEqual(["README.md", "guide.adoc"]);
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();
      await expect(screen.getByRole("button", "New Tab")).toBeVisible();
    },
  );

  test(
    "Move to Other Pane moves the one tab, and the source pane keeps the others",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await openThreeFiles(screen, tauri);
      await screen.getByRole("button", /split editor/i).tap();
      await openTabContextMenu(tauri, "guide.adoc", 0);
      await screen.getByRole("menuitem", { name: /move to other pane/i }).tap();
      await expect.poll(async () => (await readTabs(tauri, 1)).map((tab) => tab.name)).toEqual(["guide.adoc"]);
      expect(await namesOf(tauri, 0)).toEqual(["README.md", "notes.md"]);
    },
  );
});
