// Bugbash QO3 (quick-open-file explore triage, 2026-12-16,
// phase 1 static): in the Quick Open listbox, plain End/Home
// did not move the selection (ArrowDown did). Verdict: NOT a
// defect — intended palette keyboard design, pinned here. The
// Palette handler reserves plain Home/End for the text caret
// and implements list jumps as Ctrl+Home/Ctrl+End plus
// PageUp/PageDown (±10) (packages/ui/src/components/
// palette.tsx:103-125: PageDown/PageUp at :103/:107, Home/End
// only under meta/ctrl at :111/:117). Plain End in the combobox
// input correctly moves the caret to the end of the query, as
// in every text field. This plain draft pins the documented
// jump route (Ctrl+End -> last row, Ctrl+Home -> first row) so
// a future handler change updates it deliberately; both reads
// use aria-selected in the DOM because the active row is the
// contract, not its text.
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
      `tg-qo3-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

const READ_SELECTED_ROW =
  `(() => { const el = document.querySelector('.quick-open-row[aria-selected="true"]'); return el ? (el.textContent || '') : ''; })()`;
const READ_FIRST_ROW =
  `(() => { const el = document.querySelector('.quick-open-row'); return el ? (el.textContent || '') : ''; })()`;
const READ_LAST_ROW =
  `(() => { const rows = document.querySelectorAll('.quick-open-row'); const el = rows[rows.length - 1]; return el ? (el.textContent || '') : ''; })()`;
const READ_ROWS_TEXT =
  `(() => { const rows = document.querySelectorAll('.quick-open-row'); return Array.prototype.map.call(rows, (r) => r.textContent || '').join('\\n'); })()`;

describe("bugbash QO3 palette Ctrl+Home/Ctrl+End jumps (pin)", () => {
  test(
    "Ctrl+End selects the last row and Ctrl+Home selects the first",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.press("Control+p");
      const input = screen.getByRole("combobox");
      await expect(input).toBeVisible();
      await input.fill("sample");
      // Wait until the filtered list has actually re-rendered
      // (the empty-query list would otherwise be captured as
      // first/last and the jump assertions could not
      // discriminate).
      // guide.adoc is in the empty-query list but cannot match "sample",
      // so its absence (with a media row present) marks the filtered list.
      await expect
        .poll(
          async () => {
            const rows = String(await tauri.evalJs(READ_ROWS_TEXT));
            return rows.includes("sample.avif") && !rows.includes("guide.adoc");
          },
          { timeout: 10_000 },
        )
        .toBe(true);

      const first = String(await tauri.evalJs(READ_FIRST_ROW));
      const last = String(await tauri.evalJs(READ_LAST_ROW));
      expect(first.length).toBeGreaterThan(0);
      expect(last).not.toBe(first);

      await input.press("Control+End");
      await expect
        .poll(async () => String(await tauri.evalJs(READ_SELECTED_ROW)), {
          timeout: 10_000,
        })
        .toBe(last);

      await input.press("Control+Home");
      await expect
        .poll(async () => String(await tauri.evalJs(READ_SELECTED_ROW)), {
          timeout: 10_000,
        })
        .toBe(first);
    },
  );
});
