// MRK-417: after a tab of the right panel closes, the keyboard has a place —
// the tab that fronts now, or the document of the pane in use, never the page.
// The question asked first (a deletion) holds the keyboard while it is open and
// gives it back on Cancel. Unit proof: packages/ui/src/components/panel-close-focus.vtest.tsx.
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { Screen, TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { settled } from "./support/settled.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..");
const SAMPLE = join(PROJECT_ROOT, "apps/desktop/e2e/fixtures/sample-workspace");

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    const root = join(
      PROJECT_ROOT,
      ".tmp",
      "e2e",
      `close-keyboard-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
    );
    cpSync(SAMPLE, root, { recursive: true });
    try {
      await app.clearState();
      await tauri.evalJs(
        `(async () => { await window.__DEV__.openFolder(${JSON.stringify(root)}); return 'opened'; })()`,
      );
      await expect(screen.getByText("notes.md")).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

interface Seen {
  /** Where the keyboard is: the label of the strip tab, the field of the
   *  message, the question, the document of the pane, or nothing. */
  focus: string;
  /** The names in the strip, left to right. */
  tabs: string[];
}
async function seen(tauri: Tauri): Promise<Seen> {
  return JSON.parse(
    String(
      await tauri.evalJs(`(() => {
        const el = document.activeElement;
        const tab = el.closest?.('[data-rp-tab]');
        const place = el === document.body || !el
          ? 'nothing'
          : el.matches('.ai-panel .ai-composer-input')
            ? 'the field of the message'
            : el.closest('[role="alertdialog"]')
              ? 'the question'
              : tab
                ? (tab.querySelector('.rp-tab-name')?.textContent || '').trim() || 'a tab'
                : el.closest('.pane-view') ? 'the document' : (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 40) || 'elsewhere';
        return JSON.stringify({
          focus: place,
          tabs: Array.from(document.querySelectorAll('[data-rp-tab] .rp-tab-name'), (n) => n.textContent.trim()),
        });
      })()`),
    ),
  ) as Seen;
}

describe("MRK-417 a closing of the panel strip leaves the keyboard with a place", () => {
  test(
    "the button, the question and the keyboard: the keyboard never falls to the page",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const field = screen.getByPlaceholder(/ask about|ask anything/i);
      await field.fill("Beta report");
      await field.press("Enter");
      await screen.getByRole("button", "New chat").tap();
      const question = screen.getByRole("alertdialog");

      // The question asked first holds the keyboard while it is open... The
      // menu was opened on the chat BEHIND the one in front, so the answer
      // "go back to the tab it came from" is distinguishable from "go to the
      // tab in front" (the deletion of the tab in front is answered below).
      await screen.getByRole("tab", /^Beta report/).secondaryTap();
      await screen.getByRole("menu").getByRole("menuitem", "Delete").tap();
      await expect(question.getByText("Delete chat")).toBeVisible();
      await expect.poll(async () => (await seen(tauri)).focus).toBe("the question");

      // ...Escape closes the question and the menu, and the keyboard goes back
      // to the tab of the menu — the one behind — not to the tab in front.
      await tauri.press("Escape");
      await expect(question).toBeHidden();
      await expect.poll(async () => (await seen(tauri)).focus).toBe("Beta report");

      // The button of the tab in front closes it: the tab that fronts now takes
      // the keyboard, not the field of the chat (S7).
      await screen.getByRole("tab", /^New chat/).getByRole("button", "Close").tap();
      await expect
        .poll(async () => (await settled(() => seen(tauri))).focus, { timeout: 10_000 })
        .toBe("Beta report");

      // The confirmed deletion closes the last chat: the fresh one that boots
      // in its place takes the keyboard, and the keyboard answers there.
      await screen.getByRole("tab", /^Beta report/).secondaryTap();
      await screen.getByRole("menu").getByRole("menuitem", "Delete").tap();
      await question.getByRole("button", "Delete").tap();
      await expect
        .poll(async () => (await settled(() => seen(tauri))).focus, { timeout: 10_000 })
        .toBe("New chat");
      await tauri.press("Enter");
      expect((await settled(() => seen(tauri))).focus).toBe("New chat");
    },
  );
});
