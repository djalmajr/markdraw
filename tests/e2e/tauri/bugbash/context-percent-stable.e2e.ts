// Bugbash AT9 (ai-attachments-and-context explore triage,
// 2026-12-16, phase 1 static): the Context usage button dropped
// from "2% context" to "0% context" after an Outline/References
// round-trip with the same chips attached. Verdict:
// undecidable statically. What the code proves: the figure is
// (system prompt + tool definitions + conversation) over the
// model's context limit (ContextUsage in packages/ui/src/
// components/ai-panel.tsx; percent rounding in packages/ui/
// src/components/ai-elements/context.tsx) — context *chips*
// are not part of the total at all, so the explorer's premise
// ("same chips ⇒ same percent") does not hold, and the base
// (system/tools) loads asynchronously (onSettled → loadBase,
// refreshed when the card opens). Switching the right-panel
// tab unmounts the chat pane (only the active chat mounts in
// toc-panel.tsx), so ContextUsage remounts with base = 0 until
// loadBase settles — a transient 0% is expected, a permanent
// one is not. The model limit in the explore run's real
// endpoint config is not in this repo, so the 2% baseline
// cannot be recomputed statically. This plain probe polls for
// the percent to return to its pre-round-trip value: phase 2
// passing means transient (close as not a defect); timing out
// means the base does not reload on remount (app defect).
// Fix round 1 (review F2): `before` is captured only after
// the percent is non-zero AND stable across two equal reads
// — the unloaded base is {system:0, tools:0}, so a bare /%/
// poll matched "0% context" and a permanent 0% could pass
// the round-trip poll on its first read.
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts and adjusts locators, notably
// the Overflow → Outline opening, done here through a DOM click
// on the strip's More-options button because several tree-row
// buttons share that accessible name).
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
      `tf-at9-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

const READ_PERCENT =
  `(() => { const b = document.querySelector('button[aria-label="Context usage"]'); return b ? b.textContent.trim() : ''; })()`;

describe("bugbash AT9 context percent across a tab round-trip", () => {
  test(
    "the context percent returns to its value after leaving and re-entering the chat tab",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      // Wait until the base has loaded before capturing:
      // non-zero percent (the unloaded {system:0, tools:0}
      // base reads "0% context") and stable across two equal
      // reads, so `before` cannot be the transient 0%.
      const readPercent = async () =>
        String(await tauri.evalJs(READ_PERCENT)).trim();
      let lastPercent = "";
      await expect
        .poll(
          async () => {
            const now = await readPercent();
            const settled =
              now === lastPercent && /^[1-9]\d*% context$/.test(now);
            lastPercent = now;
            return settled;
          },
          { timeout: 10_000 },
        )
        .toBe(true);
      const before = lastPercent;

      // Overflow ("…") in the right-panel strip → Outline, then back
      // to the chat tab. DOM-clicked: the accessible name is shared
      // with every tree row's menu button (phase 2 may scope better).
      await tauri.evalJs(
        `(() => { const b = document.querySelector('.rp-strip .rp-icon-btn[aria-label="More options"]'); if (!(b instanceof HTMLElement)) throw new Error('strip overflow button not found'); b.click(); return 'clicked'; })()`,
      );
      await screen.getByRole("menuitem", /outline/i).tap();
      await expect(screen.getByRole("tab", /new chat/i)).toBeVisible();
      await screen.getByRole("tab", /new chat/i).tap();

      await expect
        .poll(async () => String(await tauri.evalJs(READ_PERCENT)), {
          timeout: 10_000,
        })
        .toBe(before);
    },
  );
});
