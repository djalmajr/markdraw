// Bugbash OR-7/OR-8 (outline-and-references-panel explore triage,
// 2026-12-16, phase 1 static): the "Font family (Sans-serif)"
// button and the "Tree options" button both gain [expanded] on tap
// but no menu items ever appear in the semantic tree (node count
// unchanged, confirmed twice; Escape clears the flag). The same
// empty-dropdown shape was seen on the banner Menu in the go-to
// run, while other runs did read menu items. Verdict: engine
// artifact, app side opens correctly — the trigger's expanded state
// proves the app opened the menu (font family:
// packages/ui/src/components/content-toolbar.tsx:159 area renders
// its DropdownMenuRadioGroup items; Tree options: packages/ui/src/
// components/file-tree.tsx:916 area). The reader-side mechanism:
// ui-sdk menu content mounts with data-starting-style, which the
// app's content classes map to opacity 0 (packages/ui/src/
// components/ui/dropdown-menu.tsx:75), and the attribute is only
// removed inside a requestAnimationFrame callback in the presence
// lifecycle (packages/ui/node_modules/@ui-sdk/core/dist/foundation/
// motion/presence.js, animateIn); the reader excludes computed
// opacity-0 subtrees (tools/e2e-engine-tauri/src/reader.ts:55), so
// content observed before that frame fires reads as absent. Needed
// engine change, for the engine batch: the reader/perform wait
// must not treat a just-opened popover's starting-style window as
// permanently hidden (settle/wait for presence, or keep
// starting-style subtrees readable). These drafts are fail-marked
// until the engine settles presence (a pass after that fix signals
// the marks can be dropped); if phase 2 instead finds the items
// missing from the DOM itself, the verdict flips to an app defect.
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
      `trih-dd-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash OR-7/OR-8 dropdown menus expose their items", () => {
  test(
    "Font family button opens a menu with the font options",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "OR-7 engine artifact: menu content mounts at opacity 0 (data-starting-style, removed on the next animation frame) and the reader excludes opacity-0 subtrees, so the opened menu reads as empty",
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("guide.adoc").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();

      await screen.getByRole("button", { name: /Font family/ }).tap();
      await expect(screen.getByRole("menuitemradio", { name: "Serif" })).toBeVisible();
    },
  );

  test(
    "Tree options button opens a menu with its items",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "OR-8 engine artifact: same starting-style opacity-0 window hides the just-opened Tree options menu from the reader",
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("button", { name: /tree options/i }).tap();
      await expect(screen.getByRole("menuitem", { name: /Show Hidden/ })).toBeVisible();
    },
  );
});
