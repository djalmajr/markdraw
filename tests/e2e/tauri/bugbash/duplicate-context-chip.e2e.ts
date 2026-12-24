// Bugbash AT4/AT14 (ai-attachments-and-context explore triage,
// 2026-12-16, phase 1 static): opening notes.md shows its
// active-document chip, and tree "Add to chat" on the same file
// adds a second, identical "notes.md" chip (AT14 saw the same
// duplication for guide.adoc, one entry without its own remove
// control in the tree reading). Verdict: app defect (display).
// The chip row renders the active-file chip (activeFileContext,
// packages/ui/src/composables/create-app-state.ts — label-only,
// read through the tool) AND every explicit context item, with
// no suppression of an item that duplicates the active path;
// the dedupe exists only at send time in getContext ("skip one
// that just duplicates the active file by path",
// create-app-state.ts), so the user sees two undistinguished
// chips for one file. AT7 (guide.adoc "loses" the notes.md chip)
// is the MRK-46 bubbling manifestation — the menu click opens
// guide.adoc, so the active chip follows it — covered by the
// MRK-46 fix, not re-drafted here. Expected failure until the
// chip row shows the active file once.
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts and adjusts locators).
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { settled } from "../support/settled.ts";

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
      `tf-at4-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash AT4 duplicate context chip", () => {
  test(
    "Add to chat on the already-active file does not show a second identical chip",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "AT4 app defect: chip row renders the active-file chip and the explicit mention item for the same path side by side",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").tap();
      await expect(
        screen.getByRole("button", /remove from context/i),
      ).toBeVisible();

      await screen
        .getByRole("textbox", /filtrar|filter/i)
        .fill("notes.md");
      await openRowMenu(tauri, "notes.md");
      await screen.getByRole("menuitem", /add to chat/i).tap();

      // The first chip is already there, so a count read before the second is
      // drawn would pass at once: wait until the row stops changing.
      expect(
        await settled(() => screen.getByRole("button", /remove from context/i).count()),
      ).toBe(1);
    },
  );
});
