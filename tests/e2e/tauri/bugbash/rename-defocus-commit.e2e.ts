// Bugbash F6 (stage C2 triage): with an inline rename open, clicking
// away (preview article, filter textbox, folder row) neither
// committed nor cancelled — the row stayed a disabled button holding
// a focused textbox while tab/breadcrumb/chip kept the old name.
// Verdict: ENGINE ARTIFACT, fixed in stage C2. Root cause, isolated
// by probe runs 4-5: the app commits on the span's `onBlur`
// (packages/ui/src/components/file-tree-item.tsx), but this WebKitGTK
// build fires `focusout` and never `blur` on a programmatic focus
// change, and the engine's tap focused BEFORE `mousedown` and never
// blurred a non-focusable tap target at all. The engine now runs
// the native mousedown focus default after `mousedown` and
// synthesizes the missing `blur` exactly when the webview fired
// none (e2e-tauri src/perform.ts, unit-tested with
// mutations). This test is the on-app proof: clicking the preview
// article (a non-focusable target) must commit the rename.
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";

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
      `f6-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash F6 rename defocus", () => {
  test(
    "clicking the preview article commits the inline rename",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").tap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();

      // The click left the focus in the tree: a name in it takes no key.
      await nav.press("F2");
      await nav.getByText("notes.md").fill("notes-renamed.md");

      // The inline box has no accessible name: find it by its text. Seen here
      // first, so that its absence below means something.
      const editing = nav.getByRole("textbox").filter({ hasText: "notes-renamed.md" });
      await editing.waitFor();

      // Defocus click on the (non-focusable) preview article: the
      // rename must resolve — commit on blur — not stay stuck.
      await screen.getByRole("article").tap();

      // The box goes away only after the file was renamed on disk.
      await expect(editing).toBeHidden();

      const tree = (await tauri.invoke("read_dir", {
        path: wsRoot,
      })) as Array<{ name: string }>;
      const names = tree.map((e) => e.name);
      expect(names).toContain("notes-renamed.md");
      expect(names).not.toContain("notes.md");
    },
  );
});
