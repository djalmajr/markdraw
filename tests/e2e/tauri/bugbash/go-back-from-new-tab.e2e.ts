// MRK-130 #11: Go back from the empty New Tab must restore notes.md,
// not turn the scratch tab into an unrelated partials/intro.adoc tab.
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
      `mrk130-go-back-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash MRK-130 #11 Go back from New Tab", () => {
  test(
    "MRK-130 #11: Go back restores notes.md without an intro.adoc tab",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      // The Go back history is one app-wide stack (create-app-state.ts
      // navIndex): it needs an entry BEFORE notes.md to be enabled at all.
      // README.md is that entry; the explore's defect would land the New Tab
      // on it (it landed on partials/intro.adoc) instead of on notes.md.
      await nav.getByText("README.md").tap();
      await expect(
        screen.getByRole("heading", { name: "Sample workspace", exact: true }),
      ).toBeVisible({ timeout: 10_000 });
      await nav.getByText("notes.md").tap();
      await expect(
        screen.getByRole("heading", { name: "Sample notes", exact: true }),
      ).toBeVisible({ timeout: 10_000 });

      await screen.getByRole("button", { name: "New Tab" }).tap();
      await expect(screen.getByText("Select a file")).toBeVisible({
        timeout: 10_000,
      });
      const goBack = screen.getByRole("button", { name: "Go back" });
      await expect(goBack).toBeEnabled({ timeout: 10_000 });
      await goBack.tap();

      await expect
        .poll(() => activeTabName(tauri), { timeout: 10_000 })
        .toBe("notes.md");
      await expect(
        screen.getByRole("heading", { name: "Sample notes", exact: true }),
      ).toBeVisible({ timeout: 10_000 });
      await expect
        .poll(
          async () => {
            const names = await tabNames(tauri);
            return names.includes("notes.md") && !names.includes("intro.adoc");
          },
          { timeout: 10_000 },
        )
        .toBe(true);
      expect(await tabNames(tauri)).not.toContain("intro.adoc");
    },
  );

  test(
    "MRK-130 #11: mid-history Go back from New Tab restores the current README.md entry",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("README.md").tap();
      await expect(
        screen.getByRole("heading", { name: "Sample workspace", exact: true }),
      ).toBeVisible({ timeout: 10_000 });
      await nav.getByText("notes.md").tap();
      await expect(
        screen.getByRole("heading", { name: "Sample notes", exact: true }),
      ).toBeVisible({ timeout: 10_000 });
      await nav.getByText("guide.adoc").tap();
      await expect(
        screen.getByRole("heading", { name: "Sample guide", exact: true }),
      ).toBeVisible({ timeout: 10_000 });

      const goBack = screen.getByRole("button", { name: "Go back" });
      await expect(goBack).toBeEnabled({ timeout: 10_000 });
      await goBack.tap();
      await expect
        .poll(() => activeTabName(tauri), { timeout: 10_000 })
        .toBe("notes.md");
      await expect(goBack).toBeEnabled({ timeout: 10_000 });
      await goBack.tap();
      await expect
        .poll(() => activeTabName(tauri), { timeout: 10_000 })
        .toBe("README.md");
      await expect(
        screen.getByRole("heading", { name: "Sample workspace", exact: true }),
      ).toBeVisible({ timeout: 10_000 });

      await screen.getByRole("button", { name: "New Tab" }).tap();
      await expect(screen.getByText("Select a file")).toBeVisible({
        timeout: 10_000,
      });
      await expect(goBack).toBeEnabled({ timeout: 10_000 });
      await goBack.tap();
      await expect
        .poll(() => activeTabName(tauri), { timeout: 10_000 })
        .toBe("README.md");
      await expect(
        screen.getByRole("heading", { name: "Sample workspace", exact: true }),
      ).toBeVisible({ timeout: 10_000 });
    },
  );
});
