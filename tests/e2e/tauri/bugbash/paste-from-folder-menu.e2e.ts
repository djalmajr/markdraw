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

// The row "..." button is hover-reveal only (resting opacity 0,
// .tree-item-more in index.css) and the reader excludes resting
// opacity-0 subtrees, so no locator can tap it (synthetic hover
// cannot trigger CSS :hover). Click the row's own button in the DOM
// instead — the same trigger a real user clicks (precedent:
// chat-history-archive-row.e2e.ts).
async function openRowMenu(
  tauri: TauriFixtures["tauri"],
  rowName: string,
): Promise<void> {
  await tauri.evalJs(
    `(() => { const items = Array.prototype.slice.call(document.querySelectorAll('.tree-item')); const row = items.find(function (el) { const n = el.querySelector('.tree-name'); return n && (n.textContent || '').trim() === ${JSON.stringify(rowName)}; }); if (!row) throw new Error('tree row not found: ' + ${JSON.stringify(rowName)}); const b = row.querySelector('button.tree-item-more'); if (!(b instanceof HTMLElement)) throw new Error('row menu button not found'); b.click(); return 'opened'; })()`,
  );
}

describe("bugbash F9 Cut/Paste move", () => {
  test(
    "Paste appears on the destination folder menu after Cut and completes the move",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      const nav = screen.getByRole("navigation");

      // File row menu before any Cut: no Paste (not a destination).
      await screen.getByRole("textbox", FILTER_RE).fill("README");
      await openRowMenu(tauri, "README.md");
      await expect(screen.getByRole("menuitem", /cut/i)).toBeVisible();
      await expect(screen.getByRole("menuitem", /paste/i)).toBeHidden();
      await screen.getByRole("menuitem", /cut/i).tap();

      // Folder row menu after Cut: Paste is offered there.
      await screen.getByRole("textbox", FILTER_RE).fill("media");
      await openRowMenu(tauri, "media");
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
