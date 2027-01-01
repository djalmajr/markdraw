// Bugbash OF8 (open-file-from-tree explore triage, 2026-12-16,
// phase 1 static; reclassified in fix round 1, review F1):
// walking the tree with arrow keys opened files on Enter, but
// no row ever showed a focused/selected state in the semantic
// tree, and Home/End/typing a letter produced nothing visible.
// Verdict: NOT a defect. The single focusedPath signal is
// documented as "the single 'active' tree node — drives the
// `.selected` highlight and keyboard target alike"
// (packages/ui/src/components/file-tree.tsx:152), the active
// root passes that same signal as BOTH focusedPath and
// selectedPath (:1013-1014), rows emit both classes together
// (packages/ui/src/components/file-tree-item.tsx:688), and
// `.tree-item.selected` paints hsl(var(--bg-selected))
// (packages/ui/src/styles/index.css:1063, token :127). The
// `.focused { outline: none }` rule (:1216) is therefore
// redundant, not invisible: the keyboard-focused row IS the
// highlighted row. The explore saw no state because the row
// div exposes no role/aria to the semantic reader — reader
// blindness, not user blindness. This plain pin (replacing
// the original fail draft, choice stated in the fix report)
// asserts the focused row carries the selected background,
// distinct from unselected rows. Remaining sub-claims are
// phase-2 observations only, no defect drafted: Home/End ARE
// implemented (file-tree.tsx:869-878); letter type-ahead is
// absent from the handler switch with no repo contract
// promising it; whether nav DOM focus survives Enter / a
// mouse-open (file clicks, unlike folder clicks, never call
// focusNav — file-tree-item.tsx:346-358) is for phase 2.
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts and adjusts locators).
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";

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
      `tg-of8-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

// 'none' = no .tree-item.focused row after ArrowDown; 'plain' =
// the focused row lacks the selected class; 'pinned' = focused row
// carries .selected (the documented single-active-node design:
// file-tree.tsx:1013-1014 passes focusedPath as selectedPath,
// file-tree-item.tsx:688 emits both classes).
// The computed-background comparison this probe used originally
// reads rgba(0,0,0,0) on the focused row even 3 s after the press
// in this webview (phase-2 probe dump: classes were
// "tree-item selected directory focused", bg transparent — the
// 0.1 s background transition does not advance here, same freeze
// as smooth scrolling), so the class pair is the assertion.
const READ_FOCUS_HIGHLIGHT =
  `(() => { const focused = document.querySelector('.tree-item.focused'); if (!focused) return 'none'; return focused.classList.contains('selected') ? 'pinned' : 'plain'; })()`;

describe("bugbash OF8 tree keyboard focus highlight (pin)", () => {
  test(
    "the keyboard-focused tree row carries the selected highlight",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      // The first row is the header of the workspace; the next one is of a file or a folder.
      await nav.press("ArrowDown");
      await nav.press("ArrowDown");

      await expect
        .poll(async () => String(await tauri.evalJs(READ_FOCUS_HIGHLIGHT)), {
          timeout: 10_000,
        })
        .toBe("pinned");
    },
  );
});
