// Bugbash OM12 (open-media-and-diagram-files explore triage, 2026-12-16,
// phase 1 static): "Add to chat" on media/sample.png produced no
// chip and no feedback (4 attempts), while the same command on
// sample.pdf, sketch.excalidraw and probe.html each added a chip.
// Verdict: app defect. The tree menu offers Add to chat for every
// file with no kind filter (packages/ui/src/components/file-tree-item.tsx,
// add-to-chat item). The desktop handler special-cases only PDF
// text extraction; everything else goes through a UTF-8 read
// (addFileMention in apps/desktop/src/app.tsx), which throws for a
// PNG, and the catch swallows it — "Unreadable (binary / deleted) —
// silently skip" — so an offered command silently does nothing for
// binary files.
// Fixed by MRK-55/Q10: the shared isChatReadableFile predicate (core
// utils, built on fileKind) excludes images except SVG, so the row menu no longer
// offers the command for them and the handler guards the same predicate.
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts and adjusts locators).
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
      `bd-om11-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash OM12 Add to chat on a binary", () => {
  test(
    "Add to chat is not offered for sample.png, a file the chat cannot read",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await screen
        .getByRole("textbox", /filtrar|filter/i)
        .fill("sample.png");
      await expect(
        screen.getByRole("navigation").getByText("sample.png"),
      ).toBeVisible();
      await openRowMenu(tauri, "sample.png");
      // The menu itself is open — a sibling entry is visible, so the
      // absence of Add to chat is meaningful.
      await expect(screen.getByRole("menuitem", /copy path/i)).toBeVisible();
      // MRK-55/Q10: the AI layer sends no image parts, so an image
      // never gets an Add to chat command to fail silently with.
      await expect(screen.getByRole("menuitem", /add to chat/i)).toHaveCount(0);
    },
  );
});
