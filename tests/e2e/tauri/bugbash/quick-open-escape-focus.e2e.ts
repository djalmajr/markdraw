// Bugbash QO6 (quick-open-file explore triage, 2026-12-16,
// phase 1 static): dismissing Quick Open with Escape left NO
// element focused — typing afterwards landed nowhere (the same
// from the AI composer: letters went to no editable element).
// Verdict: app defect (a11y, low). The Palette steals focus on
// open (inputRef.focus() + select(), packages/ui/src/
// components/palette.tsx) but records no return target and
// restores nothing on close: Escape calls onClose (the host
// just hides the overlay, apps/desktop/src/app.tsx
// onQuickOpenClose), the focused input unmounts, and the
// browser drops focus to <body>. Contrast the ui-sdk popovers,
// whose Escape route returns focus to the trigger
// (picker-escape-returns-focus.e2e.ts, AI-0): the custom
// Palette has no such machinery. The assertion names the
// opener (the sidebar filter, focused before Ctrl+P) read via
// activeElement in the DOM; any restore-to-opener fix passes.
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
      `tg-qo6-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

const READ_ACTIVE_ELEMENT =
  `(() => { const el = document.activeElement; if (!el || el === document.body) return 'body'; if (el.classList && el.classList.contains('file-tree-search')) return 'filter'; if (el.classList && el.classList.contains('file-tree')) return 'nav'; return el.tagName.toLowerCase(); })()`;

describe("bugbash QO6 Quick Open Escape focus restore", () => {
  test(
    "Escape closing Quick Open returns focus to the element focused before Ctrl+P",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "QO6 app defect: Palette focuses its input on open (palette.tsx) with no recorded return target and no restore on close, so Escape unmounts the input and focus falls to <body>",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      // The pre-Ctrl+P focus target is the tree navigation itself:
      // the filter input stopPropagation()s every keydown
      // (file-tree.tsx search input), so in the real app Ctrl+P
      // pressed there never reaches the window shortcut handler —
      // the engine's refusal to claim it on the input is faithful.
      const nav = screen.getByRole("navigation");
      await nav.tap();
      await expect
        .poll(async () => String(await tauri.evalJs(READ_ACTIVE_ELEMENT)), {
          timeout: 10_000,
        })
        .toBe("nav");

      await nav.press("Control+p");
      const input = screen.getByRole("combobox");
      await expect(input).toBeVisible();

      await input.press("Escape");
      await expect(input).toBeHidden();

      await expect
        .poll(async () => String(await tauri.evalJs(READ_ACTIVE_ELEMENT)), {
          timeout: 10_000,
        })
        .toBe("nav");
    },
  );
});
