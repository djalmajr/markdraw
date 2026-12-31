// MRK-416 / MRK-414: the "Toggle table of contents" button is pressed only
// when the outline is the tab in front of the right panel, and "Expand All"
// shows every title of the outline by going to level 4, the deepest of the
// menu — in the real window, where the level filter's CSS applies (the
// vitest pair of the same obligations:
// packages/ui/src/components/toc-panel-button.vtest.tsx).
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { openFolder } from "./support/tree.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;
const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..");

const DEEP_MD = "# Alpha\n\n## Beta\n\n### Gamma\n\n#### Delta\n";

const test = base.extend<{ vault: string }>({
  vault: async ({ app, screen, tauri }, use) => {
    const parent = join(PROJECT_ROOT, ".tmp", "e2e", `outline-button-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
    mkdirSync(join(parent, "vault"), { recursive: true });
    writeFileSync(join(parent, "vault", "deep.md"), DEEP_MD);
    const vault = join(realpathSync(parent), "vault");
    try {
      await app.clearState();
      await openFolder(tauri, vault);
      await expect
        .poll(() => tauri.evalJs(`document.querySelector('.rp-strip .rp-icon-btn[aria-label="More options"]') !== null`), { timeout: 10_000 })
        .toBe(true);
      await expect(screen.getByText("deep.md", { exact: true })).toBeVisible();
      await use(vault);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  },
});

const pressedOf = async (tauri: TauriFixtures["tauri"]): Promise<string> =>
  String(
    await tauri.evalJs(
      `document.querySelector('[aria-label="Toggle table of contents"]')?.getAttribute("aria-pressed") ?? "missing"`,
    ),
  );

const levelsOf = async (tauri: TauriFixtures["tauri"]): Promise<string> =>
  String(
    await tauri.evalJs(`document.querySelector('.toc-panel')?.getAttribute("data-toc-levels") ?? "missing"`),
  );

/** The titles of the outline that are on the screen; the same words are also in
 *  the document. */
const outlineOnScreen = async (tauri: TauriFixtures["tauri"]): Promise<string> =>
  String(
    await tauri.evalJs(`[...document.querySelectorAll('.toc-panel-tree #toc li > a')]
      .filter((el) => el.getClientRects().length > 0).map((el) => el.textContent).join(" ")`),
  );

/** "true" when the overflow's "Show 4 Level" entry carries the check mark. */
const markOnFour = async (tauri: TauriFixtures["tauri"]): Promise<string> =>
  String(
    await tauri.evalJs(`(() => {
      const item = [...document.querySelectorAll('.rp-overflow-menu [role="menuitem"]')]
        .find((el) => (el.textContent || '').includes("Show 4 Level"));
      return item && item.querySelector("svg") ? "true" : "false";
    })()`),
  );

const openOverflow = async (tauri: TauriFixtures["tauri"]): Promise<void> => {
  await tauri.evalJs(`document.querySelector('.rp-strip .rp-icon-btn[aria-label="More options"]').click()`);
};

describe("outline-button: the toggle reads the screen; Expand All opens every title", () => {
  test(
    "outline-button: pressed follows the front tab; Expand All shows the fourth level and holds the mark",
    { platforms: ["tauri"] },
    async ({ screen, tauri, vault }) => {
      void vault;
      // S1: the panel boots open on the chat — the gutter is on the screen,
      // the button is not pressed.
      await expect.poll(() => pressedOf(tauri), { timeout: 10_000 }).toBe("false");

      // S1: the button fronts the outline (the MRK-80 command) and becomes pressed.
      await screen.getByRole("button", { name: "Toggle table of contents" }).tap();
      await expect.poll(() => pressedOf(tauri), { timeout: 10_000 }).toBe("true");

      // A document with four levels for the filter to act on.
      await screen.getByRole("navigation").getByText("deep.md", { exact: true }).tap();
      await expect
        .poll(() => tauri.evalJs(`document.querySelectorAll('.toc-panel-tree #toc li > a').length`), { timeout: 10_000 })
        .toBe(4);

      // S4: "Show 1 Level" hides the deep titles in the real CSS.
      await openOverflow(tauri);
      await screen.getByRole("menuitem", /show 1 level/i).tap();
      await expect.poll(() => levelsOf(tauri), { timeout: 10_000 }).toBe("1");
      await expect.poll(() => outlineOnScreen(tauri), { timeout: 10_000 }).toBe("Alpha");

      // S4: "Expand All" shows it again — the level goes to 4 and the menu's
      // mark moves there.
      await openOverflow(tauri);
      await screen.getByRole("menuitem", /expand all/i).tap();
      await expect.poll(() => levelsOf(tauri), { timeout: 10_000 }).toBe("4");
      await expect.poll(() => outlineOnScreen(tauri), { timeout: 10_000 }).toBe("Alpha Beta Gamma Delta");
      await openOverflow(tauri);
      await expect.poll(() => markOnFour(tauri), { timeout: 10_000 }).toBe("true");
      // The first click outside an open menu only closes it.
      await screen.getByRole("menu").press("Escape");
      await expect(screen.getByRole("menu")).toBeHidden();

      // S1/S2 in the real window: fronting the chat tab unpresses the button
      // while the panel stays open.
      await screen.getByRole("tab", { name: /new chat/i }).tap();
      await expect.poll(() => pressedOf(tauri), { timeout: 10_000 }).toBe("false");

      // And the command closes the panel from the fronted outline again.
      await screen.getByRole("button", { name: "Toggle table of contents" }).tap();
      await expect.poll(() => pressedOf(tauri), { timeout: 10_000 }).toBe("true");
      await screen.getByRole("button", { name: "Toggle table of contents" }).tap();
      await expect.poll(() => pressedOf(tauri), { timeout: 10_000 }).toBe("false");
    },
  );
});
