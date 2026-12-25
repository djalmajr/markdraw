// Bugbash F8 (stage C2 triage), MRK-217: New File submitted with an existing
// name ("README.md") closed the inline field silently — no message, no status
// text. The refusal of the disk now keeps the field open with the typed name and
// the reason under it. Folders, renames and invalid names are in
// tests/e2e/tauri/refused-name-stays-in-field.e2e.ts.
import { cpSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { settled } from "../support/settled.ts";
import { openWorkspaceMenu } from "../support/workspace-menu.ts";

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
      `f8-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash F8 duplicate create name", () => {
  test(
    "New File with an existing name is refused visibly, not silently",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
    },
    async ({ screen, tauri, wsRoot }) => {
      const before = readFileSync(join(wsRoot, "README.md"), "utf8");
      await openWorkspaceMenu(screen, tauri);
      await expect(screen.getByRole("menuitem", /new file/i)).toBeVisible();
      await screen.getByRole("menuitem", /new file/i).tap();

      const input = screen.getByPlaceholder("name.md");
      await expect(input).toBeVisible();
      await input.fill("README.md");
      await input.press("Enter");

      // The refusal is visible: the field stays open with the name and the reason.
      await expect(
        screen.getByRole("navigation").getByText("“README.md” already exists here. Type another name."),
      ).toBeVisible();
      expect(
        await settled(() => screen.getByPlaceholder("name.md").count()),
      ).toBe(1);
      await expect(input).toHaveValue("README.md");
      expect(readFileSync(join(wsRoot, "README.md"), "utf8")).toBe(before);
    },
  );
});
