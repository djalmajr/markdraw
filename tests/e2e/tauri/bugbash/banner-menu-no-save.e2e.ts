// Bugbash F9 (edit-save-document explore triage, 2026-12-16, phase 1
// static): the banner "Menu" has no "Save" entry, though the charter
// promises an explicit save step. Verdict: NOT a defect — charter
// misreading of the autosave model. Files persist by autosave 1s
// after the last edit (apps/desktop/src/lib/file-autosave.ts), and an
// explicit Save still exists as Ctrl+S / command palette
// (apps/desktop/src/app.tsx, "file.save" command), just not in the
// banner or native File menus (apps/desktop/src/lib/menu.ts) — by
// design in both. This test pins the model: no Save menuitem, and the
// typed edit reaches disk anyway.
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
      `esd-f9-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash F9 banner Menu and autosave", () => {
  test(
    "the banner Menu has no Save entry and the edit is on disk anyway",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").tap();
      // Mode tabs stay disabled while the file converts; poll until enabled.
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
      await screen.getByRole("tab", "Edit").tap();
      await screen
        .getByRole("textbox")
        .filter({ hasText: "Sample notes" })
        .pressSequentially("z");

      await screen.getByRole("button", "Menu").tap();
      await expect(screen.getByRole("menuitem", /open folder/i)).toBeVisible();
      await expect(screen.getByRole("menuitem", /^save$/i)).toBeHidden();

      const path = `${wsRoot}/notes.md`;
      let saved = "";
      for (let i = 0; i < 20; i++) {
        saved = (await tauri.invoke("read_file", { path })) as string;
        if (saved.startsWith("z")) break;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      expect(saved.startsWith("z")).toBe(true);
    },
  );
});
