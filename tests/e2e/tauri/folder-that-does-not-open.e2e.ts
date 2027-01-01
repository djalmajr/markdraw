// MRK-397 — a folder the person chose that the disk will not let it read: one
// notice names it and says why in plain words, and the screen stays as it was.
// The mapping of the system's code to the reason is proven in
// apps/desktop/src/lib/folder.test.ts (MRK-397 block); this is the person's
// path: a real folder with no permission, on Linux and macOS. The test gives
// the permission back at the end.
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";

type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TestFixtures & TauriFixtures, WorkerFixtures>;
const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "folder-that-does-not-open");

const test = base.extend<{ roots: { open: string; locked: string } }>({
  roots: async ({ app }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const open = mkdtempSync(join(TMP_BASE, "open-"));
    const locked = mkdtempSync(join(TMP_BASE, "locked-"));
    try {
      writeFileSync(join(open, "ok.md"), "# Ok\n");
      writeFileSync(join(locked, "inside.md"), "# Inside\n");
      // The no-permission case is a POSIX one: on Windows the folder stays
      // readable and the test would say nothing. The permission comes back in
      // the `finally`, before the folders go away.
      if (process.platform !== "win32") chmodSync(locked, 0o000);
      await app.clearState();
      await use({ open, locked });
    } finally {
      for (const root of [open, locked]) chmodSync(root, 0o755);
      rmSync(open, { recursive: true, force: true });
      rmSync(locked, { recursive: true, force: true });
    }
  },
});

const open = (tauri: Tauri, root: string) =>
  tauri.evalJs(
    `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'tried'`,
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
  (JSON.parse(String(await tauri.evalJs(`JSON.stringify(window.__notices)`))) as string[])
    .filter((text) => /could not (open|read) the folder/.test(text));

describe("open-folder-first-run: a folder the person chose that does not open (MRK-397)", () => {
  test(
    "open-folder-first-run: the unreadable folder gets one notice with its name and the reason, and the screen stays",
    // On Windows the folder stays readable: the fixture takes no permission there.
    { platforms: ["tauri"], skip: process.platform === "win32" ? "a folder with no permission needs Linux or macOS" : false },
    async ({ roots, screen, tauri }) => {
      const nav = screen.getByRole("navigation");
      expect(await tauri.evalJs(KEEP)).toBe("kept");

      // The screen first has something to keep.
      await open(tauri, roots.open);
      await expect(nav.getByText("ok.md")).toBeVisible();

      const lockedName = roots.locked.split("/").pop()!;
      await open(tauri, roots.locked);

      // One notice: the folder's name, and the reason in plain words.
      await expect.poll(() => told(tauri), { timeout: 10_000 }).toHaveLength(1);
      expect(await told(tauri)).toEqual([
        expect.stringContaining(`could not open the folder “${lockedName}”`),
      ]);
      expect((await told(tauri))[0]).toContain("You do not have permission to read the folder.");

      // The screen stayed as it was: the folder that was open, its file, and
      // no tree of the one that did not open.
      await expect(nav.getByText("ok.md")).toBeVisible();
      expect(await nav.getByText("inside.md").count()).toBe(0);

      // The open folder stops answering, and the person asks to read it again.
      chmodSync(roots.open, 0o000);
      await nav.press("Control+Shift+p");
      const palette = screen.getByPlaceholder("Type a command…");
      await palette.fill("Refresh Workspace");
      await screen.getByRole("option", { name: /Refresh Workspace/ }).tap();
      await expect.poll(() => told(tauri), { timeout: 10_000 }).toHaveLength(2);
      expect((await told(tauri))[1]).toContain(`could not read the folder “${roots.open.split("/").pop()!}” again`);
      expect((await told(tauri))[1]).toContain("You do not have permission to read the folder.");
      await expect(nav.getByText("ok.md")).toBeVisible();
    },
  );
});
