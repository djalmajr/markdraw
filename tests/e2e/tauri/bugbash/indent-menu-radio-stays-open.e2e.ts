// Bugbash CP-3 + CP-4 (command-palette-run explore triage,
// 2026-12-16, phase 1 static): CP-3 — picking "Spaces: 4" in the
// Indent settings menu updated the value but the list stayed open
// until Escape; CP-4 — the list offers no filter/search field.
// Verdict: NOT a defect (ui-sdk radio-menu design, one cause).
// The indent picker is a DropdownMenuRadioGroup
// (packages/ui/src/components/editor-toolbar.tsx:180 area, items
// :188-191); ui-sdk radio items "choose one value in their group
// and stay open by default" and "Plain items close when selected;
// checkbox and radio items stay open" (packages/ui/node_modules/@ui-sdk/solid/docs/components/menu.md:461,
// :817) — the app sets no closeOnSelect, so staying open is the
// documented default, escapable with Escape (observed). A search
// field in a four-item radio list is likewise not expected: menus
// handle typeahead natively (menu.md:5). This draft pins the
// radio behavior; if the product later wants close-on-pick, that
// is a one-prop change (closeOnSelect) and a verdict change, not
// a bugfix.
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
      `trie-indent-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash CP-3/CP-4 indent radio menu", () => {
  test(
    "picking Spaces: 4 checks it and the radio list stays open until Escape",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("guide.adoc").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();
      await screen.getByRole("tab", "Edit").tap();

      const trigger = screen.getByRole("button", {
        name: /indent settings \(spaces: 2\)/i,
      });
      await trigger.tap();
      const four = screen.getByRole("menuitemradio", { name: /spaces: 4/i });
      await expect(four).toBeVisible();
      await four.tap();

      // The value lands…
      await expect(
        screen.getByRole("button", { name: /indent settings \(spaces: 4\)/i }),
      ).toBeVisible();
      // …and the radio list stays open by ui-sdk design.
      await expect(four).toBeVisible();
      // Checked state, not the raw attribute: the reader's attribute
      // map does not carry aria-checked (its checked state does).
      await expect(four).toBeChecked();

      await four.press("Escape");
      await expect(four).toBeHidden();
    },
  );
});
