// Bugbash ST8/ST9 (settings-sections-tour explore triage,
// 2026-12-16, phase 1 static): Settings → Skills descriptions
// showed raw markdown markers ("**MANDATORY prerequisite** …")
// and backslash-escaped quotes straight from the SKILL.md
// sources (ST9), and long descriptions appeared truncated
// mid-sentence with no ellipsis (ST8). Verdict: ST9 app
// defect — the card and detail render props.skill.description
// as a plain text node (packages/ui/src/components/
// settings-dialog.tsx, SkillCard/SkillDetail), so frontmatter
// markdown reaches the user verbatim; nothing in the
// discovery/render path strips or renders it. ST8 is
// undecidable statically and drafted as a plain probe: the
// list preview is ellipsis-clamped by CSS by design
// (.settings-skill-description-preview, white-space:nowrap +
// text-overflow:ellipsis in packages/ui/src/styles/index.css)
// and the detail paragraph has no clamp, so a mid-sentence
// cut in the detail view would have to come from the
// discovery text itself (or the explore reader's text-node
// truncation) — the probe reads the detail element's full
// textContent in the DOM and fails if it ends mid-sentence:
// a mid-sentence/mid-word cut carries no sentence terminator
// (the pre-fix length>200 / not-"(" check passed any
// truncation not ending in "(", review F2; the executed
// assertion-logic probe beside the fix-round report shows
// the 250-char mid-sentence cut failing the new check).
// Honest limit: a cut landing exactly on a sentence boundary
// still passes — that is not a mid-sentence cut; comparing
// against the source description is a phase-2 tightening.
// Both cases need the host's discovered global
// skills (the explore run saw them); phase 2 confirms that
// precondition before judging either.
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
      `tf-st9-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash ST8/ST9 skills descriptions", () => {
  test(
    "skill descriptions do not show raw markdown markers (ST9)",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "ST9 app defect: descriptions render as plain text, so '**MANDATORY**' style source markdown reaches the user verbatim",
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("button", "Menu").tap();
      await screen.getByRole("menuitem", /settings/i).tap();
      await screen.getByRole("tab", /skills/i).tap();
      // Pick by position: another skill's description mentions
      // figma-use, so the bare name matches two buttons. The first
      // match is a real skill row on this machine either way.
      await expect(screen.getByRole("button", /figma-use/).first()).toBeVisible();
      await expect(screen.getByText(/\*\*MANDATORY/)).toHaveCount(0);
    },
  );

  test(
    "a skill detail description is complete in the DOM, not cut mid-sentence (ST8 probe)",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("button", "Menu").tap();
      await screen.getByRole("menuitem", /settings/i).tap();
      await screen.getByRole("tab", /skills/i).tap();
      await screen.getByRole("button", /figma-use/).first().tap();

      const text = String(
        await tauri.evalJs(
          `(() => { const p = document.querySelector('.settings-skill-description'); return p ? p.textContent : ''; })()`,
        ),
      );
      // Precondition only: the detail really opened (a short
      // or empty read must not pass as "complete").
      expect(text.length).toBeGreaterThan(200);
      // The claimed defect: cut mid-sentence. A complete
      // description ends a sentence — terminal punctuation,
      // optionally closed by a quote/paren/backtick.
      expect(text.trim()).toMatch(/[.!?]["')`\u201D\u2019)]*$/);
      expect(text.trimEnd().endsWith("(")).toBe(false);
    },
  );
});
