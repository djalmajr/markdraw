// Bugbash PV-6 + PV-7 (preview-modes-and-find explore triage,
// 2026-12-16, phase 1 static): PV-6 (editor bar) and PV-7 (preview
// bar) — lowercase "sample" matches "Sample" (case-insensitive is
// ON) yet the "Ignore case" button shows no pressed state, and its
// first press switches to case-sensitive: the displayed state
// contradicts the behaviour at every point. Verdict: app defect
// (a11y state), one cause for both bars. Both bars render the same
// SearchOverlay toggle (packages/ui/src/components/
// search-overlay.tsx): it signals the active option only with the
// CSS class `search-option-btn-active`, never `aria-pressed`, while
// the semantic reader (tools/e2e-engine-tauri/src/reader.ts) — like
// assistive tech — reports `pressed` only from `aria-pressed`.
// The ui-sdk Toggle used by the surrounding toolbars does set it.
// Expected failure until the button exposes aria-pressed.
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
      `tric-pv6-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash PV-6/PV-7 Ignore case pressed state", () => {
  test(
    "editor find: Ignore case exposes its pressed state while case-insensitive matching is active (PV-6)",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "PV-6 app defect (a11y): Ignore case is active by default but exposes no aria-pressed, so its state contradicts the matching behaviour",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").tap();
      // Mode tabs stay disabled while the file converts; poll until enabled.
      await expect(screen.getByRole("tab", "Edit & Preview")).toBeEnabled();
      await screen.getByRole("tab", "Edit & Preview").tap();

      await screen.getByRole("button", /find in editor/i).tap();
      await screen.getByPlaceholder("Find in editor...").fill("sample");
      // Case-insensitive matching is active ("Sample" x2 in source)…
      await expect(screen.getByText("1/2")).toBeVisible();

      // …so the toggle must read pressed, and follow each press.
      // Read the DOM: the toggle's state is a class today, and the
      // reader's attribute map never carries aria-pressed either way
      // — 'absent' here is exactly the PV-6 defect assertion.
      const ignoreCasePressed = async (): Promise<string> =>
        String(
          await tauri.evalJs(
            `(() => { const btns = Array.prototype.slice.call(document.querySelectorAll('button[aria-label="Ignore case"]')); const vis = btns.find(function (b) { return b.offsetParent !== null; }) || btns[0]; return vis ? (vis.getAttribute('aria-pressed') || 'absent') : 'none'; })()`,
          ),
        );
      const ignoreCase = screen.getByRole("button", "Ignore case");
      await expect.poll(ignoreCasePressed, { timeout: 10_000 }).toBe("true");
      await ignoreCase.tap();
      await expect(screen.getByText("0/0")).toBeVisible();
      await expect.poll(ignoreCasePressed, { timeout: 10_000 }).toBe("false");
      await ignoreCase.tap();
      await expect(screen.getByText("1/2")).toBeVisible();
      await expect.poll(ignoreCasePressed, { timeout: 10_000 }).toBe("true");
    },
  );

  test(
    "preview find: Ignore case exposes its pressed state while case-insensitive matching is active (PV-7)",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "PV-7 app defect (a11y): same SearchOverlay toggle in the preview bar — active by default, never exposes aria-pressed",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").tap();
      // Mode tabs stay disabled while the file converts; poll until enabled.
      await expect(screen.getByRole("tab", "Edit & Preview")).toBeEnabled();
      await screen.getByRole("tab", "Edit & Preview").tap();

      await screen.getByRole("button", /find in preview/i).tap();
      await screen.getByPlaceholder("Find in page...").fill("sample");
      await expect(screen.getByText("1/1")).toBeVisible();

      const ignoreCasePressed = async (): Promise<string> =>
        String(
          await tauri.evalJs(
            `(() => { const btns = Array.prototype.slice.call(document.querySelectorAll('button[aria-label="Ignore case"]')); const vis = btns.find(function (b) { return b.offsetParent !== null; }) || btns[0]; return vis ? (vis.getAttribute('aria-pressed') || 'absent') : 'none'; })()`,
          ),
        );
      const ignoreCase = screen.getByRole("button", "Ignore case");
      await expect.poll(ignoreCasePressed, { timeout: 10_000 }).toBe("true");
      await ignoreCase.tap();
      await expect(screen.getByText("0/0")).toBeVisible();
      await expect.poll(ignoreCasePressed, { timeout: 10_000 }).toBe("false");
    },
  );
});
