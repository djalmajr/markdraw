// Bugbash F9 (stage C2 triage): the file row menu offers "Cut
// Ctrl+X" / "Copy Ctrl+C" but the explorer found no Paste command to
// complete a move. Verdict: NOT a defect — intended design, doubly
// misread. FileTreeItem.menuEntries (packages/ui/src/components/
// file-tree-item.tsx) adds "Paste Ctrl+V" to FOLDER row menus (and
// the workspace menu) only once the move clipboard is armed and the
// paste target is allowed; a file row is not a paste destination, so
// its menu correctly has no Paste. The cut row also gets the
// `cut-pending` class (invisible in the semantic tree the explorer
// read). Probe run 2: after Cut, the media folder menu shows Paste
// and pasting moves README.md under media/. This test pins it.
import { cpSync, existsSync, rmSync } from "node:fs";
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
      `f9-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

const FILTER_RE = /filtrar|filter/i;

describe("bugbash F9 Cut/Paste move", () => {
  test(
    "Paste appears on the destination folder menu after Cut and completes the move",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, wsRoot }) => {
      const nav = screen.getByRole("navigation");

      // File row menu before any Cut: no Paste (not a destination).
      await screen.getByRole("textbox", FILTER_RE).fill("README");
      await nav.getByRole("button", /more options/i).tap();
      await expect(screen.getByRole("menuitem", /cut/i)).toBeVisible();
      await expect(screen.getByRole("menuitem", /paste/i)).toBeHidden();
      await screen.getByRole("menuitem", /cut/i).tap();

      // Folder row menu after Cut: Paste is offered there.
      await screen.getByRole("textbox", FILTER_RE).fill("media");
      await nav.getByRole("button", /more options/i).tap();
      await expect(screen.getByRole("menuitem", /paste/i)).toBeVisible();
      await screen.getByRole("menuitem", /paste/i).tap();

      // clear(), not fill(""): fill with an empty string clears the
      // DOM value without an `input` event, leaving the app's filter
      // state untouched; clear() dispatches the event Solid reads.
      await screen.getByRole("textbox", FILTER_RE).clear();
      // The move completed on disk: README.md left the workspace root and
      // now lives under media/ (a visible "README.md" row alone would also
      // pass when the paste never moved anything).
      await expect
        .poll(() => ({
          inMedia: existsSync(join(wsRoot, "media", "README.md")),
          atRoot: existsSync(join(wsRoot, "README.md")),
        }))
        .toEqual({ inMedia: true, atRoot: false });
    },
  );
});
