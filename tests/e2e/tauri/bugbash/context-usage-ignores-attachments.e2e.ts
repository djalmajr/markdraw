// Bugbash AI-2 (ai-model-and-mode-selection explore triage,
// 2026-12-16, phase 1 static): the footer "Context usage" stayed
// at "2% context" after the chat context grew from one file to
// five. Verdict: app defect (low, display estimate). The estimate
// is system prompt + tool definitions + conversation messages only
// (ContextUsage total in packages/ui/src/components/ai-panel.tsx:1535;
// conversation counts store messages at :1528 area) — explicit
// context chips (aiContextItems, resolved file contents that WILL
// be injected into the next request) are never counted. The five
// fixture files in the run were small, but diagramas sketch.excalidraw
// alone is ~15 KB of JSON (~3.8k estimated tokens at chars/4,
// ai-panel.tsx:1513), enough to move 2% to ~5% of the 128k default
// window (context.tsx:67 percent, ai-panel.tsx:1540 window), so the
// stuck "2%" discriminates: attachments are excluded, not rounded
// away. Expected failure until the estimate includes attached
// context (or the popover grows an attachments row that counts).
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts and adjusts locators and the
// exact percent).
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
    "attaching the 15 KB sketch raises the context-usage percent above the 2% baseline",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "AI-2 app defect (low): ContextUsage total counts system+tools+messages only (ai-panel.tsx:1535); attached context chips are excluded, so percent never moves",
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
      const baseline = await readPercent();
      expect(baseline).toContain("% context");

      // Control: the attachment really lands as a chip.
      await screen.getByRole("textbox", /filtrar|filter/i).fill("sketch");
            await openRowMenu(tauri, "sketch.excalidraw");
      await screen.getByRole("menuitem", /add to chat/i).tap();
      await expect(
        screen.getByText("sketch.excalidraw", { exact: true }).last(),
      ).toBeVisible();

      // Correct behaviour: the estimate grows with attached content
      // (~15 KB ≈ 3.8k tokens over a ~3.1k base → above 2%).
      expect(await readPercent()).not.toBe(baseline);
      expect(await readPercent()).not.toBe("2% context");
    },
  );
});
