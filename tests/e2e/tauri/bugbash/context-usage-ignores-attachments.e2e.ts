// Bugbash AI-2 (ai-model-and-mode-selection explore triage, 2026-12-16): the
// "Context usage" of the composer stayed at "2% context" after a file of 15 KB
// was attached: the count had the system prompt, the tools and the messages,
// and not the attached text, which goes with the next message. Fixed by
// MRK-246: the attached text counts, in its own line of the box.
// Unit proof: packages/ui/src/components/ai-panel-writing.vtest.tsx.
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
      `trie-context-pct-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash AI-2 context usage counts attachments", () => {
  test(
    "attaching the 15 KB sketch raises the context-usage percent",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const readPercent = async (): Promise<string> =>
        String(
          await tauri.evalJs(
            `(() => { const b = document.querySelector('button[aria-label="Context usage"]'); return b ? (b.textContent || '').trim() : ''; })()`,
          ),
        );

      const nav = screen.getByRole("navigation");
      await nav.getByText("guide.adoc").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();
      // The tools arrive after the panel: the count of an empty chat is the
      // one that stays.
      await expect.poll(readPercent).toMatch(/^[1-9]\d*% context$/);
      const baseline = await settled(readPercent);

      // Control: the attachment really lands as a chip.
      await screen.getByRole("textbox", /filtrar|filter/i).fill("sketch");
      await openRowMenu(tauri, "sketch.excalidraw");
      await screen.getByRole("menuitem", /add to chat/i).tap();
      await expect(
        screen.getByText("sketch.excalidraw", { exact: true }).last(),
      ).toBeVisible();

      // About 15 KB are about 3.8k tokens of the 128k window: 2 points or more.
      await expect
        .poll(async () => parseInt(await readPercent(), 10))
        .toBeGreaterThanOrEqual(parseInt(baseline, 10) + 2);
    },
  );
});
