// MRK-136 #5 — switching tabs must not erase the unsaved markers of a
// buffer that is still dirty. The tree marker is .tree-dirty, rendered by
// file-tree-item.tsx; the tab marker is .tab-bar-item-dirty. The file is
// read-only, so the autosave does not make the buffer clean.
import { cpSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { lockFile } from "../support/lock-file.ts";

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
const TOKEN = "MRK136_SWITCH_TOKEN";

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    const root = join(
      PROJECT_ROOT,
      ".tmp",
      "bugbash",
      `mrk136-switch-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

const tabButton = (screen: TestFixtures["screen"], name: string) =>
  screen
    .getByRole("button", name)
    .filter({ has: screen.getByRole("button", "Close Tab") });

const tabDirty = (name: string) =>
  `(() => { const tab = document.querySelector('.tab-bar-item[aria-label=${JSON.stringify(name)}]'); return tab !== null && tab.querySelector('.tab-bar-item-dirty') !== null; })()`;

const treeDirty = (name: string) =>
  `(() => { const row = document.querySelector('.tree-item[data-path=${JSON.stringify(name)}]'); return row !== null && row.querySelector('.tree-dirty') !== null; })()`;


/** Pins a tab by double-clicking the tab item itself. A DIRTY tab shows its
 *  unsaved dot in place of the "Close Tab" button (MRK-136: the edited tab
 *  is marked at once), so tabButton() cannot reach it; the item's own
 *  dblclick handler pins it, as a user's double-click does. */
async function pinTab(tauri: TauriFixtures["tauri"], name: string): Promise<void> {
  await tauri.evalJs(
    `(() => { const el = document.querySelector(${JSON.stringify(`div.tab-bar-item[aria-label="${name}"]`)}); if (!el) throw new Error('no tab item'); el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true })); return 'pinned'; })()`,
  );
}

describe("bugbash MRK-136 #5 dirty markers survive a tab switch", () => {
  test(
    "MRK-136 #5: notes.md keeps its tree and tab unsaved markers after switching tabs",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      const notesPath = join(wsRoot, "notes.md");
      const originalNotes = readFileSync(notesPath, "utf8");
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").tap();
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
      await screen.getByRole("tab", "Edit").tap();
      const editor = screen
        .getByRole("textbox")
        .filter({ hasText: "Sample notes" });
      await expect(editor).toBeVisible();
      const unlock = lockFile(notesPath);
      try {
        await editor.pressSequentially(TOKEN);
        await expect
          .poll(
            () =>
              tauri.evalJs(
                `(() => { const cm = document.querySelector('.cm-content'); return cm ? cm.textContent : ''; })()`,
              ),
            { timeout: 10_000 },
          )
          .toContain(TOKEN);
        await screen.getByRole("tab", "Preview").tap();
        await expect
          .poll(() => tauri.evalJs(tabDirty("notes.md")), { timeout: 10_000 })
          .toBe(true);
        expect(readFileSync(notesPath, "utf8")).toBe(originalNotes);

        // Pin notes.md so opening guide.adoc switches to a different tab while
        // leaving the edited buffer in place.
        await pinTab(tauri, "notes.md");
        await nav.getByText("guide.adoc").tap();
        await expect(
          screen.getByRole("heading", "Sample guide"),
        ).toBeVisible();

        await expect
          .poll(() => tauri.evalJs(tabDirty("notes.md")), { timeout: 10_000 })
          .toBe(true);
        await expect
          .poll(() => tauri.evalJs(treeDirty("notes.md")), { timeout: 10_000 })
          .toBe(true);
        expect(readFileSync(notesPath, "utf8")).toBe(originalNotes);
      } finally {
        unlock();
      }
    },
  );
});
