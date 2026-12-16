// Bugbash OM12 follow-up (MRK-55, review P3 of 2026-12-16): the
// add-to-chat handler's read-failure catch shows an error toast naming
// the file (apps/desktop/src/app.tsx, addFileMention). No unit test
// mounts App, so this e2e proves the call site: a binary no classifier
// marks still offers "Add to chat" (the menu can't know it is binary),
// and choosing it must toast instead of skipping in silence.
import { cpSync, rmSync, writeFileSync } from "node:fs";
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
      `bd-om12b-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
    );
    cpSync(SAMPLE, root, { recursive: true });
    // A binary no classifier marks (kind "other"): invalid UTF-8, so the
    // host read_file (read_to_string) rejects it.
    writeFileSync(join(root, "media", "archive.bin"), Buffer.from([0xff, 0xfe, 0x00, 0x80, 0xc3, 0x28]));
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

describe("bugbash OM12 Add to chat on an unreadable binary", () => {
  test(
    "Add to chat on archive.bin shows an error toast naming the file instead of failing silently",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await screen
        .getByRole("textbox", /filtrar|filter/i)
        .fill("archive.bin");
      await expect(
        screen.getByRole("navigation").getByText("archive.bin"),
      ).toBeVisible();
      await openRowMenu(tauri, "archive.bin");
      await screen.getByRole("menuitem", /add to chat/i).tap();
      // MRK-55 (owner decision 2026-12-16): a file the chat cannot read
      // gives visible feedback naming it — never silence, never a chip.
      // The toast's text is also mirrored by the live region that
      // announces it, so two nodes match; the visible toast is the first.
      await expect(
        screen.getByText(/can't add .archive\.bin. to the chat/i).nth(0),
      ).toBeVisible();
      await expect(
        screen.getByRole("button", /remove from context/i),
      ).toHaveCount(0);
    },
  );
});
