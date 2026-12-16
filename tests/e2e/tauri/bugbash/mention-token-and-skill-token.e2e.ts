// Bugbash AT1/AT3/AT12 (ai-attachments-and-context +
// ai-inline-selection-actions explore triage, 2026-12-16, phase 1
// static): accepting an @-mention, a Ctrl+L selection, or a "$"
// skill was reported as "plain text, not a chip". Verdict: NOT a
// defect — the inline-token design is intentional. selectMention
// (packages/ui/src/components/ai-panel.tsx) replaces "@query" with
// a literal "@label " token that stays in the message text and
// hides its context item from the chips bar while tracked
// (visibleContextItems); insertItemToken does the same for a
// host-attached selection ("@notes.md:1-2"); selectSkill inserts
// "$name " and the prop comment states a sent "$name" token
// remains in the user's text for the host to expand
// (ai-panel.tsx, AiSkillEntry doc). Unit tests pin all three
// (ai-panel.vtest.tsx: "selecting a mention inserts '@label '
// inline", the inline-selection-token describe block). These
// drafts pin the same behaviour through the real app; the PNG
// variant of AT1 (binary mention silently skipped) is the
// already-drafted OM12 (add-to-chat-png.e2e.ts), not repeated here.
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
      `tf-at1-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

function composerValue(tauri: { evalJs: (s: string) => Promise<unknown> }): Promise<string> {
  return tauri.evalJs(
    `(() => { const t = document.querySelector('textarea.ai-composer-input'); return t ? t.value : ''; })()`,
  ) as Promise<string>;
}

describe("bugbash AT1/AT12 inline tokens by design", () => {
  test(
    "clicking a mention entry inserts the '@guide.adoc ' inline token (AT1)",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await screen.getByPlaceholder("Ask about this document…").fill("@gu");
      await screen.getByRole("button", /guide\.adoc/).tap();
      await expect.poll(() => composerValue(tauri)).toContain("@guide.adoc ");
    },
  );

  test(
    "accepting a '$' skill inserts the '$name ' token in the text (AT12)",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await screen.getByPlaceholder("Ask about this document…").fill("$ag");
      await screen.getByRole("button", /\$agile-design/).tap();
      await expect.poll(() => composerValue(tauri)).toContain("$agile-design ");
    },
  );
});
