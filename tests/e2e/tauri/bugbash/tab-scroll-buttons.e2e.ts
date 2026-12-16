// Bugbash OM13 (open-media-and-diagram-files explore triage, 2026-12-16,
// phase 1 static), scroll half only: with five tabs open, "Scroll
// tabs left/right" produced no visible change. Verdict:
// undecidable statically. The tab bar renders the scroll buttons
// only on overflow and scrolls by SCROLL_STEP via
// listRef.scrollBy({behavior:"smooth"}) (packages/ui/src/components/
// tab-bar.tsx, updateScrollState + scrollLeft/scrollRight), which
// reads correctly — but whether the strip actually overflows at
// the e2e window size, and whether a smooth scrollBy moves the
// list in this WebKitGTK, only the app run can show. (The other
// half of OM13 — a single-click open silently replacing a preview
// tab — is intended VSCode preview recycling, already pinned by
// tree-click-replaces-preview-tab.e2e.ts.) This draft pins six
// tabs with double-taps, waits for real overflow, taps Scroll
// tabs right, and requires scrollLeft to move; phase 2 adjusts
// the tab count/layout if the strip does not overflow.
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
      `bd-om12-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

const LIST_METRICS =
  `(() => { const el = document.querySelector('.tab-bar-list'); return el ? (el.scrollLeft + '/' + el.scrollWidth + '/' + el.clientWidth) : 'none'; })()`;

describe("bugbash OM13 tab scroll buttons", () => {
  test(
    "Scroll tabs right moves an overflowing tab strip",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      // Double-tap = two clicks + dblclick (perform.ts): the second
      // click and the dblclick pin each tab, so five document tabs
      // accumulate (partials and media are folders).
      await nav.getByText("notes.md").doubleTap();
      await nav.getByText("README.md").doubleTap();
      await nav.getByText("guide.adoc").doubleTap();
      await nav.getByText("partials").doubleTap();
      await nav.getByText("intro.adoc").doubleTap();
      await nav.getByText("media").doubleTap();
      await nav.getByText("sample.png").doubleTap();

      // Real overflow first (scrollWidth > clientWidth); the
      // buttons render only then.
      await expect
        .poll(async () => {
          const [left, total, visible] =
            String(await tauri.evalJs(LIST_METRICS)).split("/");
          return Number(total) > Number(visible) ? left : "no-overflow";
        }, { timeout: 20_000 })
        .not.toBe("no-overflow");

      // Activating the last tab smooth-scrolls the strip to reveal it,
      // so settle first, then move to the start with Scroll left: only a
      // move caused by Scroll right counts.
      const scrollLeft = async () =>
        String(await tauri.evalJs(LIST_METRICS)).split("/")[0];
      const settled = async () => {
        let last = "";
        await expect
          .poll(async () => {
            const now = await scrollLeft();
            const stable = now === last;
            last = now;
            return stable;
          }, { timeout: 15_000, intervals: [300] })
          .toBe(true);
        return last;
      };
      await settled();
      // One Scroll left moves by a fixed step, so repeat until the start.
      for (let i = 0; i < 20 && (await settled()) !== "0"; i++) {
        await screen.getByRole("button", /scroll tabs left/i).tap();
      }
      await expect.poll(scrollLeft, { timeout: 15_000 }).toBe("0");
      const before = await settled();
      await screen.getByRole("button", /scroll tabs right/i).tap();
      await expect
        .poll(async () => String(await tauri.evalJs(LIST_METRICS)).split("/")[0], {
          timeout: 15_000,
        })
        .not.toBe(before);
    },
  );
});
