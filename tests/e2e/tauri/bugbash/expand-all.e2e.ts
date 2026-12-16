// Bugbash F4 (stage C2 triage): "Expand All" in Workspace actions
// expanded only `partials`; `diagramas` and `media` stayed collapsed
// while the menu flipped to "Collapse All". Verdict: app defect.
// Reproduced with and without the finding's sidebar hide/show cycle
// (probe runs 1-2). The expand action reaches FileTreeItem's
// expandAction effect (packages/ui/src/components/
// file-tree-item.tsx), which calls the per-root setPathExpanded
// read-modify-write (packages/ui/src/components/file-tree.tsx).
// The symptom is reproducible; the mechanism is not isolated yet (one
// hypothesis: concurrent per-directory writes clobber each other so only
// the last survives). Expected failure until fixed; tagged `bugbash`.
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
      `f4-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

// The workspace-actions button sits in a hover-reveal wrapper
// (resting opacity 0, .workspace-root-actions in index.css); see
// openRowMenu above for why a locator cannot tap it.
async function openWorkspaceMenu(
  tauri: TauriFixtures["tauri"],
): Promise<void> {
  await tauri.evalJs(
    `(() => { const b = document.querySelector('.workspace-root-btn'); if (!(b instanceof HTMLElement)) throw new Error('workspace actions button not found'); b.focus(); const seq = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']; for (const t of seq) { const Ctor = t.startsWith('pointer') ? PointerEvent : MouseEvent; b.dispatchEvent(new Ctor(t, { bubbles: true, cancelable: true })); } return 'opened'; })()`,
  );
}

describe("bugbash F4 Expand All", () => {
  test(
    "Expand All expands every folder in the tree",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "F4 app defect: Expand All expands only partials; diagramas and media stay collapsed",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");

      // Finding precondition: hide and show the sidebar (collapses
      // every folder), then Expand All from Workspace actions.
      const toggle = screen.getByRole("button", /toggle sidebar/i);
      await toggle.tap();
      await expect(nav.getByText("notes.md")).toBeHidden();
      await toggle.tap();
      await expect(nav.getByText("notes.md")).toBeVisible();

      await openWorkspaceMenu(tauri);
      await expect(screen.getByRole("menuitem", /expand all/i)).toBeVisible();
      await screen.getByRole("menuitem", /expand all/i).tap();

      await expect(nav.getByText("arquitetura")).toBeVisible();
      await expect(nav.getByText("sample.avif")).toBeVisible();
      await expect(nav.getByText("intro.adoc")).toBeVisible();
    },
  );
});
