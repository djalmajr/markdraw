// Bugbash F8 (stage C2 triage): New File submitted with an existing
// name ("README.md") closed the inline field silently — no message,
// no status text. Verdict: app defect. The desktop create handler
// (apps/desktop/src/app.tsx `handleCreate`) catches the create
// failure and only `console.error`s it, so the refusal is invisible
// (the Rust create_file refuses the existing path). The suggested
// fix keeps the inline field open with an error (this test's
// assertion); showing a toast instead is also acceptable and would
// require updating the assertion. Expected failure until fixed;
// tagged `bugbash`.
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
      `f8-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash F8 duplicate create name", () => {
  test(
    "New File with an existing name is refused visibly, not silently",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "F8 app defect: duplicate create name closes the inline field with no user-visible message (handleCreate only console.errors)",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await openWorkspaceMenu(tauri);
      await expect(screen.getByRole("menuitem", /new file/i)).toBeVisible();
      await screen.getByRole("menuitem", /new file/i).tap();

      const input = screen.getByPlaceholder("name.md");
      await expect(input).toBeVisible();
      await input.fill("README.md");
      await input.press("Enter");

      // Correct behaviour: the refusal is visible — the field stays
      // open (with an error) instead of vanishing silently.
      await expect(screen.getByPlaceholder("name.md")).toBeVisible();
    },
  );
});
