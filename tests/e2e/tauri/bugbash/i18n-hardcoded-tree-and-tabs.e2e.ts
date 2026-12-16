// Bugbash OS1/OS5/OS10 (open-settings-and-switch-theme explore
// triage, 2026-12-16, phase 1 static): sidebar and tab-strip
// labels stayed English in the Portuguese UI. Verdict: app
// defect (hardcoded strings, translations exist or are missing
// keys). "Tree options" button aria-label/title are literal
// strings (packages/ui/src/components/file-tree.tsx) with no
// i18n key at all; the tree-options menu items "Show Hidden /
// Show All Folders / Show All Files" are literal spans in the
// same file while the neighbouring gitignore item uses
// m.file_tree_respect_gitignore() — and tree_show_hidden /
// tree_show_all_dirs / tree_show_all_files already have pt-BR
// values in packages/i18n/messages/pt-BR.json; the tab strip's
// new-tab button is title="New Tab" / aria-label="New Tab"
// (packages/ui/src/components/tab-bar.tsx) although tab_new_tab
// exists ("Nova aba" in pt-BR). Each case pins only that the
// English string is gone after switching to Portuguese (Brazil)
// (the exact replacement wording is the fixer's, via the
// existing keys where they exist). The workspace-root button's
// stale-locale variant is drafted separately
// (workspace-button-locale-stale.e2e.ts).
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts and adjusts locators, notably
// the language switch through the palette).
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
      `tf-os1-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

type Screen = {
  getByText: (t: string) => { press: (k: string) => Promise<void> };
  getByPlaceholder: (t: string) => { fill: (v: string) => Promise<void> };
  getByRole: (role: string, name?: unknown) => {
    tap: () => Promise<void>;
    fill: (v: string) => Promise<void>;
    getByText: (t: string) => { press: (k: string) => Promise<void> };
  };
};
type Tauri = { evalJs: (s: string) => Promise<unknown> };

async function switchToPortuguese(screen: Screen): Promise<void> {
  await screen.getByRole("navigation").getByText("notes.md").press("Control+Shift+p");
  await screen.getByPlaceholder("Type a command…").fill("Language");
  await screen.getByRole("option", /Language: Portuguese \(Brazil\)/).tap();
}

const BUTTON_LABELS =
  `(() => Array.prototype.map.call(document.querySelectorAll('button'), (b) => b.getAttribute('aria-label') || '').join('|'))()`;

describe("bugbash OS1/OS5/OS10 hardcoded tree and tab labels", () => {
  test(
    "the Tree options button is not labelled 'Tree options' in Portuguese",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "OS1 app defect: file-tree.tsx hardcodes aria-label/title 'Tree options' with no i18n key",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await switchToPortuguese(screen as never);
      const labels = String(await tauri.evalJs(BUTTON_LABELS));
      expect(labels.split("|")).not.toContain("Tree options");
    },
  );

  test(
    "tree-options menu items are not the English literals in Portuguese",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "OS5 app defect: 'Show Hidden'/'Show All Folders'/'Show All Files' are hardcoded spans next to a localized sibling, although pt-BR keys exist",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await switchToPortuguese(screen as never);
      await tauri.evalJs(
        `(() => { const b = document.querySelector('button[aria-label="Tree options"], button[title="Tree options"]'); if (!(b instanceof HTMLElement)) throw new Error('tree options button not found'); b.click(); return 'opened'; })()`,
      );
      const items = String(
        await tauri.evalJs(
          `(() => { const labels = ['Show Hidden', 'Show All Folders', 'Show All Files']; const texts = Array.prototype.map.call(document.querySelectorAll('[role="menuitem"], [role="menuitemcheckbox"]'), (el) => (el.textContent || '').trim()); return labels.filter((l) => texts.concat(texts).some((t) => t === l)).join(','); })()`,
        ),
      );
      expect(items).toBe("");
    },
  );

  test(
    "the tab strip new-tab button is not labelled 'New Tab' in Portuguese",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "OS10 app defect: tab-bar.tsx hardcodes 'New Tab' although tab_new_tab exists in pt-BR ('Nova aba')",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("navigation").getByText("notes.md").tap();
      await switchToPortuguese(screen as never);
      const labels = String(await tauri.evalJs(BUTTON_LABELS));
      expect(labels.split("|")).not.toContain("New Tab");
    },
  );
});
