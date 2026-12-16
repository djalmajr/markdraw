// Bugbash GS-6 (go-to-symbol-and-workspace-symbol explore triage,
// 2026-12-16, phase 1 static): in the command palette, Enter on the
// highlighted "Go to Symbol in Workspace…" command left the dialog
// open (reproduced twice in the run; tapping the row works).
// Verdict: engine artifact, app side correct. The Palette keeps DOM
// focus in the combobox input and exposes the highlighted row only
// through aria-activedescendant (packages/ui/src/components/
// palette.tsx:165); its Enter handler lives on that input
// (palette.tsx:123, bound at palette.tsx:167). The run's own log
// shows the split: press Enter on the option did nothing, press
// Enter on the combobox ran the command (same Palette primitive
// behind this palette, packages/ui/src/components/
// command-palette.tsx:29). The engine's locator press focuses the
// <li role="option"> (not focusable) and dispatches the keydown
// there, where no handler listens — a silent no-op success. Needed
// engine change, for the engine batch: a press targeted at an
// aria-activedescendant option must reach the combobox owner (or be
// refused as UNSUPPORTED_CAPABILITY), never a silent ok (the press
// case is tools/e2e-engine-tauri/src/perform.ts:905). This draft
// is fail-marked until the engine does one of those (a pass after
// routing to the combobox signals the mark can be dropped; a refusal
// means phase 2 rewrites it to press on the combobox, which already
// works today).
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
      `trih-gs6-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash GS-6 command palette Enter on the highlighted option", () => {
  test(
    "Enter on the highlighted command runs it and opens the workspace picker",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "GS-6 engine artifact: locator press Enter on the role=option row dispatches to the <li>, but the Palette Enter handler lives on the combobox input (aria-activedescendant owner)",
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").tap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();

      await nav.press("Control+Shift+p");
      const input = screen.getByPlaceholder("Type a command…");
      await expect(input).toBeVisible();
      // With recents cleared the empty-query list starts with a File
      // command; a query makes the workspace-symbol command row 0, the
      // aria-activedescendant row (review F1).
      await input.fill("symbol in workspace");

      const command = screen.getByRole("option", { name: /Go to Symbol in Workspace/ });
      await expect(command).toBeVisible();
      await command.press("Enter");

      await expect(screen.getByPlaceholder("Type a heading or file…")).toBeVisible();
    },
  );
});
