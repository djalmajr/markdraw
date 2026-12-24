// Bugbash AI-4 + CP-17 + CP-18 (ai-model-and-mode-selection and
// command-palette-run explore triages, 2026-12-16, phase 1
// static): one "Add to chat" click on a document row (a) switched
// the editor away from the document being read (CP-17: guide.adoc
// in Preview replaced by README.md in Edit & Preview) and (b)
// left two identical chips for the same file (AI-4: two
// "guide.adoc" chips after one click on a chip-less composer;
// CP-18: README.md twice). Verdict: app defect — the MRK-46
// row-menu bubble class (menu popover is a DOM descendant of the
// row; the item click reaches the row onClick at
// packages/ui/src/components/file-tree-item.tsx:696 via
// handleClick at :346), compounded for Add to chat: the bubble
// opens the file, so it becomes the active document and gains the
// active-file chip (activeFileContext,
// packages/ui/src/composables/create-app-state.ts:669) ON TOP of
// the explicit mention chip the handler adds (addFileMention
// dedupes only within aiContextItems at :683). The send path
// skips the explicit duplicate of the active file (:931), so
// tokens are not doubled — but the editor steal and the doubled
// chip are user-visible. Distinct compound harm from MRK-46's
// Cut/Rename cases (same precedent as PV-10), so it gets its own
// repro; the PNG variant is already covered by
// add-to-chat-png.e2e.ts (OM12). Expected failure until the menu
// click no longer opens the file (MRK-46 fix) or the panel dedupes
// the active chip against an explicit mention of the same path.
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
      `trie-addchat-steal-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

const CHIP_LABELS_JS = `JSON.stringify(Array.prototype.slice.call(document.querySelectorAll('.ai-context-chip-label')).map(function (n) { return (n.textContent || '').trim(); }))`;

const DOCUMENT_TITLES_JS = `JSON.stringify(Array.from(document.querySelectorAll('.preview-panel h1'), (n) => (n.textContent || '').trim()))`;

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

describe("bugbash AI-4/CP-17/CP-18 Add to chat side effects", () => {
  test(
    "Add to chat on README.md adds one chip and leaves guide.adoc open",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "AI-4/CP-17/CP-18 app defect: the row-menu click bubbles into an open (MRK-46 class), stealing the editor and showing the file twice — active-doc chip plus explicit mention chip",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("guide.adoc").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();

      await screen.getByRole("textbox", /filtrar|filter/i).fill("readme");
      await openRowMenu(tauri, "README.md");
      await expect(screen.getByRole("menuitem", /add to chat/i)).toBeVisible();
      await screen.getByRole("menuitem", /add to chat/i).tap();

      // Correct behaviour: exactly one README.md chip, and the document
      // being read (guide.adoc) is still the open one. The second chip and
      // the other document arrive one after the other, so wait for the
      // screen to stop changing.
      const end = await settled(async () => ({
        readmeChips: (
          JSON.parse(String(await tauri.evalJs(CHIP_LABELS_JS))) as string[]
        ).filter((label) => label === "README.md").length,
        documentTitles: JSON.parse(
          String(await tauri.evalJs(DOCUMENT_TITLES_JS)),
        ) as string[],
      }));
      expect(end).toEqual({
        readmeChips: 1,
        documentTitles: ["Sample guide"],
      });
    },
  );
});
