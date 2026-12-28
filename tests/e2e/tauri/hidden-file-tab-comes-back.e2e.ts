// MRK-366 — the tab of a file that the tree does not show comes back with the app, in
// its place; the one of a file that was deleted meanwhile does not. The orders of the
// answer of the disk are in packages/ui/src/composables/create-pane-store.test.ts.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { settled } from "./support/settled.ts";

const base = baseTest as unknown as TestAPI<TestFixtures & TauriFixtures, WorkerFixtures>;
const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "hidden-file-tab-comes-back");
const FILES = ["first.md", ".plan.md", ".gone.md", "last.md"];

const test = base.extend<{ root: string }>({
  root: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    try {
      for (const name of FILES) writeFileSync(join(root, name), `# Text of ${name.replace(/^\.|\.md$/g, "")}\n`);
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByRole("navigation").getByText("last.md")).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

const tabs = (tauri: TauriFixtures["tauri"]) =>
  tauri.evalJs(`[...document.querySelectorAll('.tab-bar-item')].map((el) => (el.classList.contains('tab-bar-item-active') ? '*' : '') + el.getAttribute('aria-label'))`) as Promise<string[]>;

describe("close-and-reopen-tab: the tab of a file that the tree does not show (MRK-366)", () => {
  test(
    "close-and-reopen-tab: it comes back in its place with its text, and the one of a deleted file does not",
    { platforms: ["tauri"] },
    async ({ root, screen, tauri }) => {
      const nav = screen.getByRole("navigation");
      for (const name of ["first.md", ".gone.md", "last.md", ".plan.md"]) await nav.getByText(name, { exact: true }).doubleTap();
      await expect(screen.getByRole("heading", "Text of plan")).toBeVisible();
      expect(await tabs(tauri)).toEqual(["first.md", ".gone.md", "last.md", "*.plan.md"]);

      await screen.getByRole("button", "Tree options").tap();
      await screen.getByRole("menuitemcheckbox", "Show Hidden").tap();
      await tauri.press("Escape");
      await expect(nav.getByText(".plan.md", { exact: true })).toBeHidden();
      rmSync(join(root, ".gone.md"));
      await settled(() => tauri.evalJs(`localStorage.getItem('markdraw-tab-session-pane-0')`));

      await tauri.evalJs(`window.__mrk366BeforeReload = true; setTimeout(() => location.reload(), 0); 'reloading'`);
      await expect.poll(
        async () => {
          try {
            return await tauri.evalJs(`String(window.__mrk366BeforeReload !== true && typeof window.__DEV__ === 'object')`);
          } catch {
            return "loading";
          }
        },
        { timeout: 20_000 },
      ).toBe("true");
      await expect(screen.getByRole("heading", "Text of plan")).toBeVisible();
      expect(await settled(() => tabs(tauri))).toEqual(["first.md", "last.md", "*.plan.md"]);
      await expect(nav.getByText(".plan.md", { exact: true })).toBeHidden();
    },
  );
});
