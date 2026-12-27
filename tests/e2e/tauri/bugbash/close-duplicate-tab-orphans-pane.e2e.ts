// Bugbash PV-13 (MRK-68): one file could have two tabs with one id. To close one
// of them took the two, and the pane went on with a document that had no tab.
//
// The twins cannot exist any more, so the case is what must be true now: a file
// opened twice in one event has one tab, and to close it brings another tab, with
// its own document, to the screen.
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

describe("bugbash PV-13 close the tab of a file opened twice", () => {
  test(
    "a file opened twice in one event has one tab, and closing it leaves the pane with a live tab",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      const readTabNames = async (): Promise<string[]> =>
        JSON.parse(String(await tauri.evalJs(TAB_NAMES_JS))) as string[];

      // The temporary tab beside a fixed one: its place is what the second open
      // took, with the id that the first one had just given.
      await nav.getByText("README.md").doubleTap();
      await expect(screen.getByRole("heading", "Sample workspace")).toBeVisible();
      await nav.getByText("notes.md").tap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();
      await openTwiceAtOnce(tauri, "guide.adoc");
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();
      expect(await settled(readTabNames)).toEqual(["README.md", "notes.md", "guide.adoc"]);

      await fileTabs(screen, "guide.adoc").getByRole("button", "Close Tab").tap();

      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();
      expect(await settled(readTabNames)).toEqual(["README.md", "notes.md"]);
      expect(
        await tauri.evalJs(
          `(() => document.querySelector('.tab-bar-item-active .tab-bar-item-name')?.textContent.trim() ?? null)()`,
        ),
      ).toBe("notes.md");
    },
  );
});
