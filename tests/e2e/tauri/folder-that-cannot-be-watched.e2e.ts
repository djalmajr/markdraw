// MRK-353 — a folder with a part that the system does not let the app watch: the
// person is told once, and the rest of the folder still shows what other programs do.
// The orders of the lists and the folders that left are in the tests of lib.rs; the
// rule of "once" is in apps/desktop/src/lib/watch-refused.test.ts.
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";

type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TestFixtures & TauriFixtures, WorkerFixtures>;
const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "folder-that-cannot-be-watched");

const test = base.extend<{ roots: { partly: string; whole: string } }>({
  roots: async ({ app }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const partly = mkdtempSync(join(TMP_BASE, "partly-"));
    const whole = mkdtempSync(join(TMP_BASE, "whole-"));
    const closed = join(partly, "closed");
    try {
      mkdirSync(closed);
      writeFileSync(join(partly, "first.md"), "# First\n");
      writeFileSync(join(whole, "second.md"), "# Second\n");
      chmodSync(closed, 0o000);
      await app.clearState();
      await use({ partly, whole });
    } finally {
      chmodSync(closed, 0o755);
      rmSync(partly, { recursive: true, force: true });
      rmSync(whole, { recursive: true, force: true });
    }
  },
});

const open = (tauri: Tauri, root: string) =>
  tauri.evalJs(
    `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
  );

/** Keeps the text of every notice that comes up, also of the ones that left. */
const KEEP = `(() => {
  window.__notices = [];
  new MutationObserver((changes) => {
    for (const node of changes.flatMap((change) => [...change.addedNodes])) {
      if (!(node instanceof Element)) continue;
      const notices = node.matches('[data-slot="toast"]') ? [node] : [...node.querySelectorAll('[data-slot="toast"]')];
      for (const notice of notices) window.__notices.push(notice.textContent);
    }
  }).observe(document.body, { childList: true, subtree: true });
  return "kept";
})()`;
const told = async (tauri: Tauri) =>
  (JSON.parse(String(await tauri.evalJs(`JSON.stringify(window.__notices)`))) as string[]).filter((text) => text.includes("Changes that other programs make"));

describe("open-folder-first-run: a folder that the system does not let the app watch whole (MRK-353)", () => {
  test(
    "open-folder-first-run: the person is told once, and the rest of the folder goes on showing what other programs do",
    { platforms: ["tauri"] },
    async ({ roots, screen, tauri }) => {
      const nav = screen.getByRole("navigation");
      expect(await tauri.evalJs(KEEP)).toBe("kept");
      await open(tauri, roots.partly);
      await expect(nav.getByText("first.md")).toBeVisible();
      await expect.poll(() => told(tauri), { timeout: 10_000 }).toHaveLength(1);
      expect((await told(tauri))[0]).toContain(
        `Changes that other programs make in “${basename(roots.partly)}” may not show by themselves. Use Refresh Workspace.`,
      );

      writeFileSync(join(roots.partly, "from-outside.md"), "# Outside\n");
      await expect(nav.getByText("from-outside.md")).toBeVisible();

      // Another folder sends the whole list again. Its own change on the screen
      // shows that the list was applied: no second notice came with it.
      await open(tauri, roots.whole);
      await expect(nav.getByText("second.md")).toBeVisible();
      writeFileSync(join(roots.whole, "from-outside-too.md"), "# Outside too\n");
      await expect(nav.getByText("from-outside-too.md")).toBeVisible();
      expect(await told(tauri)).toHaveLength(1);
    },
  );
});
