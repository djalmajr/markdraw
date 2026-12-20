// MRK-130 #6: the Outline must describe the active document, including
// after a tab closes. These are correct-behaviour specs; the orchestrator
// runs them on main to reproduce or close the explore hypotheses.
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
      `mrk130-outline-active-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

const outlineEntries = async (
  tauri: TauriFixtures["tauri"],
): Promise<string[]> =>
  JSON.parse(
    String(
      await tauri.evalJs(
        `JSON.stringify(Array.prototype.slice.call(document.querySelectorAll('[data-pane="toc"] .toc-panel-tree a')).map(function (a) { return (a.textContent || '').trim(); }))`,
      ),
    ),
  ) as string[];

const tabNames = async (tauri: TauriFixtures["tauri"]): Promise<string[]> =>
  JSON.parse(
    String(
      await tauri.evalJs(
        `JSON.stringify(Array.prototype.slice.call(document.querySelectorAll('.tab-bar-item-name')).map(function (n) { return (n.textContent || '').trim(); }))`,
      ),
    ),
  ) as string[];

const activeTabName = async (
  tauri: TauriFixtures["tauri"],
): Promise<string> =>
  String(
    await tauri.evalJs(
      `(() => { const tab = document.querySelector('.tab-bar-item-active'); return tab ? tab.getAttribute('aria-label') || '' : ''; })()`,
    ),
  );

async function openOutline(
  screen: TestFixtures["screen"],
  tauri: TauriFixtures["tauri"],
): Promise<void> {
  await tauri.evalJs(
    `(() => { const b = document.querySelector('.rp-strip .rp-icon-btn[aria-label="More options"]'); if (!(b instanceof HTMLElement)) throw new Error('strip overflow button not found'); b.click(); return 'clicked'; })()`,
  );
  await screen.getByRole("menuitem", /outline/i).tap();
  await expect
    .poll(
      async () =>
        (await tauri.evalJs(
          `(() => { const pane = document.querySelector('[data-pane="toc"]'); return pane ? pane.hidden === false : false; })()`,
        )) === true,
      { timeout: 10_000 },
    )
    .toBe(true);
}

async function expectOutline(
  tauri: TauriFixtures["tauri"],
  expected: string[],
): Promise<void> {
  await expect
    .poll(() => outlineEntries(tauri), { timeout: 10_000 })
    .toEqual(expected);
}

async function clickTab(
  tauri: TauriFixtures["tauri"],
  name: string,
): Promise<void> {
  const result = await tauri.evalJs(
    `(() => { const tab = document.querySelector('.tab-bar-item[aria-label=${JSON.stringify(name)}]'); if (!(tab instanceof HTMLElement)) throw new Error('tab ${name} not found'); tab.click(); return 'clicked'; })()`,
  );
  if (result !== "clicked") {
    throw new Error(`clickTab failed for ${name}: ${JSON.stringify(result)}`);
  }
}

async function closeTab(
  tauri: TauriFixtures["tauri"],
  name: string,
): Promise<void> {
  const result = await tauri.evalJs(
    `(() => { const tab = document.querySelector('.tab-bar-item[aria-label=${JSON.stringify(name)}]'); if (!(tab instanceof HTMLElement)) throw new Error('tab ${name} not found'); const button = tab.querySelector('.tab-bar-item-close'); if (!(button instanceof HTMLElement)) throw new Error('close button not found'); button.click(); return 'closed'; })()`,
  );
  if (result !== "closed") {
    throw new Error(`closeTab failed for ${name}: ${JSON.stringify(result)}`);
  }
}

describe("bugbash MRK-130 #6 Outline follows the active tab", () => {
  test(
    "MRK-130 #6: Outline lists guide.adoc headings and no notes.md headings",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").tap();
      await expect(
        screen.getByRole("heading", { name: "Sample notes", exact: true }),
      ).toBeVisible({ timeout: 10_000 });
      await openOutline(screen, tauri);
      await expectOutline(tauri, ["Sample notes", "Section A", "Section B"]);

      // Open a second tab explicitly; a plain tree click may recycle the
      // unpinned notes.md preview tab instead.
      await screen.getByRole("button", { name: "New Tab" }).tap();
      await expect(screen.getByText("Select a file")).toBeVisible();
      await nav.getByText("guide.adoc").tap();
      await expect
        .poll(() => activeTabName(tauri), { timeout: 10_000 })
        .toBe("guide.adoc");
      await expect
        .poll(async () => (await tabNames(tauri)).sort(), { timeout: 10_000 })
        .toEqual(["guide.adoc", "notes.md"]);
      await expectOutline(tauri, [
        // "= Sample guide" is the AsciiDoc DOCUMENT title (level 0):
        // Asciidoctor's TOC lists sections only, so it is not an entry.
        "First section",
        "Second section",
      ]);
    },
  );

  test(
    "MRK-130 #6: closing the notes.md tab leaves Outline on guide.adoc",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").tap();
      await expect(
        screen.getByRole("heading", { name: "Sample notes", exact: true }),
      ).toBeVisible({ timeout: 10_000 });
      await openOutline(screen, tauri);
      await expectOutline(tauri, ["Sample notes", "Section A", "Section B"]);

      await screen.getByRole("button", { name: "New Tab" }).tap();
      await nav.getByText("guide.adoc").tap();
      await expect
        .poll(() => activeTabName(tauri), { timeout: 10_000 })
        .toBe("guide.adoc");
      await clickTab(tauri, "notes.md");
      await expect
        .poll(() => activeTabName(tauri), { timeout: 10_000 })
        .toBe("notes.md");
      await closeTab(tauri, "notes.md");
      await expect
        .poll(() => activeTabName(tauri), { timeout: 10_000 })
        .toBe("guide.adoc");
      await expect
        .poll(async () => await tabNames(tauri), { timeout: 10_000 })
        .toEqual(["guide.adoc"]);
      await expectOutline(tauri, [
        // "= Sample guide" is the AsciiDoc DOCUMENT title (level 0):
        // Asciidoctor's TOC lists sections only, so it is not an entry.
        "First section",
        "Second section",
      ]);
    },
  );
});
