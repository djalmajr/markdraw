// MRK-130 #7/#9 and #12: Edit-only mode must expose the real Outline,
// never an empty panel or a YAML front-matter entry. Correct behaviour is
// asserted from the fixture headings; no fail marker is added here.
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
      `mrk130-outline-edit-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

const editorText = async (
  tauri: TauriFixtures["tauri"],
): Promise<string> =>
  String(
    await tauri.evalJs(
      `(() => { const cm = document.querySelector('.cm-content'); return cm ? cm.textContent : ''; })()`,
    ),
  );

const editOnly = async (
  tauri: TauriFixtures["tauri"],
): Promise<string> =>
  String(
    await tauri.evalJs(
      `(() => { const editors = document.querySelectorAll('.editor-panel'); const previews = document.querySelectorAll('.preview-panel'); return editors.length === 1 && previews.length === 0 ? 'edit-only' : 'other'; })()`,
    ),
  );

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
  screen: TestFixtures["screen"],
  tauri: TauriFixtures["tauri"],
  expected: string[],
): Promise<void> {
  await expect
    .poll(() => outlineEntries(tauri), { timeout: 10_000 })
    .toEqual(expected);
  const entries = await outlineEntries(tauri);
  expect(
    entries.some((entry) => entry.includes("title:") || entry.includes("tags:")),
  ).toBe(false);
  await expect(
    screen.getByText("No headings found in this document."),
  ).toHaveCount(0, { timeout: 10_000 });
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

describe("bugbash MRK-130 #7/#9 and #12 Edit-only Outline", () => {
  test(
    "MRK-130 #7/#9 and #12: Edit-only Outline lists real headings and never front matter",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").tap();
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled({
        timeout: 10_000,
      });
      await screen.getByRole("tab", "Edit").tap();
      await expect(screen.getByRole("tab", "Edit")).toBeSelected({
        timeout: 10_000,
      });
      await expect
        .poll(() => editOnly(tauri), { timeout: 10_000 })
        .toBe("edit-only");
      await expect
        .poll(() => editorText(tauri), { timeout: 10_000 })
        .toContain("title: Sample notes");

      await screen.getByRole("button", { name: "New Tab" }).tap();
      await nav.getByText("guide.adoc").tap();
      await expect
        .poll(() => activeTabName(tauri), { timeout: 10_000 })
        .toBe("guide.adoc");
      await expect(
        screen.getByRole("tab", "Edit"),
      ).toBeEnabled({ timeout: 10_000 });
      await screen.getByRole("tab", "Edit").tap();
      await expect(screen.getByRole("tab", "Edit")).toBeSelected({
        timeout: 10_000,
      });
      await expect
        .poll(() => editOnly(tauri), { timeout: 10_000 })
        .toBe("edit-only");
      await expect
        .poll(() => editorText(tauri), { timeout: 10_000 })
        .toContain("= Sample guide");
      await expect
        .poll(async () => (await tabNames(tauri)).sort(), {
          timeout: 10_000,
        })
        .toEqual(["guide.adoc", "notes.md"]);

      await openOutline(screen, tauri);
      await expectOutline(screen, tauri, [
        // "= Sample guide" is the AsciiDoc DOCUMENT title (level 0):
        // Asciidoctor's TOC lists sections only, so it is not an entry.
        "First section",
        "Second section",
      ]);

      await clickTab(tauri, "notes.md");
      await expect
        .poll(() => activeTabName(tauri), { timeout: 10_000 })
        .toBe("notes.md");
      await expect(screen.getByRole("tab", "Edit")).toBeSelected({
        timeout: 10_000,
      });
      await expect
        .poll(() => editOnly(tauri), { timeout: 10_000 })
        .toBe("edit-only");
      await expect
        .poll(() => editorText(tauri), { timeout: 10_000 })
        .toContain("title: Sample notes");
      await expectOutline(screen, tauri, [
        "Sample notes",
        "Section A",
        "Section B",
      ]);
    },
  );
});
